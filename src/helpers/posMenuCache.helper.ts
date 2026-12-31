import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { and, eq, gt, or } from "drizzle-orm";
import redis from "../config/redis";
import { db } from "../models/connection";
import { discounts } from "../models/schema";
import type { PosFood } from "./posCatalog.helper";
import { notifyPosRestaurant } from "../services/socket/socketService";
import { SOCKET_EVENTS } from "../services/socket/socketEvents";

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * The POS menu in Redis.
 *
 * Every key holds a "generation" number: one per restaurant, and one for all restaurants (the
 * SuperAdmin project raises that one, so keep the key name the same in both projects). An edit
 * raises the number, so the next request misses and builds a new menu. The generation is read
 * BEFORE the database, so a menu that was being built during an edit is saved under the old number.
 *
 * Only the menu screen uses it. The cart always prices from the database.
 */
const GENERATION_ALL = "pos_menu_gen:all";
const generationKey = (restaurantId: string) => `pos_menu_gen:${restaurantId}`;

/** Longest time an old menu can stay after a change that nothing announces, like a direct database edit. */
const MAX_SECONDS = 600;
const REDIS_TIMEOUT_MS = 500;

/** null when Redis is down or slow: the menu is then built from the database. */
const tryRedis = async <T>(work: () => Promise<T>): Promise<T | null> => {
    // ioredis بدون اتصال يخلي الأمر منتظر للأبد
    if (redis.status !== "ready") return null;
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            work(),
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), REDIS_TIMEOUT_MS); }),
        ]);
    } catch (err) {
        console.error("POS menu cache error:", err);
        return null;
    } finally {
        clearTimeout(timer);
    }
};

/** Call after anything in the menu of a restaurant changed. null = all restaurants. */
export const refreshPosMenu = (restaurantId: string | null) =>
    tryRedis(() => redis.incr(restaurantId ? generationKey(restaurantId) : GENERATION_ALL));

/** Many edits in a row (an import, a price list) send one notice, not one each. */
const NOTICE_DELAY_MS = 2000;
const pendingNotices = new Set<string>();

const announce = (event: string, restaurantId: string | null) => {
    const key = `${event}:${restaurantId ?? "all"}`;
    if (pendingNotices.has(key)) return;
    pendingNotices.add(key);
    setTimeout(() => {
        pendingNotices.delete(key);
        notifyPosRestaurant(restaurantId, event, { changedAt: new Date() });
    }, NOTICE_DELAY_MS);
};

/** Tells the open POS screens to load the menu again. Call after refreshPosMenu. */
export const announcePosMenu = (restaurantId: string | null) => announce(SOCKET_EVENTS.POS_MENU_UPDATED, restaurantId);

/** Tells the open POS screens to load GET /pos/bootstrap again. It is never cached, so there is nothing to refresh first. */
export const announcePosBootstrap = (restaurantId: string | null) => announce(SOCKET_EVENTS.POS_BOOTSTRAP_UPDATED, restaurantId);

/** Tells the open POS screens to load GET /pos/tables again. */
export const announcePosLayout = (restaurantId: string) => announce(SOCKET_EVENTS.POS_LAYOUT_UPDATED, restaurantId);

/** Seconds until an offer or a discount starts or ends, at most MAX_SECONDS. */
export const secondsToNextPriceChange = async (foods: Iterable<PosFood>, now: Date = new Date()): Promise<number> => {
    const cairo = dayjs(now).tz("Africa/Cairo");
    const minuteNow = cairo.hour() * 60 + cairo.minute();
    let seconds = MAX_SECONDS;
    const atMinute = (minute: number) => {
        seconds = Math.min(seconds, (((minute - minuteNow - 1 + 2880) % 1440) + 1) * 60 - cairo.second());
    };
    const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    for (const { row } of foods) {
        if (row.offer_price === null) continue;
        atMinute(0); // the offer days change at midnight
        if (row.offer_start && row.offer_end) {
            atMinute(minuteOf(row.offer_start));
            atMinute(minuteOf(row.offer_end) + 1); // the last minute is part of the offer
        }
    }
    const dates = await db.select({ start: discounts.startDate, end: discounts.endDate }).from(discounts)
        .where(and(eq(discounts.isActive, true), or(gt(discounts.startDate, now), gt(discounts.endDate, now))));
    for (const { start, end } of dates) {
        for (const date of [start, end]) {
            const left = date ? Math.ceil((new Date(date).getTime() - now.getTime()) / 1000) : 0;
            if (left > 0) seconds = Math.min(seconds, left);
        }
    }
    return Math.max(1, seconds);
};

/** The saved menu, or a new one from `build`. */
export const cachedPosMenu = async <T extends object>(
    restaurantId: string, parts: (string | null)[], build: () => Promise<{ menu: T; seconds: number }>,
): Promise<T> => {
    const generations = await tryRedis(() => redis.mget(GENERATION_ALL, generationKey(restaurantId)));
    if (!generations) return (await build()).menu;

    const key = ["pos_menu", restaurantId, ...generations.map((g) => g ?? "0"), ...parts.map((p) => p ?? "-")].join(":");
    const saved = await tryRedis(() => redis.get(key));
    if (saved) return JSON.parse(saved) as T;

    const { menu, seconds } = await build();
    await tryRedis(() => redis.set(key, JSON.stringify(menu), "EX", seconds));
    return menu;
};
