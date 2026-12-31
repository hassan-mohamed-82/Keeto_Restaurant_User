import { and, asc, eq, exists, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { db } from "../models/connection";
import {
    branches, cashierMen, cashiers, cashierShifts, FinancialAccounts, groupModules, orderPayments, orderRefunds, orders, posOrderDetails, posSessions,
} from "../models/schema";
import { BadRequest } from "../Errors";
import { parseFilterDate } from "../utils/filterDate";
import { cashDifference, fromCents, toCents } from "./money.helper";
import { posDetailsJoin } from "./posOrderDetails.helper";
import { businessDate, businessDays, loadDrawerMoves, NOT_SOLD } from "./posReport.helper";
import { sessionNumber } from "./posSession.helper";
import { SAME_RUN_MS } from "./shiftClosing.helper";

/*
 * The POS reports of the admin panel.
 * Daily and products: an order counts at the time it was made, and money at the time it was received or returned.
 * Shifts: a shift counts whole, in the day it started, with the orders and the money of its own drawers.
 */

export type PosReportFilters = {
    from?: string; to?: string; cashPointId?: string; cashierManId?: string; shiftId?: string;
    orderType?: "takeaway" | "delivery" | "dine_in"; groupModuleId?: string; financialAccountId?: string;
};
export type PosReportScope = { restaurantId: string; branchId?: string };
export type Range = { start: Date; end: Date };

const MAX_DAYS = 366;
const HOUR_MS = 3_600_000;

/** A day without a time starts and ends when the daily order number restarts. Default: today. */
export const reportRange = (resetTime: string | null, q: Pick<PosReportFilters, "from" | "to">): Range => {
    const isDay = (v: string) => v.length === 10;
    const to = q.to ?? (q.from && isDay(q.from) ? q.from : undefined);
    const today = businessDate(resetTime);
    const from = q.from ?? (to ? to.slice(0, 10) : today);
    const start = isDay(from) ? businessDays(resetTime, from, from).start : parseFilterDate(from, "start");
    const end = !to ? (q.from ? new Date() : new Date(businessDays(resetTime, today, today).end.getTime() - 1))
        : isDay(to) ? new Date(businessDays(resetTime, to, to).end.getTime() - 1) : parseFilterDate(to, "end");
    if (start > end) throw new BadRequest("from must be before to");
    if (end.getTime() - start.getTime() > (MAX_DAYS + 1) * 24 * HOUR_MS) throw new BadRequest(`Choose ${MAX_DAYS} days or less`);
    return { start, end };
};

const drawerWhere = (scope: PosReportScope, q: PosReportFilters) => and(
    eq(posSessions.restaurantId, scope.restaurantId),
    scope.branchId ? eq(posSessions.branchId, scope.branchId) : undefined,
    q.cashPointId ? eq(posSessions.cashierId, q.cashPointId) : undefined,
    q.cashierManId ? eq(posSessions.cashierManId, q.cashierManId) : undefined,
    q.shiftId ? eq(cashierShifts.shiftId, q.shiftId) : undefined,
);
const orderWhere = (q: PosReportFilters) => and(
    q.orderType ? eq(orders.orderType, q.orderType) : undefined,
    q.groupModuleId ? eq(posOrderDetails.groupModuleId, q.groupModuleId) : undefined,
);
const paidWith = (accountId?: string) => (accountId ? exists(
    db.select({ one: sql`1` }).from(orderPayments).where(and(eq(orderPayments.orderId, orders.id), eq(orderPayments.financialAccountId, accountId)))
) : undefined);
const within = (column: typeof orders.createdAt | typeof orderPayments.createdAt | typeof orderRefunds.createdAt, range?: Range) =>
    (range ? and(gte(column, range.start), lte(column, range.end)) : undefined);

/** Conditions of the orders that count in the daily and the products report. */
export const orderFilter = (scope: PosReportScope, q: PosReportFilters, range?: Range) =>
    and(drawerWhere(scope, q), orderWhere(q), paidWith(q.financialAccountId), within(orders.createdAt, range));

type Bucket = { count: number; cents: number };
type Sales = { orders: number; sales: number; refunds: number };
type Figures = Sales & {
    discounts: number; tax: number; includedTax: number; serviceCharges: number; deliveryFees: number;
    types: Map<string, Sales>; platforms: Map<string, Sales & { name: string | null }>;
    accounts: Map<string, { name: string; type: string | null; received: number; refunded: number }>;
    platformDue: Bucket; withDrivers: Bucket; open: Bucket; cancelled: Bucket;
};

const bucket = (): Bucket => ({ count: 0, cents: 0 });
const newFigures = (): Figures => ({
    orders: 0, sales: 0, refunds: 0, discounts: 0, tax: 0, includedTax: 0, serviceCharges: 0, deliveryFees: 0,
    types: new Map(), platforms: new Map(), accounts: new Map(),
    platformDue: bucket(), withDrivers: bucket(), open: bucket(), cancelled: bucket(),
});
const getOr = <K, V>(map: Map<K, V>, key: K, make: () => V) => {
    if (!map.has(key)) map.set(key, make());
    return map.get(key)!;
};
const addTo = (b: Bucket, count: number, cents: number) => {
    b.count += count;
    b.cents += cents;
};

type Source = {
    where: SQL | undefined; filters: PosReportFilters; range?: Range;
    /** What the rows are grouped by, from the time column of each row. */
    key: (time: SQL) => SQL<string>;
    /** The figures one group belongs to, for example the total and its day. */
    targets: (key: string) => string[];
};

/** Orders, money received and money returned, added up into named groups. */
const collect = async ({ where, filters: q, range, key, targets }: Source) => {
    const total = (column: any) => sql<string>`COALESCE(SUM(${column}), 0)`;
    const n = sql<string>`COUNT(*)`;
    const money = { accountId: FinancialAccounts.id, name: FinancialAccounts.name, type: FinancialAccounts.type };
    const drawers = and(where, orderWhere(q));
    const orderKey = key(sql`${orders.createdAt}`), payKey = key(sql`${orderPayments.createdAt}`), refundKey = key(sql`${orderRefunds.createdAt}`);

    const [orderRows, paymentRows, refundRows] = await Promise.all([
        db.select({
            key: orderKey, orderType: orders.orderType, status: posOrderDetails.posStatus, paymentStatus: posOrderDetails.posPaymentStatus,
            isDue: posOrderDetails.isPlatformDue, platformId: posOrderDetails.groupModuleId, platformName: groupModules.groupName,
            n, total: total(orders.totalAmount), discount: total(orders.discountAmount), tax: total(orders.taxAmount),
            includedTax: total(orders.includedTaxAmount), delivery: total(orders.deliveryFee), service: total(posOrderDetails.serviceCharge),
        }).from(orders)
            .innerJoin(posOrderDetails, posDetailsJoin).innerJoin(posSessions, eq(posSessions.id, posOrderDetails.posSessionId))
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId)).leftJoin(groupModules, eq(groupModules.id, posOrderDetails.groupModuleId))
            .where(and(drawers, paidWith(q.financialAccountId), within(orders.createdAt, range)))
            .groupBy(orderKey, orders.orderType, posOrderDetails.posStatus, posOrderDetails.posPaymentStatus, posOrderDetails.isPlatformDue, posOrderDetails.groupModuleId, groupModules.groupName),
        db.select({ key: payKey, ...money, total: total(orderPayments.amount) }).from(orderPayments)
            .innerJoin(orders, eq(orders.id, orderPayments.orderId)).innerJoin(posOrderDetails, posDetailsJoin)
            .innerJoin(posSessions, eq(posSessions.id, orderPayments.sessionId)).innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderPayments.financialAccountId))
            .where(and(drawers, within(orderPayments.createdAt, range), q.financialAccountId ? eq(orderPayments.financialAccountId, q.financialAccountId) : undefined))
            .groupBy(payKey, FinancialAccounts.id, FinancialAccounts.name, FinancialAccounts.type),
        db.select({
            key: refundKey, ...money, orderType: orders.orderType, status: posOrderDetails.posStatus,
            platformId: posOrderDetails.groupModuleId, platformName: groupModules.groupName, total: total(orderRefunds.amount),
        }).from(orderRefunds)
            .innerJoin(orders, eq(orders.id, orderRefunds.orderId)).innerJoin(posOrderDetails, posDetailsJoin)
            .innerJoin(posSessions, eq(posSessions.id, orderRefunds.sessionId)).innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId))
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, orderRefunds.financialAccountId)).leftJoin(groupModules, eq(groupModules.id, posOrderDetails.groupModuleId))
            .where(and(drawers, within(orderRefunds.createdAt, range), q.financialAccountId ? eq(orderRefunds.financialAccountId, q.financialAccountId) : undefined))
            .groupBy(refundKey, FinancialAccounts.id, FinancialAccounts.name, FinancialAccounts.type, orders.orderType, posOrderDetails.posStatus, posOrderDetails.groupModuleId, groupModules.groupName),
    ]);

    const groups = new Map<string, Figures>();
    const each = (k: string, run: (f: Figures) => void) => targets(String(k)).forEach((t) => run(getOr(groups, t, newFigures)));
    const parts = (f: Figures, r: { orderType: string | null; platformId: string | null; platformName: string | null }): Sales[] => [
        f, getOr(f.types, r.orderType!, () => ({ orders: 0, sales: 0, refunds: 0 })),
        ...(r.platformId ? [getOr(f.platforms, r.platformId, () => ({ orders: 0, sales: 0, refunds: 0, name: r.platformName }))] : []),
    ];
    const account = (f: Figures, r: { accountId: string; name: string; type: string | null }) =>
        getOr(f.accounts, r.accountId, () => ({ name: r.name, type: r.type, received: 0, refunded: 0 }));

    for (const r of orderRows) each(r.key, (f) => {
        const count = Number(r.n), cents = toCents(r.total);
        if ((NOT_SOLD as string[]).includes(r.status!)) {
            if (r.status !== "merged") addTo(r.status === "cancelled" ? f.cancelled : f.open, count, cents);
            return;
        }
        for (const p of parts(f, r)) {
            p.orders += count;
            p.sales += cents;
        }
        f.discounts += toCents(r.discount);
        f.tax += toCents(r.tax);
        f.includedTax += toCents(r.includedTax);
        f.serviceCharges += toCents(r.service);
        f.deliveryFees += toCents(r.delivery);
        if (r.isDue) addTo(f.platformDue, count, cents);
        if (r.orderType === "delivery" && r.paymentStatus === "unpaid") addTo(f.withDrivers, count, cents);
    });
    for (const r of paymentRows) each(r.key, (f) => { account(f, r).received += toCents(r.total); });
    for (const r of refundRows) each(r.key, (f) => {
        const cents = toCents(r.total);
        account(f, r).refunded += cents;
        // الطلب الملغي ليس ضمن المبيعات أصلاً، فلا يُخصم مرتين
        if (r.status !== "cancelled") for (const p of parts(f, r)) p.refunds += cents;
    });
    return groups;
};

const presentSales = (s: Sales) => ({
    ordersCount: s.orders, totalSales: fromCents(s.sales), refunds: fromCents(s.refunds), netSales: fromCents(s.sales - s.refunds),
});
const presentBucket = (b: Bucket) => ({ ordersCount: b.count, amount: fromCents(b.cents) });

/** The same keys in every report: the total, each day, and each shift. */
const presentFigures = (f: Figures = newFigures()) => {
    const accounts = [...f.accounts].sort(([, a], [, b]) => b.received - a.received || a.name.localeCompare(b.name));
    return {
        ...presentSales(f),
        discounts: fromCents(f.discounts), tax: fromCents(f.tax), includedTax: fromCents(f.includedTax), serviceCharges: fromCents(f.serviceCharges), deliveryFees: fromCents(f.deliveryFees),
        orderTypes: ["takeaway", "delivery", "dine_in"].filter((t) => f.types.has(t)).map((orderType) => ({ orderType, ...presentSales(f.types.get(orderType)!) })),
        platforms: [...f.platforms].map(([id, p]) => ({ id, name: p.name, ...presentSales(p) })),
        moneyReceived: fromCents(accounts.reduce((t, [, a]) => t + a.received - a.refunded, 0)),
        financialAccounts: accounts.map(([id, a]) => ({
            id, name: a.name, type: a.type, received: fromCents(a.received), refunded: fromCents(a.refunded), net: fromCents(a.received - a.refunded),
        })),
        owedByPlatforms: presentBucket(f.platformDue), cashWithDrivers: presentBucket(f.withDrivers),
        openOrders: presentBucket(f.open), cancelledOrders: presentBucket(f.cancelled),
    };
};

export const buildDailyReport = async (scope: PosReportScope, q: PosReportFilters, range: Range, resetTime: string | null) => {
    // Hours counted from the start of a business day. The day can start at 05:30, and the clock changes by whole hours
    const firstDay = businessDate(resetTime, range.start), base = businessDays(resetTime, firstDay, firstDay).start;
    const baseText = sql.raw(`'${base.toISOString().slice(0, 19).replace("T", " ")}'`);
    const groups = await collect({
        where: drawerWhere(scope, q), filters: q, range,
        key: (time) => sql<string>`TIMESTAMPDIFF(HOUR, ${baseText}, ${time})`,
        targets: (hour) => ["total", businessDate(resetTime, new Date(base.getTime() + Number(hour) * HOUR_MS))],
    });
    return {
        total: presentFigures(groups.get("total")),
        days: [...groups.keys()].filter((k) => k !== "total").sort().map((date) => ({ date, ...presentFigures(groups.get(date)) })),
    };
};

type ShiftRow = { shift: typeof cashierShifts.$inferSelect; branchName: string; cashierName: string | null; userName: string | null };

/** The cashiers who worked the same shift on the same day, together. */
const groupRuns = (rows: ShiftRow[]) => {
    const runs: { key: string; end: number; rows: ShiftRow[] }[] = [];
    for (const row of rows) {
        const s = row.shift, key = `${s.branchId}|${s.shiftId ?? s.shiftName}`, end = (s.expectedEndAt ?? s.startedAt).getTime();
        const run = runs.find((r) => r.key === key && Math.abs(r.end - end) <= SAME_RUN_MS);
        if (run) run.rows.push(row);
        else runs.push({ key, end, rows: [row] });
    }
    return runs.reverse();
};

export const buildShiftsReport = async (scope: PosReportScope, q: PosReportFilters, range: Range, resetTime: string | null, page: number, limit: number) => {
    const rows = await db.selectDistinct({ shift: cashierShifts, branchName: branches.name, cashierName: cashierMen.name, userName: cashierMen.userName })
        .from(cashierShifts)
        .innerJoin(posSessions, eq(posSessions.cashierShiftId, cashierShifts.id))
        .innerJoin(branches, eq(branches.id, cashierShifts.branchId)).innerJoin(cashierMen, eq(cashierMen.id, cashierShifts.cashierManId))
        .where(and(drawerWhere(scope, q), gte(cashierShifts.startedAt, range.start), lte(cashierShifts.startedAt, range.end)))
        .orderBy(asc(cashierShifts.startedAt), asc(cashierShifts.id));
    const all = groupRuns(rows), runs = all.slice((page - 1) * limit, page * limit);
    const pagination = { page, limit, totalItems: all.length, totalPages: Math.ceil(all.length / limit) };
    if (!runs.length) return { shifts: [], pagination };

    const runOf = new Map(runs.flatMap((r, i) => r.rows.map((x) => [x.shift.id, `run:${i}`] as const)));
    const where = and(drawerWhere(scope, q), inArray(posSessions.cashierShiftId, [...runOf.keys()]));
    const [figures, drawers] = await Promise.all([
        collect({ where, filters: q, key: () => sql<string>`${posSessions.cashierShiftId}`, targets: (id) => [runOf.get(id)!, id] }),
        db.select({ session: posSessions, posName: cashiers.name, balance: FinancialAccounts.balance }).from(posSessions)
            .innerJoin(cashierShifts, eq(cashierShifts.id, posSessions.cashierShiftId)).innerJoin(cashiers, eq(cashiers.id, posSessions.cashierId))
            .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, posSessions.financialAccountId))
            .where(where).orderBy(asc(posSessions.openedAt), asc(posSessions.number)),
    ]);
    const moves = await loadDrawerMoves(drawers.map((d) => d.session.id));

    const shifts = runs.map((run, i) => {
        const list = run.rows.map((r) => r.shift), open = list.some((s) => s.status === "open");
        const names = new Map(run.rows.map((r) => [r.shift.id, r.cashierName || r.userName]));
        const mine = drawers.filter((d) => names.has(d.session.cashierShiftId));
        const expectedOf = (d: (typeof mine)[number]) => (d.session.status === "open" ? d.balance ?? "0.00" : d.session.expectedCash!);
        const allCounted = mine.every((d) => d.session.status === "closed");
        const sum = (pick: (d: (typeof mine)[number]) => string | null) => fromCents(mine.reduce((t, d) => t + toCents(pick(d) ?? "0"), 0));
        const startedAt = list[0].startedAt;
        return {
            shiftId: list[0].shiftId, shiftName: list[0].shiftName, date: businessDate(resetTime, startedAt),
            branchId: list[0].branchId, branchName: run.rows[0].branchName, status: open ? "open" : "closed", startedAt,
            endedAt: open ? null : new Date(Math.max(...list.map((s) => s.endedAt!.getTime()))),
            ...presentFigures(figures.get(`run:${i}`)),
            cash: {
                expected: sum(expectedOf), counted: allCounted ? sum((d) => d.session.countedCash) : null,
                ...cashDifference("difference", allCounted ? sum((d) => d.session.difference) : null),
            },
            cashiers: run.rows.map(({ shift: s }) => ({
                cashierManId: s.cashierManId, name: names.get(s.id)!, status: s.status, startedAt: s.startedAt, endedAt: s.endedAt,
                ...presentSales(figures.get(s.id) ?? newFigures()),
            })),
            drawers: mine.map((d) => ({
                sessionId: d.session.id, sessionNumber: sessionNumber(d.session.number), cashPointId: d.session.cashierId, cashPointName: d.posName,
                cashierName: names.get(d.session.cashierShiftId)!, status: d.session.status, openedAt: d.session.openedAt, closedAt: d.session.closedAt,
                openingCash: d.session.openingCash, ...moves(d.session.id),
                expectedCash: expectedOf(d), countedCash: d.session.countedCash, ...cashDifference("difference", d.session.difference),
            })),
        };
    });
    return { shifts, pagination };
};
