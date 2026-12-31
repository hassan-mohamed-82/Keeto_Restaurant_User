import { Request, Response } from "express";
import { and, eq, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { cashierMen, cashierShifts, posSessions, shifts } from "../../models/schema";
import { ConflictError, ForbiddenError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { cashDifference, fromCents, toCents } from "../../helpers/money.helper";
import { findShiftForNow, presentShiftTimes } from "../../helpers/shiftTime.helper";
import { findClosedShiftIds } from "../../helpers/shiftClosing.helper";
import { listOpenSessions, lockOpenShift, runOpeningTx, presentShift } from "../../helpers/posSession.helper";
import { openFirstSession } from "./sessions";
import { notifyDrawersChanged } from "../../services/socket/socketService";
import { getCashier } from "../../middlewares/cashierAuth";
import { buildPosReport } from "../../helpers/posReport.helper";
import { buildShiftReport, sendReport, shiftPaper } from "../../helpers/posReportPaper.helper";
import type { DbTx } from "../../helpers/financialLedger.helper";

// وردية الكاشير على الـ POS. إدارة الورديات نفسها في controllers/admin/shifts.ts
const shiftNotStarted = () => new ConflictError("Start a shift first", { reason: "SHIFT_NOT_STARTED" });

// POST /shifts/start  { shiftId?, cashPointId?, openingCash? }
// بدون shiftId السيرفر يحدد الوردية من وقت الفتح. ومعه: لازم وقتها يكون مفتوح (من maxStartTime قبل بدايتها حتى نهايتها)
// يبدأ الوردية ويفتح جلسة الدرج معاً: لو الجلسة لم تفتح، الوردية لا تبدأ
export const startShift = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const now = new Date();

    const data = await runOpeningTx(cashier.branchId, async (tx) => {
        // ضغطتان في نفس اللحظة: الثانية تنتظر هنا
        await tx.select({ id: cashierMen.id }).from(cashierMen).where(eq(cashierMen.id, cashier.id)).for("update");
        const open = await lockOpenShift(tx, cashier.id);
        if (open) {
            throw new ConflictError("You already have an open shift", {
                reason: "SHIFT_ALREADY_STARTED", shift: presentShift(open, now),
            });
        }

        const branchShifts = await tx.select().from(shifts)
            .where(and(eq(shifts.branchId, cashier.branchId), eq(shifts.status, "active")));
        const { shiftId } = req.body;
        const chosen = shiftId ? branchShifts.find((s) => s.id === shiftId) : undefined;
        // وردية قفلها الأدمن اليوم لا تبدأ تاني
        const closedIds = await findClosedShiftIds(tx, branchShifts, now);
        const found = findShiftForNow((shiftId ? (chosen ? [chosen] : []) : branchShifts).filter((s) => !closedIds.has(s.id)), now);
        if (!found) {
            const message = !shiftId ? "There is no shift at this time"
                : !chosen ? "This shift is not active in your branch"
                    : closedIds.has(chosen.id) ? `${chosen.name} was already closed by the restaurant`
                    : `${chosen.name} can be started from ${presentShiftTimes(chosen).canStartFrom} to ${chosen.to.slice(0, 5)}`;
            throw new ForbiddenError(message, {
                reason: "SHIFT_NOT_AVAILABLE",
                shifts: branchShifts.map((s) => ({ id: s.id, name: s.name, ...presentShiftTimes(s, now, closedIds.has(s.id)) })),
            });
        }
        const { shift, endAt } = found;

        const id = uuidv4();
        await tx.insert(cashierShifts).values({
            id, restaurantId: cashier.restaurantId, branchId: cashier.branchId,
            shiftId: shift.id, shiftName: shift.name,
            cashierManId: cashier.id, openCashierManId: cashier.id,
            startedAt: now, expectedEndAt: endAt,
        });
        const [row] = await tx.select().from(cashierShifts).where(eq(cashierShifts.id, id));
        const session = await openFirstSession(tx, cashier, row, req.body.cashPointId, req.body.openingCash);
        return { ...presentShift(row, now), session };
    });
    notifyDrawersChanged(cashier.branchId);
    return SuccessResponse(res, { message: "Shift started and session opened", data }, 201);
};

// POST /shifts/continue
// الكاشير يكمل على نفس الوردية بعد وقتها (overtime). لا يوجد تذكير بعدها
export const continueShift = async (_req: Request, res: Response) => {
    const cashier = getCashier(res);
    const now = new Date();

    const data = await db.transaction(async (tx) => {
        const open = await lockOpenShift(tx, cashier.id);
        if (!open) throw shiftNotStarted();
        if (!open.expectedEndAt || now < open.expectedEndAt) {
            throw new ConflictError("The shift time has not ended yet", {
                reason: "SHIFT_TIME_NOT_ENDED", expectedEndAt: open.expectedEndAt,
            });
        }
        const continuedAt = open.continuedAt ?? now;
        await tx.update(cashierShifts).set({ continuedAt }).where(eq(cashierShifts.id, open.id));
        return presentShift({ ...open, continuedAt }, now);
    });
    return SuccessResponse(res, { message: "You are still on the same shift", data });
};

/** Closes the cashier's own shift only. Other cashiers on the same shift are not affected. */
export const closeOpenShift = async (tx: DbTx, cashierManId: string) => {
    const open = await lockOpenShift(tx, cashierManId);
    if (!open) return null;

    const openSessions = await listOpenSessions(tx, cashierManId);
    if (openSessions.length) {
        throw new ConflictError("Close your open sessions first", { reason: "SESSION_STILL_OPEN", openSessions });
    }

    const endedAt = new Date();
    await tx.update(cashierShifts).set({ status: "closed", openCashierManId: null, endedAt })
        .where(eq(cashierShifts.id, open.id));

    const [totals] = await tx.select({
        n: sql<string>`COUNT(*)`,
        difference: sql<string>`COALESCE(SUM(${posSessions.difference}), 0)`,
    }).from(posSessions).where(eq(posSessions.cashierShiftId, open.id));

    return {
        ...presentShift({ ...open, status: "closed", endedAt }, endedAt),
        branchId: open.branchId,
        sessionsCount: Number(totals.n),
        ...cashDifference("cashDifference", fromCents(toCents(totals.difference, "difference"))),
    };
};

/** The closed shift with what was sold in it, and its slip. */
export const withShiftReport = async (cashier: { restaurantId: string }, shift: NonNullable<Awaited<ReturnType<typeof closeOpenShift>>>) => ({
    ...shift, ...(await buildShiftReport(cashier.restaurantId, shift.branchId, shift.cashierShiftId)),
});

// POST /shifts/close — يقفل الوردية ويفضل مسجل دخول ليبدأ وردية أخرى
export const closeShift = async (_req: Request, res: Response) => {
    const cashier = getCashier(res);
    const closed = await db.transaction((tx) => closeOpenShift(tx, cashier.id));
    if (!closed) throw shiftNotStarted();
    return SuccessResponse(res, { message: "Shift closed", data: await withShiftReport(cashier, closed) });
};

// GET /shifts/:id/receipt?lang=ar|en — id هو cashierShiftId. تقرير وردية الكاشير نفسه PDF
export const getShiftReceipt = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const [shift] = await db.select({ id: cashierShifts.id, restaurantId: cashierShifts.restaurantId, branchId: cashierShifts.branchId }).from(cashierShifts)
        .where(and(eq(cashierShifts.id, req.params.id), eq(cashierShifts.cashierManId, cashier.id))).limit(1);
    if (!shift) throw new NotFound("Shift not found");
    const report = await buildPosReport(eq(posSessions.cashierShiftId, shift.id));
    await sendReport(res, shift, req.query.lang, "Shift", (t) => shiftPaper(report, t));
};
