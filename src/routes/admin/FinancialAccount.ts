import { Router } from "express";
import { createFinancialAccount, updateFinancialAccount, 
    getAllFinancialAccounts, getFinancialAccount, deleteFinancialAccount,
    selectbranch, updateFinancialAccountStatus } from "../../controllers/admin/FinancialAccount";
import { adjustFinancialAccount, getFinancialTransactions, transferBetweenAccounts } from "../../controllers/admin/financialLedger";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { adjustBalanceSchema, transactionsQuerySchema, transferSchema } from "../../validation/admin/financialLedger";
import { catchAsync } from "../../utils/catchAsync";
const router = Router();
router.get("/select", catchAsync(selectbranch));
router.get("/transactions", hasPermission("financialAccount", "read"), validate(transactionsQuerySchema, "query"), catchAsync(getFinancialTransactions));
router.post("/transfer", hasPermission("financialAccount", "update"), validate(transferSchema), catchAsync(transferBetweenAccounts));
router.post("/:id/adjust", hasPermission("financialAccount", "update"), validate(adjustBalanceSchema), catchAsync(adjustFinancialAccount));
router.post("/", catchAsync(createFinancialAccount));
router.get("/", catchAsync(getAllFinancialAccounts));
router.get("/:id", catchAsync(getFinancialAccount));
router.put("/status/:id", catchAsync(updateFinancialAccountStatus));
router.put("/:id", catchAsync(updateFinancialAccount));
router.delete("/:id", catchAsync(deleteFinancialAccount));
export default router;
