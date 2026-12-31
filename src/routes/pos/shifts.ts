import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly } from "../../middlewares/cashierAuth";
import { startShiftSchema } from "../../validation/pos/sessions";
import { reportReceiptQuerySchema } from "../../validation/pos/reports";
import { closeShift, continueShift, getShiftReceipt, startShift } from "../../controllers/pos/shifts";

/** The cashier's own shift. Creating and editing shifts is in routes/admin/shifts.ts */
const router = Router();

router.post("/start", cashierOnly, validate(startShiftSchema), catchAsync(startShift));
router.post("/continue", cashierOnly, catchAsync(continueShift));
router.post("/close", cashierOnly, catchAsync(closeShift));
router.get("/:id/receipt", cashierOnly, validate(reportReceiptQuerySchema, "query"), catchAsync(getShiftReceipt));

export default router;
