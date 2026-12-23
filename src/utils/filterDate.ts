import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { z } from "zod";
import { BadRequest } from "../Errors/BadRequest";

dayjs.extend(utc);
dayjs.extend(timezone);

const TIMEZONE = "Africa/Cairo";

type Edge = "start" | "end";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATETIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?$/;
const OFFSET_DATETIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const isRealDay = (value: string): boolean => {
    const day = value.slice(0, 10);
    const date = new Date(`${day}T00:00:00Z`);
    return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
};

/** Start / end of the Cairo day that contains `date`. */
export const cairoDayEdge = (date: Date, edge: Edge): Date => {
    const day = dayjs(date).tz(TIMEZONE);
    return (edge === "start" ? day.startOf("day") : day.endOf("day")).toDate();
};

/** The Cairo day of `date` as YYYY-MM-DD. */
export const toCairoDay = (date: Date): string => dayjs(date).tz(TIMEZONE).format("YYYY-MM-DD");

/**
 * The one parser for date filters (startDate / endDate / from / to):
 *   "2026-12-23"                 → start / end of that day in Cairo (or that day at `time` = "HH:mm[:ss]")
 *   "2026-12-23T10:00[:ss]"      → that moment in Cairo (no offset sent)
 *   "2026-12-23T08:00:00Z" / "+02:00" → that exact moment
 * Throws BadRequest for anything else, instead of silently ignoring the filter.
 */
export const parseFilterDate = (raw: string, edge: Edge, time?: string, field = edge === "start" ? "startDate" : "endDate"): Date => {
    const value = String(raw).trim().replace(" ", "T");
    if (isRealDay(value)) {
        if (DAY.test(value)) {
            if (time && /^\d{1,2}:\d{2}(:\d{2})?$/.test(String(time).trim())) {
                const [h, m, s = edge === "start" ? "00" : "59"] = String(time).trim().split(":");
                const d = dayjs.tz(`${value}T${h.padStart(2, "0")}:${m}:${s}`, TIMEZONE);
                return (edge === "end" ? d.millisecond(999) : d).toDate();
            }
            const day = dayjs.tz(value, TIMEZONE);
            return (edge === "start" ? day.startOf("day") : day.endOf("day")).toDate();
        }
        if (LOCAL_DATETIME.test(value)) {
            const d = dayjs.tz(value, TIMEZONE);
            // "10:00" without seconds → the whole minute is included at the end
            return (edge === "end" && value.length === 16 ? d.second(59).millisecond(999) : d).toDate();
        }
        if (OFFSET_DATETIME.test(value)) {
            const d = dayjs(value);
            if (d.isValid()) return d.toDate();
        }
    }
    throw new BadRequest(`${field} format is invalid. Use YYYY-MM-DD or YYYY-MM-DDTHH:mm`);
};

/** Zod string for a date filter: a date only, or a date with time. */
export const filterDateString = z.string().trim().refine((value) => {
    try {
        parseFilterDate(value, "start");
        return true;
    } catch {
        return false;
    }
}, { message: "Use YYYY-MM-DD or YYYY-MM-DDTHH:mm" });
