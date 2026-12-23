import { Router } from "express";
import { getCashierProfile, login_cashier, logoutCashier } from "../../controllers/pos/auth";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly } from "../../middlewares/cashierAuth";
import { cashierLoginSchema } from "../../validation/pos/auth";

const router = Router();

router.post("/login", validate(cashierLoginSchema), catchAsync(login_cashier));
router.get("/profile", cashierOnly, catchAsync(getCashierProfile));
router.post("/logout", cashierOnly, catchAsync(logoutCashier));

export default router;
