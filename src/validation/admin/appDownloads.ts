import { z } from "zod";
import { filterDateString, parseFilterDate, toCairoDay } from "../../utils/filterDate";

// Downloads are stored per day, so a time is accepted but only its (Cairo) day is used
const dateString = filterDateString.transform((v) => toCairoDay(parseFilterDate(v, "start")));

const optionalDate = z.preprocess((v) => (v === "" ? undefined : v), dateString.optional());

const fromBeforeTo = (d: { from?: string; to?: string }) => !d.from || !d.to || d.from <= d.to;

export const restaurantAppDownloadsQuerySchema = z
    .object({
        from: optionalDate,
        to: optionalDate,
        groupBy: z.enum(["day", "month", "year"]).default("month"),
    })
    .refine(fromBeforeTo, { message: "from must be before or equal to to", path: ["from"] });
