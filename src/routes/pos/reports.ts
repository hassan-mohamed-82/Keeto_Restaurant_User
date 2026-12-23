import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly, cashierPermission } from "../../middlewares/cashierAuth";
import { dayReportQuerySchema } from "../../validation/pos/reports";
import { getDayReport } from "../../controllers/pos/reports";

const router = Router();

router.get("/reports/day", cashierOnly, cashierPermission("pos.reports.view"), validate(dayReportQuerySchema, "query"), catchAsync(getDayReport));

export default router;
