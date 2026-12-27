import { eq, inArray } from "drizzle-orm";
import { db } from "../models/connection";
import { FinancialAccounts, orderPayments, orders, posOrderDetails } from "../models/schema";

const LABELS = {
    cash: { name: "Cash", nameAr: "كاش" }, card: { name: "Card", nameAr: "فيزا / بطاقة" },
    wallet: { name: "Wallet", nameAr: "محفظة إلكترونية" }, bank: { name: "Bank transfer", nameAr: "تحويل بنكي" },
    platform: { name: "Paid by the platform", nameAr: "مدفوع عن طريق المنصة" }, unpaid: { name: "Not paid yet", nameAr: "لم يُدفع بعد" },
    onDelivery: { name: "Cash on Delivery", nameAr: "الدفع عند الاستلام" },
};

type PaymentFields = { id: string; paymentMethodName: string | null; paymentMethodNameAr: string | null };

/**
 * Fills the payment method name of POS orders for the admin screens, from the accounts that received the money.
 * orders.payment_method stays empty for them on purpose: the visa reports match it with the online
 * gateway, and money taken by the restaurant's own card machine must not appear there.
 *
 * posDriverCash: the driver takes, or took, the cash of this order. null = an online order.
 */
export const withPosPayment = async <T extends PaymentFields>(rows: T[]): Promise<(T & { posDriverCash: boolean | null })[]> => {
    const ids = rows.map((r) => r.id);
    const details = ids.length ? await db.select({
        id: posOrderDetails.orderId, status: posOrderDetails.posPaymentStatus, due: posOrderDetails.isPlatformDue,
        orderType: orders.orderType, collected: orders.isCashCollected,
    }).from(posOrderDetails).innerJoin(orders, eq(orders.id, posOrderDetails.orderId)).where(inArray(posOrderDetails.orderId, ids)) : [];
    if (!details.length) return rows.map((r) => ({ ...r, posDriverCash: null }));

    const payments = await db.selectDistinct({ orderId: orderPayments.orderId, type: FinancialAccounts.type }).from(orderPayments)
        .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderPayments.financialAccountId))
        .where(inArray(orderPayments.orderId, details.map((d) => d.id)));
    const types = new Map<string, Set<string>>();
    for (const p of payments) types.set(p.orderId, (types.get(p.orderId) ?? new Set()).add(p.type ?? "cash"));
    const byId = new Map(details.map((d) => [d.id, d]));

    return rows.map((r) => {
        const d = byId.get(r.id);
        if (!d) return { ...r, posDriverCash: null };
        const posDriverCash = d.orderType === "delivery" && (d.status === "unpaid" || !!d.collected);
        // الدفع عند الاستلام محفوظ معه طريقة الدفع
        if (r.paymentMethodName) return { ...r, posDriverCash };
        const paid = (["cash", "card", "wallet", "bank"] as const).filter((t) => types.get(r.id)?.has(t)).map((t) => LABELS[t]);
        const labels = posDriverCash ? [LABELS.onDelivery] : paid.length ? paid : [d.due ? LABELS.platform : LABELS.unpaid];
        return {
            ...r, posDriverCash,
            paymentMethodName: labels.map((l) => l.name).join(" + "), paymentMethodNameAr: labels.map((l) => l.nameAr).join(" + "),
        };
    });
};
