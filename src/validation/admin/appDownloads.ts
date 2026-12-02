import { z } from "zod";

const dateString = z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD")
    .refine((v) => !isNaN(Date.parse(v)), "Invalid date");

const optionalDate = z.preprocess((v) => (v === "" ? undefined : v), dateString.optional());

const fromBeforeTo = (d: { from?: string; to?: string }) => !d.from || !d.to || d.from <= d.to;

export const restaurantAppDownloadsQuerySchema = z
    .object({
        from: optionalDate,
        to: optionalDate,
        groupBy: z.enum(["day", "month", "year"]).default("month"),
    })
    .refine(fromBeforeTo, { message: "from must be before or equal to to", path: ["from"] });
