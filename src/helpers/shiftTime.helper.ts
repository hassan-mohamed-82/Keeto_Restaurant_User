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
