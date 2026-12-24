import cron from "node-cron";
import { and, eq, gt, isNotNull, lte, ne, or } from "drizzle-orm";
import { db } from "../models/connection";
import { discounts, food } from "../models/schema";
import { isOfferActiveNow } from "../controllers/pos/offer";
import { cairoClock } from "../helpers/posCatalog.helper";
import { announcePosMenu, refreshPosMenu } from "../helpers/posMenuCache.helper";

const MINUTE = 60_000;

/** Offers and discounts start and end by the clock, with no edit to announce it. Compares this minute with the one before. */
export const announceTimedPrices = async (date: Date = new Date()) => {
    const now = new Date(Math.floor(date.getTime() / MINUTE) * MINUTE);
    const before = new Date(now.getTime() - MINUTE);
    const within = (column: typeof discounts.startDate | typeof discounts.endDate) => and(gt(column, before), lte(column, now));

    const [offers, [discount]] = await Promise.all([
        db.select({ restaurantId: food.restaurantid, days: food.offer_days, start: food.offer_start, end: food.offer_end })
            .from(food).where(and(isNotNull(food.offer_price), eq(food.isDeleted, false))),
        db.select({ id: discounts.id }).from(discounts).where(and(
            eq(discounts.isActive, true), ne(discounts.channel, "online"),
            or(within(discounts.startDate), within(discounts.endDate)),
        )).limit(1),
    ]);
    const [clock, clockBefore] = [cairoClock(now), cairoClock(before)];
    const changed = new Set<string | null>(offers.filter((o) => o.restaurantId
        && isOfferActiveNow(o.days, o.start, o.end, clock) !== isOfferActiveNow(o.days, o.start, o.end, clockBefore)
    ).map((o) => o.restaurantId));
    if (discount) changed.clear();
    if (discount) changed.add(null); // a discount can cover many restaurants

    for (const restaurantId of changed) {
        await refreshPosMenu(restaurantId);
        announcePosMenu(restaurantId);
    }
};

export const initPosMenuCron = () => {
    cron.schedule("* * * * *", () => {
        announceTimedPrices().catch((error) => console.error("[PosMenuCron] Failed:", error));
    });
};
