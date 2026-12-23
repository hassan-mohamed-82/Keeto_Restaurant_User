import { Request, Response } from "express";
import { and, eq, gte, lt } from "drizzle-orm";
import { cashierShifts, posSessions } from "../../models/schema";
import { BadRequest } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { getRestaurantId, resolveBranch } from "./financialLedger";
import { buildPosReport, businessDate, businessDays, getResetTime, groupSessions, sumSessions } from "../../helpers/posReport.helper";

const MAX_DAYS = 366;

// GET /report/pos?startDate=&endDate=&branchId=&cashierId=&cashierManId=&shiftId=
export const getPosReport = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const branchId = resolveBranch(req);
    const { cashierId, cashierManId, shiftId, ...q } = req.query as Record<string, string | undefined>;
    const resetTime = await getResetTime(restaurantId);
    const endDate = q.endDate ?? q.startDate ?? businessDate(resetTime);
    const startDate = q.startDate ?? endDate;
    const { start, end } = businessDays(resetTime, startDate, endDate);
    if (end.getTime() - start.getTime() > (MAX_DAYS + 1) * 86_400_000) throw new BadRequest(`Choose ${MAX_DAYS} days or less`);

    const { sessions, totals } = await buildPosReport(and(
        eq(posSessions.restaurantId, restaurantId), gte(posSessions.openedAt, start), lt(posSessions.openedAt, end),
        branchId ? eq(posSessions.branchId, branchId) : undefined,
        cashierId ? eq(posSessions.cashierId, cashierId) : undefined,
        cashierManId ? eq(posSessions.cashierManId, cashierManId) : undefined,
        shiftId ? eq(cashierShifts.shiftId, shiftId) : undefined,
    ));
    const { orders: _orders, sales: _sales, ...cash } = sumSessions(sessions);
    return SuccessResponse(res, {
        message: "POS report fetched successfully",
        data: {
            startDate, endDate, from: start, to: end, ...cash, ...totals,
            byBranch: groupSessions(sessions, (s) => s.branchId, (s) => ({ branchId: s.branchId, name: s.branchName })),
            byCashPoint: groupSessions(sessions, (s) => s.cashPointId, (s) => ({ cashPointId: s.cashPointId, name: s.cashPointName, branchName: s.branchName })),
            byCashier: groupSessions(sessions, (s) => s.cashierManId, (s) => ({ cashierManId: s.cashierManId, name: s.cashierName, branchName: s.branchName })),
            byDay: groupSessions(sessions, (s) => businessDate(resetTime, s.openedAt), (s) => ({ date: businessDate(resetTime, s.openedAt) })),
        },
    });
};
