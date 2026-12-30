import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import {
    createCashierManSchema,
    updateCashierManSchema,
    cashierManQuerySchema,
} from "../../validation/pos/cashierMan";
import {
    createCashierMan,
    getAllCashierMen,
    getBranchesAndPermissionsForCashier,
    getCashierPermissions,
    getCashierManById,
    updateCashierMan,
    deleteCashierMan,
    toggleCashierManStatus,
} from "../../controllers/admin/cashierMan";

const router = Router();

router.post("/", validate(createCashierManSchema), catchAsync(createCashierMan));
router.get("/", validate(cashierManQuerySchema, "query"), catchAsync(getAllCashierMen));
router.post("/list", validate(cashierManQuerySchema, "body"), catchAsync(getAllCashierMen));

// Branches & report permissions endpoint for Cashier
router.get("/branches", catchAsync(getBranchesAndPermissionsForCashier));
router.post("/branches", catchAsync(getBranchesAndPermissionsForCashier));

// The POS permissions a cashier can have (roles)
router.get("/permissions", catchAsync(getCashierPermissions));

router.get("/:id", catchAsync(getCashierManById));
router.put("/:id", validate(updateCashierManSchema), catchAsync(updateCashierMan));
router.patch("/:id/toggle-status", catchAsync(toggleCashierManStatus));
router.delete("/:id", catchAsync(deleteCashierMan));

export default router;
