import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import {
    posDailyReceiptSchema, posDailyReportSchema, posProductsReceiptSchema, posProductsReportSchema, posShiftsReceiptSchema, posShiftsReportSchema,
} from "../../validation/admin/posReports";
import {
    getPosDailyReceipt, getPosDailyReport, getPosProductsReceipt, getPosProductsReport, getPosShiftsReceipt, getPosShiftsReport,
} from "../../controllers/admin/posReports";
import PosOrderRouter from "./posOrder";

/** الـ POS في لوحة الأدمن: الطلبات والتقارير */
const reports = Router();
reports.use(hasPermission("report", "read"));
reports.get("/daily", validate(posDailyReportSchema, "query"), catchAsync(getPosDailyReport));
reports.get("/shifts", validate(posShiftsReportSchema, "query"), catchAsync(getPosShiftsReport));
reports.get("/products", validate(posProductsReportSchema, "query"), catchAsync(getPosProductsReport));
// The same reports as a PDF for the receipt printer
reports.get("/daily/receipt", validate(posDailyReceiptSchema, "query"), catchAsync(getPosDailyReceipt));
reports.get("/shifts/receipt", validate(posShiftsReceiptSchema, "query"), catchAsync(getPosShiftsReceipt));
reports.get("/products/receipt", validate(posProductsReceiptSchema, "query"), catchAsync(getPosProductsReceipt));

const router = Router();
router.use("/orders", PosOrderRouter);
router.use("/reports", reports);

export default router;
