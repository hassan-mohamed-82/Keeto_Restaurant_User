import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

const TIMEZONE = "Africa/Cairo";

/** maxStartTime: minutes in the API, a duration in the TIME column. */
export const minutesToTime = (value: number) =>
    `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}:00`;

export const timeToMinutes = (time: string) => {
    const [h, m] = time.split(":").map(Number);
    return h * 60 + m;
};

/**
 * The run of a shift that a cashier can start `now`, as real dates: from maxStartTime before its
 * start until its end. A shift can end the next day, and starting early can fall on the day
 * before, so yesterday's and tomorrow's runs are checked too. null = it can't be started now.
 */
export const getShiftWindow = (
    shift: { from: string; to: string; maxStartTime?: string | null }, now: Date = new Date()
): { startAt: Date; endAt: Date } | null => {
    const start = timeToMinutes(shift.from);
    const early = shift.maxStartTime ? timeToMinutes(shift.maxStartTime) : 0;
    const today = dayjs(now).tz(TIMEZONE).format("YYYY-MM-DD");

    for (const offset of [-1, 0, 1]) {
        const day = dayjs.utc(today).add(offset, "day");
        const at = (time: string, nextDay: boolean) =>
            dayjs.tz(`${day.add(nextDay ? 1 : 0, "day").format("YYYY-MM-DD")} ${time.slice(0, 5)}`, TIMEZONE).toDate();

        const startAt = at(shift.from, false);
        const endAt = at(shift.to, timeToMinutes(shift.to) <= start);
        if (now.getTime() >= startAt.getTime() - early * 60000 && now < endAt) return { startAt, endAt };
    }
    return null;
};

/** "16:00" with 30 minutes early -> "15:30". Can fall on the day before (00:15 -> 23:45). */
const earliestStart = (shift: { from: string; maxStartTime?: string | null }) => {
    const early = shift.maxStartTime ? timeToMinutes(shift.maxStartTime) : 0;
    return minutesToTime((timeToMinutes(shift.from) - early + 1440) % 1440).slice(0, 5);
};

/** Times of a shift for the POS, and whether a cashier can start it `now`. isClosed: the admin closed today's run. */
export const presentShiftTimes = (
    shift: { from: string; to: string; maxStartTime?: string | null }, now: Date = new Date(), isClosed = false
) => ({
    startTime: shift.from.slice(0, 5), endTime: shift.to.slice(0, 5),
    maxStartTime: shift.maxStartTime ? timeToMinutes(shift.maxStartTime) : 0,
    canStartFrom: earliestStart(shift),
    canStart: !isClosed && getShiftWindow(shift, now) !== null,
    isClosed,
});

/**
 * The shift that starts if a cashier begins `now` without choosing one.
 * When two fit (one still running, the next open early by maxStartTime), the one that starts
 * later wins: whoever comes at 15:45 is there for the 16:00 shift.
 */
export const findShiftForNow = <T extends { id: string; from: string; to: string; maxStartTime?: string | null }>(
    list: T[], now: Date = new Date()
): { shift: T; startAt: Date; endAt: Date } | null => {
    const fits = list.flatMap((shift) => {
        const window = getShiftWindow(shift, now);
        return window ? [{ shift, ...window }] : [];
    });
    fits.sort((a, b) => b.startAt.getTime() - a.startAt.getTime()
        || a.endAt.getTime() - b.endAt.getTime() || a.shift.id.localeCompare(b.shift.id));
    return fits[0] ?? null;
};
