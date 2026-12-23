import { z } from "zod";
import { filterDateString } from "../../utils/filterDate";
import { GROUP_PERCENTAGE_TYPES } from "../../models/schema/admin/groupModules";

const status = z.enum(["active", "inactive"]);

// ==========================================
// Dine In / Takeaway / Delivery switches
// ==========================================
// Without branchId = all branches
export const serviceModulesQuerySchema = z.object({ branchId: z.string().min(1).optional() });
export const updateServiceModuleSchema = z.object({
    branchId: z.string().min(1).optional(),
    allBranches: z.literal(true).optional(),
    status,
}).refine((b) => !!b.branchId !== !!b.allBranches, "Send branchId, or allBranches: true");

// ==========================================
// Platforms (Talabat...)
// ==========================================
const fields = {
    groupName: z.string().trim().min(1, "groupName is required").max(255),
    percentageType: z.enum(GROUP_PERCENTAGE_TYPES),
    percentage: z.coerce.number().min(0).max(999.99)
        .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, "percentage can have at most 2 decimal places"),
    icon: z.string().nullable(),
    due: z.boolean(),
    status,
};

export const createGroupModuleSchema = z.object({
    groupName: fields.groupName,
    percentageType: fields.percentageType.default("increase"),
    percentage: fields.percentage.default(0),
    icon: fields.icon.optional(),
    due: fields.due.default(false),
    status: fields.status.default("active"),
});

export const updateGroupModuleSchema = z.object(fields).partial();

export const groupModulesQuerySchema = z.object({
    search: z.string().optional(),
    status: status.optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
});

export const groupModuleDueQuerySchema = z.object({
    from: filterDateString.optional(),
    to: filterDateString.optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
});

export const groupModulePaymentSchema = z.object({
    amount: z.union([z.string(), z.number()]),
    financialAccountId: z.string().min(1),
    reference: z.string().trim().max(150).optional().nullable(),
    note: z.string().trim().max(500).optional().nullable(),
});
