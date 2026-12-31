import { Request, Response } from "express";
import { and, eq, gte, lt } from "drizzle-orm";
import { cashierShifts, posSessions } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { getCashier } from "../../middlewares/cashierAuth";
import { buildPosReport, businessDate, businessDays, getResetTime, groupSessions, sumSessions } from "../../helpers/posReport.helper";
import { dayPaper, reportJob, sendReport } from "../../helpers/posReportPaper.helper";

const loadDay = async (req: Request, res: Response) => {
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
    return {
        restaurantId, branchId, date, shiftId, start, end, sessions, totals, cash, byCashier,
        paper: { date, shiftName: shiftId ? sessions[0]?.shiftName : undefined, totals, openSessions: cash.openSessions, byCashier, total: cash },
    };
};

// GET /reports/day?date=&shiftId= — كل جلسات الفرع في اليوم، لكل الكاشيرين
export const getDayReport = async (req: Request, res: Response) => {
    const { restaurantId, branchId, date, shiftId, start, end, sessions, totals, cash, byCashier, paper } = await loadDay(req, res);
    const pdfUrl = `/api/pos/reports/day/receipt?${new URLSearchParams({ date, ...(shiftId ? { shiftId } : {}) })}`;
    return SuccessResponse(res, {
        message: "Day report fetched successfully",
        data: {
            date, from: start, to: end, ...cash, ...totals, byCashier, sessionList: sessions,
            printJobs: [await reportJob(restaurantId, branchId, "z_report", pdfUrl, (t) => dayPaper(paper, t))],
        },
    });
};

// GET /reports/day/receipt?date=&shiftId=&lang=ar|en — نفس التقرير PDF بتصميم الفاتورة
export const getDayReportReceipt = async (req: Request, res: Response) => {
    const day = await loadDay(req, res);
    await sendReport(res, day, req.query.lang, `Day_${day.date}`, (t) => dayPaper(day.paper, t));
};
