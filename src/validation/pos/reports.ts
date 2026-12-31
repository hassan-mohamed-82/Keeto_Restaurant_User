import { z } from "zod";

/** A real calendar day. 2026-02-31 is refused. */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((d) => {
    const t = new Date(`${d}T00:00:00Z`);
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}, "This date doesn't exist");
const id = z.string().max(36);

export const reportReceiptQuerySchema = z.object({ lang: z.enum(["ar", "en"]).optional() });
export const dayReportQuerySchema = z.object({ date: day.optional(), shiftId: id.optional() });
export const dayReceiptQuerySchema = dayReportQuerySchema.extend(reportReceiptQuerySchema.shape);
export const posReportQuerySchema = z.object({
    startDate: day.optional(), endDate: day.optional(), branchId: id.optional(), cashierId: id.optional(), cashierManId: id.optional(), shiftId: id.optional(),
});
