import { z } from "zod";
import { FINANCIAL_TRANSACTION_TYPES } from "../../models/schema/admin/financialTransactions";

const money = z.union([z.string(), z.number()]);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { message: "Use YYYY-MM-DD" });

export const cashStatusSchema = z.object({ enabled: z.boolean() });

export const cashAccountSchema = z.object({ openingBalance: money.optional() }).default({});

export const adjustBalanceSchema = z.object({
    countedBalance: money,
    reason: z.string().trim().min(1, { message: "reason is required" }).max(500),
});

export const transferSchema = z.object({
    fromAccountId: z.string().min(1),
    toAccountId: z.string().min(1),
    amount: money,
    note: z.string().max(500).optional(),
}).refine((d) => d.fromAccountId !== d.toAccountId, {
    message: "Choose two different accounts",
    path: ["toAccountId"],
});

export const transactionsQuerySchema = z.object({
    startDate: day.optional(),
    endDate: day.optional(),
    branchId: z.string().optional(),
    cashierId: z.string().optional(),
    financialAccountId: z.string().optional(),
    type: z.enum(FINANCIAL_TRANSACTION_TYPES).optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
});

export const cashReportQuerySchema = z.object({
    startDate: day.optional(),
    endDate: day.optional(),
    branchId: z.string().optional(),
    cashierId: z.string().optional(),
});
