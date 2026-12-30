import { Request, Response } from "express";
import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { cashiers, FinancialAccounts, financialTransactions, hallTables, orders, posOrderDetails, posSessions, type CashierShift } from "../../models/schema";
import { BadRequest, ConflictError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { DbTx, lockAccounts, postLedgerEntry } from "../../helpers/financialLedger.helper";
import { cashDifference, fromCents, toCents, toPositiveCents } from "../../helpers/money.helper";
import {
    findOpenSessionOfPos, findOpenShift, listOpenSessions, lockOpenShift, runOpeningTx, runPosTx, presentSession, sessionNumber,
} from "../../helpers/posSession.helper";
import { buildPosReport, buildSessionSlip } from "../../helpers/posReport.helper";
import { ON_TABLE } from "../../helpers/posDineIn.helper";
import { getCashier, type CashierMan } from "../../middlewares/cashierAuth";
import { posDetailsJoin } from "../../helpers/posOrderDetails.helper";
import { notifyDrawersChanged, notifyPosBranch } from "../../services/socket/socketService";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";

const lockOwnSession = async (tx: DbTx, cashierManId: string, id: string) => {
    const [session] = await tx.select().from(posSessions)
        .where(and(eq(posSessions.id, id), eq(posSessions.cashierManId, cashierManId))).limit(1).for("update");
    if (!session) throw new NotFound("Session not found");
    if (session.status !== "open") {
        throw new ConflictError("This session is closed", { reason: "SESSION_NOT_OPEN" });
    }
    return session;
};

// GET /sessions/current
export const getCurrentSessions = async (_req: Request, res: Response) => SuccessResponse(res, {
    message: "Open sessions fetched successfully",
    data: await listOpenSessions(db, getCashier(res).id),
});

const posInUse = () => new ConflictError("This POS already has an open session", { reason: "CASH_POINT_IN_USE" });

const parseOpeningCash = (value: unknown) => {
    const cents = toCents(value, "openingCash");
    if (cents < 0) throw new BadRequest("openingCash can't be negative");
    return cents;
};

/** openingCents null = the cash the POS account holds now, as the last session left it. */
const createSession = async (
    tx: DbTx, cashier: CashierMan, shift: CashierShift, posId: string, openingCents: number | null
) => {
    const [pos] = await tx.select().from(cashiers)
        .where(and(eq(cashiers.id, posId), eq(cashiers.branchid, shift.branchId))).limit(1).for("update");
    if (!pos) throw new NotFound("POS not found in your branch");
    if (pos.status !== "active" || pos.cashier_active === false) {
        throw new ConflictError("This POS is inactive", { reason: "CASH_POINT_INACTIVE" });
    }
    if (await findOpenSessionOfPos(tx, pos.id)) {
        throw posInUse();
    }
    // درج واحد لا يُعدّ لكاشيرين في نفس الوقت
    const owners = await tx.select({ id: cashiers.id }).from(cashiers)
        .where(eq(cashiers.financialAccountId, pos.financialAccountId)).limit(2);
    if (owners.length > 1) {
        throw new ConflictError("This POS shares its cash account with another POS. Ask the admin to give it its own", {
            reason: "ACCOUNT_SHARED",
        });
    }

    // صف الفرع مقفول من runOpeningTx، فلا تأخذ جلستان نفس الرقم
    const [last] = await tx.select({ n: max(posSessions.number) }).from(posSessions)
        .where(eq(posSessions.branchId, shift.branchId));

    const account = (await lockAccounts(tx, cashier.restaurantId, [pos.financialAccountId])).get(pos.financialAccountId)!;
    const balance = toCents(account.balance ?? "0", "balance");
    const opening = openingCents ?? balance;
    const difference = opening - balance;
    const id = uuidv4();
    if (difference !== 0) {
        await postLedgerEntry(tx, {
            restaurantId: cashier.restaurantId, accountId: account.id, cashierId: pos.id, cents: difference,
            type: "adjustment", referenceType: "session_open", referenceId: id,
            note: "Count difference at session opening", createdBy: cashier.id,
        });
    }

    await tx.insert(posSessions).values({
        id, restaurantId: cashier.restaurantId, branchId: shift.branchId, number: Number(last?.n ?? 0) + 1,
        cashierShiftId: shift.id, cashierManId: cashier.id, cashierId: pos.id, openCashierId: pos.id,
        financialAccountId: account.id, openingCash: fromCents(opening),
        openingDifference: fromCents(difference), openedAt: new Date(),
    }).catch((err: any) => {
        // كاشيرين على نفس الـ POS في نفس اللحظة: الـ unique key يسمح لواحد فقط
        throw (err?.cause ?? err)?.code === "ER_DUP_ENTRY" ? posInUse() : err;
    });
    const [row] = await tx.select().from(posSessions).where(eq(posSessions.id, id));
    return { ...presentSession(row, pos.name), ...cashDifference("openingDifference", row.openingDifference) };
};

/** Starting a shift opens its first session. The POS can be left out when the branch has only one. */
export const openFirstSession = async (
    tx: DbTx, cashier: CashierMan, shift: CashierShift, cashPointId?: string | null, openingCash?: string | number | null
) => {
    let posId = cashPointId;
    if (!posId) {
        const active = await tx.select({ id: cashiers.id, name: cashiers.name }).from(cashiers).where(and(
            eq(cashiers.branchid, shift.branchId), eq(cashiers.status, "active"), eq(cashiers.cashier_active, true)
        ));
        if (active.length !== 1) {
            throw new BadRequest(active.length ? "Choose the POS you will work on" : "This branch has no active POS", {
                reason: "CASH_POINT_REQUIRED", cashPoints: active,
            });
        }
        posId = active[0].id;
    }
    return createSession(tx, cashier, shift, posId, openingCash === undefined || openingCash === null ? null : parseOpeningCash(openingCash));
};

// POST /sessions/open  { cashPointId, openingCash }
// جلسة إضافية على POS آخر، أو جلسة جديدة بعد قفل السابقة في نفس الوردية
export const openSession = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const opening = parseOpeningCash(req.body.openingCash);

    const notStarted = () => new ConflictError("Start a shift first", { reason: "SHIFT_NOT_STARTED" });
    const current = await findOpenShift(db, cashier.id);
    if (!current) throw notStarted();

    const data = await runOpeningTx(current.branchId, async (tx) => {
        const shift = await lockOpenShift(tx, cashier.id);
        // الوردية قد تُقفل أو تتغير قبل القفل
        if (!shift || shift.id !== current.id) throw notStarted();
        return createSession(tx, cashier, shift, req.body.cashPointId, opening);
    });
    notifyDrawersChanged(current.branchId);
    return SuccessResponse(res, { message: "Session opened", data }, 201);
};

// POST /sessions/:id/cash-movements  { type: in | out, amount, reason }
export const addCashMovement = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { type, reason } = req.body;
    const cents = toPositiveCents(req.body.amount);

    const data = await runPosTx(async (tx) => {
        const session = await lockOwnSession(tx, cashier.id, req.params.id);
        const entry = await postLedgerEntry(tx, {
            restaurantId: session.restaurantId, accountId: session.financialAccountId, cashierId: session.cashierId,
            sessionId: session.id, cents: type === "in" ? cents : -cents, type: type === "in" ? "cash_in" : "cash_out",
            referenceType: "session", referenceId: session.id, note: reason, createdBy: cashier.id, requireFunds: true,
        });
        return { id: entry.id, type, amount: fromCents(cents), reason, cashNow: entry.balance };
    });
    return SuccessResponse(res, { message: "Cash movement saved", data }, 201);
};

/** Tables this session opened that are not paid yet. */
const openTables = async (conn: DbTx | typeof db, sessionId: string) => conn.select({
    id: orders.id, dailyOrderNumber: orders.dailyOrderNumber, tableNumber: hallTables.tblNumber, totalAmount: orders.totalAmount,
}).from(orders).innerJoin(posOrderDetails, posDetailsJoin).leftJoin(hallTables, eq(hallTables.id, posOrderDetails.tableId))
    .where(and(eq(posOrderDetails.posSessionId, sessionId), inArray(posOrderDetails.posStatus, [...ON_TABLE]))).orderBy(asc(orders.dailyOrderNumber));

/** Sales and cash of one session. X report while it is open, Z report after it closes. */
const sessionReport = async (cashierManId: string, id: string) => {
    const [found] = await db.select({ session: posSessions, name: cashiers.name, balance: FinancialAccounts.balance })
        .from(posSessions)
        .innerJoin(cashiers, eq(cashiers.id, posSessions.cashierId))
        .innerJoin(FinancialAccounts, eq(FinancialAccounts.id, posSessions.financialAccountId))
        .where(and(eq(posSessions.id, id), eq(posSessions.cashierManId, cashierManId))).limit(1);
    if (!found) throw new NotFound("Session not found");
    const { session } = found;

    const rows = await db.select({
        type: financialTransactions.type, reference: financialTransactions.referenceType,
        total: sql<string>`SUM(IF(${financialTransactions.direction} = 'in', ${financialTransactions.amount}, -${financialTransactions.amount}))`,
    }).from(financialTransactions).where(and(
        eq(financialTransactions.sessionId, session.id),
        eq(financialTransactions.financialAccountId, session.financialAccountId),
    )).groupBy(financialTransactions.type, financialTransactions.referenceType);

    const movements = rows.filter((r) => r.reference !== "session_close")
        .map((r) => ({ type: r.type, cents: toCents(r.total, "total") }));
    const sum = (...types: string[]) => movements.reduce((t, m) => (types.includes(m.type) ? t + m.cents : t), 0);
    const known = ["sale", "delivery_cash", "refund", "cash_in", "cash_out"];
    const other = movements.reduce((t, m) => (known.includes(m.type) ? t : t + m.cents), 0);

    const cash = {
        cashAccountId: session.financialAccountId,
        opening: session.openingCash,
        ...cashDifference("openingDifference", session.openingDifference),
        cashSales: fromCents(sum("sale")),
        deliveryCashCollected: fromCents(sum("delivery_cash")),
        cashIn: fromCents(sum("cash_in")),
        cashOut: fromCents(Math.abs(sum("cash_out"))),
        refunds: fromCents(Math.abs(sum("refund"))),
        // حركات الأدمن على الدرج أثناء الجلسة: مصروفات وتحويلات وتسويات
        other: fromCents(other),
        expected: session.status === "open" ? found.balance ?? "0.00" : session.expectedCash,
    };
    const [{ sessions: [row], totals }, openOrders] = await Promise.all([
        buildPosReport(eq(posSessions.id, session.id)), openTables(db, session.id),
    ]);
    return {
        ...presentSession(session, found.name), cash, ...totals, openOrders,
        countedCash: session.countedCash, ...cashDifference("difference", session.difference), closedAt: session.closedAt,
        printJobs: [await buildSessionSlip(session.restaurantId, row, totals, cash)],
    };
};

// GET /sessions/:id/summary (X report)
export const getSessionSummary = async (req: Request, res: Response) => SuccessResponse(res, {
    message: "Session summary fetched successfully", data: await sessionReport(getCashier(res).id, req.params.id),
});

// POST /sessions/:id/close  { countedCash, note? }
export const closeSession = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const counted = toCents(req.body.countedCash, "countedCash");
    if (counted < 0) throw new BadRequest("countedCash can't be negative");

    const closed = await runPosTx(async (tx) => {
        const session = await lockOwnSession(tx, cashier.id, req.params.id);
        const openOrders = await openTables(tx, session.id);
        if (openOrders.length && !req.body.leaveOpenOrders) {
            throw new ConflictError(`${openOrders.length} tables of this session are still open`, { reason: "OPEN_ORDERS_EXIST", orders: openOrders });
        }
        const account = (await lockAccounts(tx, session.restaurantId, [session.financialAccountId]))
            .get(session.financialAccountId)!;
        const expected = toCents(account.balance ?? "0", "balance");
        const difference = counted - expected;

        // بعد القفل رصيد الحساب = الكاش المعدود فعلاً
        if (difference !== 0) {
            await postLedgerEntry(tx, {
                restaurantId: session.restaurantId, accountId: account.id, cashierId: session.cashierId,
                sessionId: session.id, cents: difference, type: "adjustment",
                referenceType: "session_close", referenceId: session.id,
                note: `Count difference at closing ${sessionNumber(session.number)}`, createdBy: cashier.id,
            });
        }
        const closed = {
            status: "closed" as const, expectedCash: fromCents(expected), countedCash: fromCents(counted),
            difference: fromCents(difference), note: req.body.note || null, closedAt: new Date(),
        };
        await tx.update(posSessions).set({ ...closed, openCashierId: null }).where(eq(posSessions.id, session.id));
        return { ...closed, branchId: session.branchId, cashPointId: session.cashierId };
    });
    // الـ POS بقى فاضي: كل أجهزة الفرع تعرف
    notifyPosBranch(closed.branchId, SOCKET_EVENTS.POS_SESSION_CLOSED, {
        sessionId: req.params.id, cashPointId: closed.cashPointId, cashierManId: cashier.id,
    });
    notifyDrawersChanged(closed.branchId);
    return SuccessResponse(res, {
        message: "Session closed",
        data: { ...(await sessionReport(cashier.id, req.params.id)), expectedCash: closed.expectedCash, note: closed.note },
    });
};
