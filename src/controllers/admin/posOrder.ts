import { Request, Response } from "express";
import { and, count, eq, isNotNull, sum } from "drizzle-orm";
import { db } from "../../models/connection";
import { branches, cashierMen, cashiers, groupModules, orders, posOrderDetails, posSessions, users } from "../../models/schema";
import { NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { extractLang } from "../../helpers/localization.helper";
import { presentOrder } from "../../helpers/posOrder.helper";
import { posDetailsJoin, posOrderColumns } from "../../helpers/posOrderDetails.helper";
import { listOrders, orderFilters, presentListed } from "../../helpers/posOrderList.helper";
import { withPosPayment } from "../../helpers/posPaymentLabel.helper";
import { orderReceipt, sendReceipt } from "../../helpers/posReceipt.helper";
import { getRestaurantId, resolveBranch } from "./financialLedger";

/*
 * POS orders for the admin panel, read only: the cashier changes them, on the POS.
 * Online orders are in controllers/admin/order.ts.
 */

const scopeOf = (req: Request) => {
    const branchId = resolveBranch(req);
    return and(
        eq(orders.restaurantId, getRestaurantId(req)), isNotNull(posOrderDetails.posStatus), branchId ? eq(orders.branchId, branchId) : undefined,
    );
};
const filtersOf = (req: Request) => ({ ...(req.query as Record<string, string | undefined>), source: undefined });

const findOrder = async (req: Request) => {
    const [order] = await db.select(posOrderColumns).from(orders).innerJoin(posOrderDetails, posDetailsJoin)
        .where(and(eq(orders.id, req.params.id), scopeOf(req))).limit(1);
    if (!order) throw new NotFound("POS order not found");
    return order;
};

// GET /pos-orders?status&orderType&paymentStatus&branchId&cashPointId&cashierManId&sessionId&tableId&search&from&to&page&limit
export const getPosOrders = async (req: Request, res: Response) => {
    const { rows, pagination } = await listOrders(filtersOf(req), scopeOf(req));
    const labels = new Map((await withPosPayment(rows.map((r) => ({ id: r.order.id, paymentMethodName: null, paymentMethodNameAr: null }))))
        .map((p) => [p.id, p]));
    return SuccessResponse(res, {
        message: "POS orders fetched successfully",
        data: rows.map((r) => ({
            ...presentListed(r), customerPhone: r.customerPhone, branchId: r.order.branchId, branchName: r.branchName,
            cashierManId: r.order.cashierManId, cashierName: r.cashierName, cashPointId: r.cashPointId, cashPointName: r.cashPointName,
            sessionId: r.order.posSessionId,
            paymentName: labels.get(r.order.id)?.paymentMethodName ?? null, paymentNameAr: labels.get(r.order.id)?.paymentMethodNameAr ?? null,
        })),
        pagination,
    });
};

// GET /pos-orders/numbers — نفس فلاتر القائمة
export const getPosOrderNumbers = async (req: Request, res: Response) => {
    const rows = await db.select({ status: posOrderDetails.posStatus, orderType: orders.orderType, n: count(), total: sum(orders.totalAmount) })
        .from(orders).innerJoin(posOrderDetails, posDetailsJoin).leftJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
        .leftJoin(users, eq(users.id, orders.userId)).where(orderFilters(filtersOf(req), scopeOf(req))).groupBy(posOrderDetails.posStatus, orders.orderType);
    const add = (key: "status" | "orderType") => rows.reduce<Record<string, number>>((all, r) => {
        const name = String(r[key]);
        all[name] = (all[name] ?? 0) + r.n;
        return all;
    }, {});
    return SuccessResponse(res, {
        message: "POS order numbers fetched successfully",
        data: { totalOrders: rows.reduce((t, r) => t + r.n, 0), statusCounts: add("status"), typeCounts: add("orderType") },
    });
};

// GET /pos-orders/:id
export const getPosOrder = async (req: Request, res: Response) => {
    const order = await findOrder(req);
    const [view, [names]] = await Promise.all([
        presentOrder(db, order, extractLang(req)),
        db.select({
            branch: { id: branches.id, name: branches.name, nameAr: branches.nameAr },
            cashier: { id: cashierMen.id, name: cashierMen.name },
            cashPoint: { id: cashiers.id, name: cashiers.name },
            platform: { id: groupModules.id, name: groupModules.groupName },
        }).from(orders).innerJoin(posOrderDetails, posDetailsJoin).leftJoin(branches, eq(branches.id, orders.branchId))
            .leftJoin(cashierMen, eq(cashierMen.id, posOrderDetails.cashierManId)).leftJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
            .leftJoin(cashiers, eq(cashiers.id, posSessions.cashierId)).leftJoin(groupModules, eq(groupModules.id, posOrderDetails.groupModuleId))
            .where(eq(orders.id, order.id)).limit(1),
    ]);
    return SuccessResponse(res, { message: "POS order fetched successfully", data: { ...view, ...names } });
};

// GET /pos-orders/:id/invoice?lang=ar|en&checkId=
export const getPosOrderInvoice = async (req: Request, res: Response) => {
    const { lang, checkId } = req.query as Record<string, string | undefined>;
    sendReceipt(res, await orderReceipt(await findOrder(req), lang, checkId), "attachment");
};
