import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { db } from "../models/connection";
import {
    branches, cashierMen, cashiers, cashierShifts, FinancialAccounts, financialTransactions, groupModules, orderEvents, orderPayments, orderRefunds, orders, posOrderDetails, posSessions,
    restaurantSettings,
} from "../models/schema";
import { BadRequest } from "../Errors";
import { getDailyOrderResetStart } from "./getNextDailyOrderNumber";
import { cashDifference, fromCents, toCents, type DifferenceType } from "./money.helper";
import { printHeader, type PrintLine } from "./posOrder.helper";
import { sessionNumber } from "./posSession.helper";
import { posDetailsJoin } from "./posOrderDetails.helper";

dayjs.extend(utc);
dayjs.extend(timezone);
const TIMEZONE = "Africa/Cairo";

/*
 * How POS reports count:
 * - An order belongs to the session that created it. Money belongs to the session that received or returned it.
 * - A session belongs to the business day it was opened in. The day starts when the daily order number restarts.
 * So a day is always the sum of its sessions, also for a session that runs past midnight.
 */

export const getResetTime = async (restaurantId: string) => {
    const [row] = await db.select({ time: restaurantSettings.resetDailyOrderNumberTime }).from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, restaurantId)).limit(1);
    return row?.time ?? null;
};

export const businessDate = (resetTime: string | null, at: Date = new Date()) =>
    dayjs(getDailyOrderResetStart(resetTime, at)).tz(TIMEZONE).format("YYYY-MM-DD");

/** The first moment of `from` and the first moment after `to`. */
export const businessDays = (resetTime: string | null, from: string, to: string) => {
    const time = (resetTime || "00:00").slice(0, 5);
    const next = dayjs.utc(to).add(1, "day").format("YYYY-MM-DD");
    const start = dayjs.tz(`${from} ${time}`, "YYYY-MM-DD HH:mm", TIMEZONE), end = dayjs.tz(`${next} ${time}`, "YYYY-MM-DD HH:mm", TIMEZONE);
    if (start >= end) throw new BadRequest("startDate must be before endDate");
    return { start: start.toDate(), end: end.toDate() };
};

/** Not a sale: tables still eating, cancelled orders, and orders merged into another one. */
export const NOT_SOLD: ("open" | "billing" | "cancelled" | "merged")[] = ["open", "billing", "cancelled", "merged"];

type Sums = { orders: number; gross: number; refunded: number };
const add = <K>(map: Map<K, Sums>, key: K, part: Partial<Sums>) => {
    const s = map.get(key) ?? { orders: 0, gross: 0, refunded: 0 };
    s.orders += part.orders ?? 0;
    s.gross += part.gross ?? 0;
    s.refunded += part.refunded ?? 0;
    map.set(key, s);
};
const money = (s?: Sums) => ({
    count: s?.orders ?? 0, gross: fromCents(s?.gross ?? 0), refunded: fromCents(s?.refunded ?? 0), net: fromCents((s?.gross ?? 0) - (s?.refunded ?? 0)),
});

/** Sales, money and cash counts of the sessions that match `where` (conditions on pos_sessions and cashier_shifts). */
export const buildPosReport = async (where: SQL | undefined) => {
    const total = (column: any) => sql<string>`COALESCE(SUM(${column}), 0)`;
    const n = sql<string>`COUNT(*)`;
    const [sessions, orderRows, paymentRows, refundRows, voidRows] = await Promise.all([
        db.select({
            session: posSessions, posName: cashiers.name, cashierName: cashierMen.name, userName: cashierMen.userName,
            shiftName: cashierShifts.shiftName, branchName: branches.name, balance: FinancialAccounts.balance,
        }).from(posSessions)
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .innerJoin(cashiers, eq(cashiers.id, posSessions.cashierId))
            .innerJoin(cashierMen, eq(cashierMen.id, posSessions.cashierManId))
            .innerJoin(branches, eq(branches.id, posSessions.branchId))
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, posSessions.financialAccountId))
            .where(where).orderBy(asc(posSessions.openedAt), asc(posSessions.number)),
        db.select({
            sessionId: posSessions.id, orderType: orders.orderType, platformId: posOrderDetails.groupModuleId, platformName: groupModules.groupName,
            status: posOrderDetails.posStatus, paymentStatus: posOrderDetails.posPaymentStatus, isDue: posOrderDetails.isPlatformDue,
            n, total: total(orders.totalAmount), discount: total(orders.discountAmount), tax: total(orders.taxAmount),
            includedTax: total(orders.includedTaxAmount), delivery: total(orders.deliveryFee),
        }).from(orders)
            .innerJoin(posOrderDetails, posDetailsJoin)
            .innerJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .leftJoin(groupModules, eq(groupModules.id, posOrderDetails.groupModuleId))
            .where(where)
            .groupBy(posSessions.id, orders.orderType, posOrderDetails.groupModuleId, groupModules.groupName, posOrderDetails.posStatus, posOrderDetails.posPaymentStatus, posOrderDetails.isPlatformDue),
        db.select({
            accountId: FinancialAccounts.id, name: FinancialAccounts.name, type: FinancialAccounts.type, n, total: total(orderPayments.amount),
        }).from(orderPayments)
            .innerJoin(posSessions, eq(posSessions.id, orderPayments.sessionId))
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderPayments.financialAccountId))
            .where(where).groupBy(FinancialAccounts.id, FinancialAccounts.name, FinancialAccounts.type),
        db.select({
            sessionId: posSessions.id, accountId: FinancialAccounts.id, name: FinancialAccounts.name, type: FinancialAccounts.type,
            orderType: orders.orderType, platformId: posOrderDetails.groupModuleId, platformName: groupModules.groupName, status: posOrderDetails.posStatus,
            n, total: total(orderRefunds.amount),
        }).from(orderRefunds)
            .innerJoin(orders, eq(orders.id, orderRefunds.orderId))
            .innerJoin(posOrderDetails, posDetailsJoin)
            .innerJoin(posSessions, eq(posSessions.id, orderRefunds.sessionId))
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderRefunds.financialAccountId))
            .leftJoin(groupModules, eq(groupModules.id, posOrderDetails.groupModuleId))
            .where(where)
            .groupBy(posSessions.id, FinancialAccounts.id, FinancialAccounts.name, FinancialAccounts.type, orders.orderType, posOrderDetails.groupModuleId, groupModules.groupName, posOrderDetails.posStatus),
        db.select({ n, total: sql<string>`COALESCE(SUM(CAST(JSON_UNQUOTE(JSON_EXTRACT(${orderEvents.data}, '$.amount')) AS DECIMAL(12,2))), 0)` })
            .from(orderEvents)
            .innerJoin(posOrderDetails, eq(posOrderDetails.orderId, orderEvents.orderId))
            .innerJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .where(and(eq(orderEvents.type, "void"), where)),
    ]);

    const all = new Map<"all", Sums>(), byType = new Map<string, Sums>(), byPlatform = new Map<string, Sums>(), bySession = new Map<string, Sums>();
    const platforms = new Map<string, { name: string | null; due: number }>();
    const sums = { discount: 0, tax: 0, includedTax: 0, delivery: 0, due: 0 };
    const cancelled = { count: 0, cents: 0 }, open = { count: 0, cents: 0 }, withDrivers = { count: 0, cents: 0 };
    const count = (r: { sessionId: string; orderType: string | null; platformId: string | null; platformName: string | null }, part: Partial<Sums>) => {
        add(all, "all", part);
        add(byType, r.orderType!, part);
        add(bySession, r.sessionId, part);
        if (r.platformId) {
            add(byPlatform, r.platformId, part);
            if (!platforms.has(r.platformId)) platforms.set(r.platformId, { name: r.platformName, due: 0 });
        }
    };
    for (const r of orderRows) {
        const cents = toCents(r.total), rows = Number(r.n);
        if ((NOT_SOLD as string[]).includes(r.status!)) {
            const bucket = r.status === "cancelled" ? cancelled : r.status === "merged" ? null : open;
            if (bucket) { bucket.count += rows; bucket.cents += cents; }
            continue;
        }
        count(r, { orders: rows, gross: cents });
        sums.discount += toCents(r.discount);
        sums.tax += toCents(r.tax);
        sums.includedTax += toCents(r.includedTax);
        sums.delivery += toCents(r.delivery);
        if (r.isDue) {
            sums.due += cents;
            if (r.platformId) platforms.get(r.platformId)!.due += cents;
        }
        if (r.orderType === "delivery" && r.paymentStatus === "unpaid") { withDrivers.count += rows; withDrivers.cents += cents; }
    }

    const accounts = new Map<string, { id: string; name: string; type: string | null; payments: number; received: number; refunded: number }>();
    const account = (r: { accountId: string; name: string; type: string | null }) => {
        if (!accounts.has(r.accountId)) accounts.set(r.accountId, { id: r.accountId, name: r.name, type: r.type, payments: 0, received: 0, refunded: 0 });
        return accounts.get(r.accountId)!;
    };
    for (const r of paymentRows) {
        const a = account(r);
        a.payments += Number(r.n);
        a.received += toCents(r.total);
    }
    const refunds = { count: 0, cents: 0 };
    for (const r of refundRows) {
        const cents = toCents(r.total);
        account(r).refunded += cents;
        refunds.count += Number(r.n);
        refunds.cents += cents;
        // الطلب الملغي ليس ضمن المبيعات أصلاً، فلا يُخصم مرتين
        if (r.status !== "cancelled") count(r, { refunded: cents });
    }

    return {
        sessions: sessions.map(({ session: s, ...r }) => ({
            id: s.id, number: sessionNumber(s.number), status: s.status, branchId: s.branchId, branchName: r.branchName,
            cashPointId: s.cashierId, cashPointName: r.posName, cashierManId: s.cashierManId, cashierName: r.cashierName || r.userName,
            cashierShiftId: s.cashierShiftId, shiftName: r.shiftName, openedAt: s.openedAt, closedAt: s.closedAt,
            sales: money(bySession.get(s.id)), openingCash: s.openingCash, ...cashDifference("openingDifference", s.openingDifference),
            expectedCash: s.status === "open" ? r.balance ?? "0.00" : s.expectedCash!, countedCash: s.countedCash, ...cashDifference("cashDifference", s.difference),
        })),
        totals: {
            sales: {
                ...money(all.get("all")), discounts: fromCents(sums.discount), tax: fromCents(sums.tax), includedTax: fromCents(sums.includedTax),
                deliveryFees: fromCents(sums.delivery), platformDue: fromCents(sums.due),
            },
            byOrderType: ["takeaway", "delivery", "dine_in"].filter((t) => byType.has(t)).map((orderType) => ({ orderType, ...money(byType.get(orderType)) })),
            byPlatform: [...byPlatform].map(([id, s]) => ({ groupModuleId: id, name: platforms.get(id)!.name, ...money(s), due: fromCents(platforms.get(id)!.due) })),
            byFinancialAccount: [...accounts.values()].sort((a, b) => b.received - a.received || a.name.localeCompare(b.name)).map((a) => ({
                id: a.id, name: a.name, type: a.type, payments: a.payments,
                received: fromCents(a.received), refunded: fromCents(a.refunded), net: fromCents(a.received - a.refunded),
            })),
            refunds: { count: refunds.count, amount: fromCents(refunds.cents) },
            voids: { count: Number(voidRows[0].n), amount: fromCents(toCents(voidRows[0].total)) },
            cancelled: { count: cancelled.count, amount: fromCents(cancelled.cents) },
            openTables: { count: open.count, amount: fromCents(open.cents) },
            uncollectedDelivery: { orders: withDrivers.count, amount: fromCents(withDrivers.cents) },
        },
    };
};

/** What went in and out of each drawer during its session: opening cash + these = expected cash. */
export const loadDrawerMoves = async (sessionIds: string[]) => {
    const rows = sessionIds.length ? await db.select({
        sessionId: posSessions.id, type: financialTransactions.type,
        total: sql<string>`SUM(IF(${financialTransactions.direction} = 'in', ${financialTransactions.amount}, -${financialTransactions.amount}))`,
    }).from(financialTransactions).innerJoin(posSessions, and(
        eq(posSessions.id, financialTransactions.sessionId), eq(posSessions.financialAccountId, financialTransactions.financialAccountId),
    )).where(and(inArray(posSessions.id, sessionIds), sql`COALESCE(${financialTransactions.referenceType}, '') <> 'session_close'`))
        .groupBy(posSessions.id, financialTransactions.type) : [];
    const known = ["sale", "delivery_cash", "refund", "cash_in", "cash_out"];
    return (sessionId: string) => {
        const moves = rows.filter((r) => r.sessionId === sessionId).map((r) => ({ type: r.type as string, cents: toCents(r.total, "total") }));
        const sum = (type: string) => moves.reduce((t, m) => (m.type === type ? t + m.cents : t), 0);
        return {
            cashSales: fromCents(sum("sale")),
            deliveryCashCollected: fromCents(sum("delivery_cash")),
            cashIn: fromCents(sum("cash_in")),
            cashOut: fromCents(Math.abs(sum("cash_out"))),
            refunds: fromCents(Math.abs(sum("refund"))),
            // حركات الأدمن على الدرج أثناء الجلسة: مصروفات وتحويلات وتسويات
            other: fromCents(moves.reduce((t, m) => (known.includes(m.type) ? t : t + m.cents), 0)),
        };
    };
};

export type PosReport = Awaited<ReturnType<typeof buildPosReport>>;
export type ReportSession = PosReport["sessions"][number];

/** Back to a signed amount, so a shortage and an over can be added up. */
const signed = (amount: string | null, type: DifferenceType | null) => (amount && type === "shortage" ? `-${amount}` : amount);

/** Adds up the sessions of one cashier, shift, branch or day. */
export const sumSessions = (sessions: ReportSession[]) => {
    const sum = (pick: (s: ReportSession) => string | null) => fromCents(sessions.reduce((t, s) => t + toCents(pick(s) ?? "0"), 0));
    const open = sessions.filter((s) => s.status === "open").length;
    return {
        sessions: sessions.length, openSessions: open, orders: sessions.reduce((t, s) => t + s.sales.count, 0), sales: sum((s) => s.sales.net),
        ...cashDifference("openingDifference", sum((s) => signed(s.openingDifference, s.openingDifferenceType))), expectedCash: sum((s) => s.expectedCash),
        // لا يوجد عد كامل قبل قفل كل الجلسات
        countedCash: open ? null : sum((s) => s.countedCash), ...cashDifference("cashDifference", sum((s) => signed(s.cashDifference, s.cashDifferenceType))),
    };
};

export const groupSessions = <T extends object>(sessions: ReportSession[], key: (s: ReportSession) => string, head: (s: ReportSession) => T) => {
    const map = new Map<string, ReportSession[]>();
    for (const s of sessions) map.set(key(s), [...(map.get(key(s)) ?? []), s]);
    return [...map.values()].map((list) => ({ ...head(list[0]), ...sumSessions(list) }));
};

const row = (label: string, value: string | number): PrintLine => ({ text: `${label}  ${value}` });
const DIFFERENCE_NAMES: Record<DifferenceType, string> = { over: "Cash over", shortage: "Cash shortage", balanced: "Cash difference" };
/** "Cash shortage  15.00" */
const differenceText = (d: { cashDifference: string | null; cashDifferenceType: DifferenceType | null }) =>
    `${DIFFERENCE_NAMES[d.cashDifferenceType ?? "balanced"]}  ${d.cashDifference ?? "-"}`;
const heading = (text: string): PrintLine => ({ text, bold: true });
const at = (d: Date) => dayjs(d).tz(TIMEZONE).format("YYYY-MM-DD HH:mm");
const TYPE_NAMES: Record<string, string> = { takeaway: "Takeaway", delivery: "Delivery", dine_in: "Dine in" };

const salesLines = (t: PosReport["totals"]): PrintLine[] => [
    heading("SALES"), row("Orders", t.sales.count), row("Total", t.sales.gross),
    ...(toCents(t.sales.refunded) ? [row("Refunded", `-${t.sales.refunded}`)] : []),
    { text: `Net  ${t.sales.net}`, bold: true, size: 2 },
    ...(toCents(t.sales.tax) ? [row("Tax", t.sales.tax)] : []),
    ...(toCents(t.sales.discounts) ? [row("Coupons", t.sales.discounts)] : []),
    ...(toCents(t.sales.deliveryFees) ? [row("Delivery fees", t.sales.deliveryFees)] : []),
    ...t.byOrderType.map((o) => row(`${TYPE_NAMES[o.orderType]} (${o.count})`, o.net)),
    ...t.byPlatform.map((p) => row(`${p.name} (${p.count})`, p.net)),
    heading("PAYMENTS"), ...t.byFinancialAccount.map((a) => row(a.name, a.net)),
    ...(toCents(t.sales.platformDue) ? [row("Owed by platforms", t.sales.platformDue)] : []),
    ...(t.uncollectedDelivery.orders ? [row(`With drivers (${t.uncollectedDelivery.orders})`, t.uncollectedDelivery.amount)] : []),
    ...(t.openTables.count ? [row(`Open tables (${t.openTables.count})`, t.openTables.amount)] : []),
    ...(t.voids.count ? [row(`Voids (${t.voids.count})`, t.voids.amount)] : []),
    ...(t.cancelled.count ? [row(`Cancelled (${t.cancelled.count})`, t.cancelled.amount)] : []),
];

const slip = async (restaurantId: string, branchId: string, type: "session_report" | "shift_report" | "z_report", lines: PrintLine[]) => {
    const { title, printerFor } = await printHeader(db, restaurantId, branchId);
    return { printerId: printerFor("receipt"), type, copies: 1, lines: [...title, ...lines, row("Printed", at(new Date()))] };
};

/** X report while the session is open, Z report after it closes. */
export const buildSessionSlip = async (
    restaurantId: string, s: ReportSession, totals: PosReport["totals"],
    cash: { opening: string; cashSales: string; deliveryCashCollected: string; cashIn: string; cashOut: string; refunds: string; other: string; expected: string | null }
) => slip(restaurantId, s.branchId, "session_report", [
    { text: `${s.status === "open" ? "X" : "Z"} REPORT  ${s.number}`, bold: true, size: 2 },
    { text: `${s.cashPointName}  ${s.cashierName}` }, row("Opened", at(s.openedAt)), ...(s.closedAt ? [row("Closed", at(s.closedAt))] : []),
    ...salesLines(totals),
    heading("CASH DRAWER"), row("Opening", cash.opening), row("Cash sales", cash.cashSales),
    ...(toCents(cash.deliveryCashCollected) ? [row("From drivers", cash.deliveryCashCollected)] : []),
    ...(toCents(cash.cashIn) ? [row("Cash in", cash.cashIn)] : []), ...(toCents(cash.cashOut) ? [row("Cash out", `-${cash.cashOut}`)] : []),
    ...(toCents(cash.refunds) ? [row("Refunds", `-${cash.refunds}`)] : []), ...(toCents(cash.other) ? [row("Other", cash.other)] : []),
    row("Expected", cash.expected ?? "0.00"),
    ...(s.countedCash !== null ? [row("Counted", s.countedCash), { text: differenceText(s), bold: true, size: 2 }] : []),
]);

const cashierLines = (rows: { name: string; expectedCash: string; countedCash: string | null; cashDifference: string; cashDifferenceType: DifferenceType | null; sales: string }[]) =>
    rows.flatMap((c) => [heading(c.name), row("Sales", c.sales), row("Expected cash", c.expectedCash), row("Counted", c.countedCash ?? "-"), { text: differenceText(c) }]);

export const buildDaySlip = async (
    restaurantId: string, branchId: string, date: string, totals: PosReport["totals"], openSessions: number,
    byCashier: Parameters<typeof cashierLines>[0], total: Parameters<typeof differenceText>[0]
) => slip(restaurantId, branchId, "z_report", [
    { text: `Z REPORT  ${date}`, bold: true, size: 2 }, ...(openSessions ? [heading(`NOT FINAL - ${openSessions} open sessions`)] : []),
    ...salesLines(totals), heading("CASHIERS"), ...cashierLines(byCashier), { text: differenceText(total), bold: true, size: 2 },
]);

/** What a cashier sold in the shift they just closed. */
export const buildShiftReport = async (restaurantId: string, branchId: string, cashierShiftId: string) => {
    const { sessions, totals } = await buildPosReport(eq(posSessions.cashierShiftId, cashierShiftId));
    const sum = sumSessions(sessions);
    const printJobs = [await slip(restaurantId, branchId, "shift_report", [
        { text: "SHIFT REPORT", bold: true, size: 2 }, { text: [sessions[0]?.shiftName, sessions[0]?.cashierName].filter(Boolean).join("  ") },
        ...salesLines(totals), ...sessions.flatMap((s) => [heading(`${s.number}  ${s.cashPointName}`), row("Expected cash", s.expectedCash), row("Counted", s.countedCash ?? "-"), { text: differenceText(s) }]),
        { text: differenceText(sum), bold: true, size: 2 },
    ])];
    return { ...totals, printJobs };
};
