import { Request, Response } from "express";
import { and, eq, gte, lt } from "drizzle-orm";
import { cashierShifts, posSessions } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { getCashier } from "../../middlewares/cashierAuth";
import { buildDaySlip, buildPosReport, businessDate, businessDays, getResetTime, groupSessions, sumSessions } from "../../helpers/posReport.helper";

// GET /reports/day?date=&shiftId= — كل جلسات الفرع في اليوم، لكل الكاشيرين
export const getDayReport = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const { shiftId } = req.query as Record<string, string | undefined>;
    const resetTime = await getResetTime(restaurantId);
    const date = (req.query.date as string | undefined) ?? businessDate(resetTime);
    const { start, end } = businessDays(resetTime, date, date);

    const { sessions, totals } = await buildPosReport(and(
        eq(posSessions.branchId, branchId), gte(posSessions.openedAt, start), lt(posSessions.openedAt, end),
        shiftId ? eq(cashierShifts.shiftId, shiftId) : undefined,
    ));
    const { orders: _orders, sales: _sales, ...cash } = sumSessions(sessions);
    const byCashier = groupSessions(sessions, (s) => s.cashierShiftId, (s) => ({
        cashierManId: s.cashierManId, name: s.cashierName, cashierShiftId: s.cashierShiftId, shiftName: s.shiftName,
    }));
    return SuccessResponse(res, {
        message: "Day report fetched successfully",
        data: {
            date, from: start, to: end, ...cash, ...totals, byCashier, sessionList: sessions,
            printJobs: [await buildDaySlip(restaurantId, branchId, date, totals, cash.openSessions, byCashier, cash.cashDifference)],
        },
    });
};
