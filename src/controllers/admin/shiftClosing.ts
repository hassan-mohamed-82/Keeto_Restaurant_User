import { Request, Response } from "express";
import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { cashierMen, cashiers, cashierShifts, posSessions, shiftClosings, shifts } from "../../models/schema";
import { ConflictError, ForbiddenError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { presentSession, runOpeningTx } from "../../helpers/posSession.helper";
import { sameRun } from "../../helpers/shiftClosing.helper";
import { buildPosReport, groupSessions, sumSessions } from "../../helpers/posReport.helper";
import { getRestaurantId, resolveBranch } from "./financialLedger";

// POST /shifts/:id/close
// قفل وردية الفرع كلها لليوم. مرفوض طالما أي كاشير لسه فاتح ورديته، وبعده لا يقدر كاشير يبدأها تاني اليوم
export const closeBranchShift = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const [shift] = await db.select().from(shifts)
        .where(and(eq(shifts.id, req.params.id), eq(shifts.restaurantId, restaurantId))).limit(1);
    if (!shift) throw new NotFound("Shift not found");
    const ownBranch = resolveBranch(req);
    if (ownBranch && ownBranch !== shift.branchId) throw new ForbiddenError("You can only access resources in your branch");

    // نفس قفل بدء الوردية: كاشير يبدأ في نفس اللحظة إما يظهر هنا أو يُرفض بعد القفل
    const { closing, cashierShiftIds } = await runOpeningTx(shift.branchId, async (tx) => {
        const working = await tx.select({
            cashierShiftId: cashierShifts.id, cashierManId: cashierShifts.cashierManId,
            name: cashierMen.name, userName: cashierMen.userName, startedAt: cashierShifts.startedAt,
        }).from(cashierShifts)
            .innerJoin(cashierMen, eq(cashierMen.id, cashierShifts.cashierManId))
            .where(and(eq(cashierShifts.shiftId, shift.id), eq(cashierShifts.status, "open")))
            .orderBy(asc(cashierShifts.startedAt));
        if (working.length) {
            const open = await tx.select({ session: posSessions, posName: cashiers.name }).from(posSessions)
                .innerJoin(cashiers, eq(cashiers.id, posSessions.cashierId))
                .where(and(inArray(posSessions.cashierShiftId, working.map((w) => w.cashierShiftId)), eq(posSessions.status, "open")))
                .orderBy(asc(posSessions.number));
            throw new ConflictError(`${working.length} cashier(s) are still working in this shift. They must close their shift first`, {
                reason: "CASHIERS_STILL_WORKING",
                cashiers: working.map(({ userName, ...w }) => ({
                    ...w, name: w.name || userName,
                    openSessions: open.filter((o) => o.session.cashierShiftId === w.cashierShiftId).map((o) => presentSession(o.session, o.posName)),
                })),
            });
        }

        // آخر يوم اشتغلت فيه الوردية هو الذي يُقفل، حتى لو القفل بعد وقتها
        const [last] = await tx.select({ endAt: cashierShifts.expectedEndAt }).from(cashierShifts)
            .where(and(eq(cashierShifts.shiftId, shift.id), isNotNull(cashierShifts.expectedEndAt)))
            .orderBy(desc(cashierShifts.expectedEndAt)).limit(1);
        if (!last?.endAt) throw new ConflictError("No cashier has worked in this shift yet", { reason: "SHIFT_NOT_STARTED" });

        const [closed] = await tx.select({ closedAt: shiftClosings.closedAt }).from(shiftClosings)
            .where(and(eq(shiftClosings.shiftId, shift.id), sameRun(shiftClosings.endAt, last.endAt))).limit(1);
        if (closed) {
            throw new ConflictError("This shift is already closed, and no cashier has started it since", {
                reason: "SHIFT_ALREADY_CLOSED", closedAt: closed.closedAt,
            });
        }

        const values = {
            id: uuidv4(), restaurantId, branchId: shift.branchId, shiftId: shift.id, shiftName: shift.name,
            endAt: last.endAt, closedBy: req.user?.id ?? null, closedAt: new Date(),
        };
        await tx.insert(shiftClosings).values(values);
        const worked = await tx.select({ id: cashierShifts.id }).from(cashierShifts)
            .where(and(eq(cashierShifts.shiftId, shift.id), sameRun(cashierShifts.expectedEndAt, last.endAt)));
        return { closing: values, cashierShiftIds: worked.map((w) => w.id) };
    });

    const { sessions, totals } = await buildPosReport(inArray(posSessions.cashierShiftId, cashierShiftIds));
    const { openSessions: _open, orders: _orders, sales: _sales, ...cash } = sumSessions(sessions);
    return SuccessResponse(res, {
        message: "Shift closed",
        data: {
            shiftId: shift.id, name: shift.name, branchId: shift.branchId,
            expectedEndAt: closing.endAt, closedAt: closing.closedAt, closedBy: closing.closedBy,
            ...cash, ...totals,
            byCashier: groupSessions(sessions, (s) => s.cashierManId, (s) => ({ cashierManId: s.cashierManId, name: s.cashierName })),
        },
    });
};
