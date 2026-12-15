import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { cashAccountSchema, cashStatusSchema } from "../../validation/admin/financialLedger";
import { createCashier, getCashiers, getCashierById, updateCashier, deleteCashier,getActiveCashiers, updateCashierCashStatus, createCashierCashAccount } from "../../controllers/admin/cashier";

const router = Router();
router.get("/active", catchAsync(getActiveCashiers));
router.post("/", catchAsync(createCashier));
router.get("/", catchAsync(getCashiers));
router.get("/:id", catchAsync(getCashierById));
router.put("/:id/cash-status", hasPermission("financialAccount", "update"), validate(cashStatusSchema), catchAsync(updateCashierCashStatus));
router.post("/:id/cash-account", hasPermission("financialAccount", "update"), validate(cashAccountSchema), catchAsync(createCashierCashAccount));
router.put("/:id", catchAsync(updateCashier));
router.delete("/:id", catchAsync(deleteCashier));

export default router;
