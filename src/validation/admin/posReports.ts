import { z } from "zod";
import { filterDateString } from "../../utils/filterDate";

const id = z.string().max(36).optional();
const page = z.string().regex(/^\d+$/).optional();

const filters = {
    // A day (2026-12-30) or a day with time (2026-12-30T14:00)
    from: filterDateString.optional(), to: filterDateString.optional(),
    branchId: id, cashPointId: id, cashierManId: id, shiftId: id,
    orderType: z.enum(["takeaway", "delivery", "dine_in"]).optional(),
    groupModuleId: id, financialAccountId: id,
};

const lang = z.enum(["ar", "en"]).optional();

export const posDailyReportSchema = z.object(filters);
export const posShiftsReportSchema = z.object({ ...filters, page, limit: page });
export const posProductsReportSchema = z.object({
    ...filters, categoryId: id, search: z.string().trim().max(100).optional(), sortBy: z.enum(["quantity", "sales"]).optional(), page, limit: page,
});

/** The same report as a receipt. */
export const posDailyReceiptSchema = posDailyReportSchema.extend({ lang });
export const posShiftsReceiptSchema = posShiftsReportSchema.extend({ lang });
export const posProductsReceiptSchema = posProductsReportSchema.extend({ lang });
