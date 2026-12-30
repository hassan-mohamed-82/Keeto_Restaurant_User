import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { posDailyReportSchema, posProductsReportSchema, posShiftsReportSchema } from "../../validation/admin/posReports";
import { getPosDailyReport, getPosProductsReport, getPosShiftsReport } from "../../controllers/admin/posReports";
import PosOrderRouter from "./posOrder";

/** الـ POS في لوحة الأدمن: الطلبات والتقارير */
const reports = Router();
reports.use(hasPermission("report", "read"));
reports.get("/daily", validate(posDailyReportSchema, "query"), catchAsync(getPosDailyReport));
reports.get("/shifts", validate(posShiftsReportSchema, "query"), catchAsync(getPosShiftsReport));
reports.get("/products", validate(posProductsReportSchema, "query"), catchAsync(getPosProductsReport));

const router = Router();
router.use("/orders", PosOrderRouter);
router.use("/reports", reports);

export default router;
