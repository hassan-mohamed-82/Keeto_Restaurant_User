import { and, asc, eq } from "drizzle-orm";
import { db } from "../models/connection";
import { branches, cashiers, cashierShifts, posSessions, type CashierShift, type PosSession } from "../models/schema";
import { ConflictError } from "../Errors";
import type { DbTx } from "./financialLedger.helper";

type Db = DbTx | typeof db;

/**
 * Transaction for opening shifts and sessions, which many cashiers do at the same minute.
 * - The branch row is locked first, so openings in one branch run one after another.
 * - Read committed: the default level also locks the gaps between rows, which deadlocks two
 *   cashiers inserting next to each other.
 * - A deadlock with other work (an admin transfer) rolls everything back, so it is safe to retry.
 */
export const runOpeningTx = <T>(branchId: string, work: (tx: DbTx) => Promise<T>): Promise<T> => runPosTx(async (tx) => {
    await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, branchId)).for("update");
    return work(tx);
});

/** Read committed, and tried again after a deadlock. `work` must only touch the database. */
export const runPosTx = async <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await db.transaction(work, { isolationLevel: "read committed" });
        } catch (err: any) {
            if ((err?.cause ?? err)?.code !== "ER_LOCK_DEADLOCK" || attempt === 3) throw err;
        }
    }
};

export const sessionNumber = (n: number) => `S-${String(n).padStart(4, "0")}`;

const minutesBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / 60000));

export const presentShift = (s: CashierShift, now: Date = new Date()) => {
    const ended = !!s.expectedEndAt && now >= s.expectedEndAt;
    return {
        cashierShiftId: s.id,
        shiftId: s.shiftId,
        name: s.shiftName,
        status: s.status,
        startedAt: s.startedAt,
        expectedEndAt: s.expectedEndAt,
        endedAt: s.endedAt,
        // true = show the "close or continue" dialog
        timeEnded: s.status === "open" && ended && !s.continuedAt,
        continued: !!s.continuedAt,
        overtimeMinutes: s.expectedEndAt ? minutesBetween(s.expectedEndAt, s.endedAt ?? now) : 0,
    };
};

export const presentSession = (s: PosSession, cashPointName: string) => ({
    id: s.id,
    number: sessionNumber(s.number),
    status: s.status,
    cashPointId: s.cashierId,
    cashPointName,
    cashierShiftId: s.cashierShiftId,
    openingCash: s.openingCash,
    openedAt: s.openedAt,
});

export const findOpenShift = async (conn: Db, cashierManId: string): Promise<CashierShift | undefined> => {
    const [row] = await conn.select().from(cashierShifts)
        .where(eq(cashierShifts.openCashierManId, cashierManId)).limit(1);
    return row;
};

/** Locks the open shift, so it can't close while a session is being opened. */
export const lockOpenShift = async (tx: DbTx, cashierManId: string): Promise<CashierShift | undefined> => {
    const [row] = await tx.select().from(cashierShifts)
        .where(eq(cashierShifts.openCashierManId, cashierManId)).limit(1).for("update");
    return row;
};

export const listOpenSessions = async (conn: Db, cashierManId: string) => {
    const rows = await conn.select({ session: posSessions, name: cashiers.name }).from(posSessions)
        .innerJoin(cashiers, eq(cashiers.id, posSessions.cashierId))
        .where(and(eq(posSessions.cashierManId, cashierManId), eq(posSessions.status, "open")))
        .orderBy(asc(posSessions.openedAt), asc(posSessions.number));
    return rows.map((r) => presentSession(r.session, r.name));
};

export const findOpenSessionOfPos = async (conn: Db, posId: string) => {
    const [row] = await conn.select({ id: posSessions.id, number: posSessions.number }).from(posSessions)
        .where(eq(posSessions.openCashierId, posId)).limit(1);
    return row;
};

/** Admin changes that would break the cash count of a cashier who is working on this POS now. */
export const assertPosNotInUse = async (tx: DbTx, posId: string) => {
    const session = await findOpenSessionOfPos(tx, posId);
    if (session) {
        throw new ConflictError("A cashier has an open session on this POS. Close the session first", {
            reason: "POS_SESSION_OPEN", sessionNumber: sessionNumber(session.number),
        });
    }
};
