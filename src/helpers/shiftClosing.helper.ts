import { and, between, eq, inArray } from "drizzle-orm";
import { db } from "../models/connection";
import { shiftClosings, type Shift } from "../models/schema";
import type { DbTx } from "./financialLedger.helper";
import { getShiftWindow } from "./shiftTime.helper";

/**
 * Two runs of the same shift end a day apart (23 hours when the clock changes). Anything closer is
 * the same run, also when the admin edited the shift times in the middle of it.
 */
export const SAME_RUN_MS = 20 * 60 * 60 * 1000;

export const sameRun = (column: Parameters<typeof between>[0], endAt: Date) =>
    between(column, new Date(endAt.getTime() - SAME_RUN_MS), new Date(endAt.getTime() + SAME_RUN_MS));

/** Shifts whose run that could start `now` was already closed by the admin. */
export const findClosedShiftIds = async (
    conn: DbTx | typeof db, list: Pick<Shift, "id" | "from" | "to" | "maxStartTime">[], now: Date
): Promise<Set<string>> => {
    const windows = list.flatMap((shift) => {
        const window = getShiftWindow(shift, now);
        return window ? [{ id: shift.id, endAt: window.endAt.getTime() }] : [];
    });
    if (!windows.length) return new Set();

    const ends = windows.map((w) => w.endAt);
    const closings = await conn.select({ shiftId: shiftClosings.shiftId, endAt: shiftClosings.endAt }).from(shiftClosings)
        .where(and(
            inArray(shiftClosings.shiftId, windows.map((w) => w.id)),
            between(shiftClosings.endAt, new Date(Math.min(...ends) - SAME_RUN_MS), new Date(Math.max(...ends) + SAME_RUN_MS)),
        ));
    return new Set(windows
        .filter((w) => closings.some((c) => c.shiftId === w.id && Math.abs(c.endAt.getTime() - w.endAt) <= SAME_RUN_MS))
        .map((w) => w.id));
};
