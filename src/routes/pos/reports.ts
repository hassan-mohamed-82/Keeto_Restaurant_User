import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly, cashierPermission } from "../../middlewares/cashierAuth";
import { dayReceiptQuerySchema, dayReportQuerySchema } from "../../validation/pos/reports";
import { getDayReport, getDayReportReceipt } from "../../controllers/pos/reports";

const router = Router();

router.get("/reports/day", cashierOnly, cashierPermission("pos.reports.view"), validate(dayReportQuerySchema, "query"), catchAsync(getDayReport));
router.get("/reports/day/receipt", cashierOnly, cashierPermission("pos.reports.view"), validate(dayReceiptQuerySchema, "query"), catchAsync(getDayReportReceipt));

export default router;
