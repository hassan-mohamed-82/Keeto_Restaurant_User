import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly } from "../../middlewares/cashierAuth";
import { startShiftSchema } from "../../validation/pos/sessions";
import { closeShift, continueShift, startShift } from "../../controllers/pos/shifts";

/** The cashier's own shift. Creating and editing shifts is in routes/admin/shifts.ts */
const router = Router();

router.post("/start", cashierOnly, validate(startShiftSchema), catchAsync(startShift));
router.post("/continue", cashierOnly, catchAsync(continueShift));
router.post("/close", cashierOnly, catchAsync(closeShift));

export default router;
