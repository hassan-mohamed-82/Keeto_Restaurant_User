import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { BadRequest } from "../Errors/BadRequest";
import { parseFilterDate, toCairoDay } from "../utils/filterDate";
import { fromCents, toCents } from "./money.helper";

dayjs.extend(utc);
dayjs.extend(timezone);

const TIMEZONE = "Africa/Cairo";
export const MAX_PERIOD_DAYS = 366;
export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export type GroupBy = "day" | "weekday";

export interface Period { start: Date; end: Date; startDate: string; endDate: string; days: number }

export interface CompareOrder {
    id: string;
    userId: string | null;
    totalAmount: string;
    refunded: string;
    createdAt: Date;
    offerId: string | null;
    isBundle: boolean;
}

export interface CompareItem {
    orderId: string;
    foodId: string;
    quantity: number;
    refundedQuantity: number;
    basePrice: string;
    variationsPrice: string | null;
    totalPrice: string;
}

export interface CompareOffer {
    id: string;
    name: string;
    nameAr: string | null;
    price: string;
    foods: { foodId: string; quantity: number }[];
}

// ─── Periods ────────────────────────────────────────────────────────────────

const addDays = (day: string, n: number) => dayjs.utc(day).add(n, "day").format("YYYY-MM-DD");
const daysBetween = (from: string, to: string) => dayjs.utc(to).diff(dayjs.utc(from), "day") + 1;

const toPeriod = (start: Date, end: Date): Period => {
    if (start > end) throw new BadRequest("startDate must be before endDate");
    const startDate = toCairoDay(start);
    const endDate = toCairoDay(end);
    const days = daysBetween(startDate, endDate);
    if (days > MAX_PERIOD_DAYS) throw new BadRequest(`A period can be ${MAX_PERIOD_DAYS} days at most`);
    return { start, end, startDate, endDate, days };
};

/** One date alone means that day; no dates means today. */
export const readPeriod = (from: string | undefined, to: string | undefined, fields: [string, string], now = new Date()): Period => {
    const day = toCairoDay(now);
    const first = from ?? to?.slice(0, 10) ?? day;
    const last = to ?? from?.slice(0, 10) ?? day;
    return toPeriod(parseFilterDate(first, "start", undefined, fields[0]), parseFilterDate(last, "end", undefined, fields[1]));
};

/** Same clock time, `days` Cairo days earlier (safe across summer time). */
const shiftBack = (date: Date, days: number): Date => {
    const local = dayjs(date).tz(TIMEZONE);
    const clock = local.format("HH:mm:ss");
    return dayjs.tz(`${addDays(local.format("YYYY-MM-DD"), -days)}T${clock}`, TIMEZONE).millisecond(local.millisecond()).toDate();
};

/** The period of the same length that ends right before `period`. */
export const previousPeriod = (period: Period): Period =>
    toPeriod(shiftBack(period.start, period.days), shiftBack(period.end, period.days));

// ─── Offers ─────────────────────────────────────────────────────────────────

export interface OfferSale { offerId: string; units: number; cents: number; items: CompareItem[] }

/**
 * Finds the offer lines of one order. order_items has no offer column: checkout writes one line
 * per food of the offer, priced at offer price / number of foods, with no variations price.
 * The offer saved on the order is matched by its foods; any other offer in the same order
 * only when every food and its price match.
 */
export const matchOrderOffers = (order: CompareOrder, items: CompareItem[], offers: CompareOffer[]): OfferSale[] => {
    if (!order.isBundle && !order.offerId) return [];

    const left = new Set(items);
    const sales: OfferSale[] = [];
    const ordered = [...offers].sort((a, b) => Number(b.id === order.offerId) - Number(a.id === order.offerId));

    for (const offer of ordered) {
        if (!offer.foods.length) continue;
        const saved = offer.id === order.offerId;
        const lineCents = Math.round(toCents(offer.price) / offer.foods.length);
        const lines: CompareItem[] = [];
        let units = 0;

        for (const part of offer.foods) {
            const candidates = [...left].filter((i) =>
                i.foodId === part.foodId && !lines.includes(i) && toCents(i.variationsPrice ?? "0") === 0
                && i.quantity % Math.max(1, part.quantity) === 0);
            const line = candidates.find((i) => toCents(i.basePrice) === lineCents) ?? (saved ? candidates[0] : undefined);
            if (!line) continue;
            lines.push(line);
            units = Math.max(units, (line.quantity - line.refundedQuantity) / Math.max(1, part.quantity));
        }

        if (!lines.length || (!saved && lines.length !== offer.foods.length)) continue;
        lines.forEach((l) => left.delete(l));
        sales.push({ offerId: offer.id, units, cents: lines.reduce((t, l) => t + netLineCents(l), 0), items: lines });
    }
    return sales;
};

const netLineCents = (item: CompareItem) =>
    item.quantity ? Math.round((toCents(item.totalPrice) * (item.quantity - item.refundedQuantity)) / item.quantity) : 0;

// ─── Metrics ────────────────────────────────────────────────────────────────

const ratio = (part: number, whole: number) => (whole ? Math.round((part / whole) * 10000) / 100 : 0);
const average = (cents: number, count: number) => fromCents(count ? Math.round(cents / count) : 0);

class Bucket {
    orders = 0;
    guestOrders = 0;
    gross = 0;
    registeredGross = 0;
    offerOrders = 0;
    offerUnits = 0;
    offerCents = 0;
    users = new Set<string>();

    add(order: CompareOrder, sales: OfferSale[]) {
        const net = toCents(order.totalAmount) - toCents(order.refunded);
        this.orders++;
        this.gross += net;
        if (order.userId) {
            this.users.add(order.userId);
            this.registeredGross += net;
        } else {
            this.guestOrders++;
        }
        if (order.isBundle || order.offerId) this.offerOrders++;
        for (const sale of sales) {
            this.offerUnits += sale.units;
            this.offerCents += sale.cents;
        }
    }

    summary(days: number) {
        return {
            users: this.users.size,
            orders: this.orders,
            guestOrders: this.guestOrders,
            grossRevenue: fromCents(this.gross),
            averageOrderGross: average(this.gross, this.orders),
            averageUserGross: average(this.registeredGross, this.users.size),
            averageDailyGross: average(this.gross, days),
            offerOrders: this.offerOrders,
            offerUnits: this.offerUnits,
            offerRevenue: fromCents(this.offerCents),
            offerRevenueShare: ratio(this.offerCents, this.gross),
        };
    }
}

export type CompareSummary = ReturnType<Bucket["summary"]>;

export interface PeriodResult {
    summary: CompareSummary;
    breakdown: ({ key: string } & CompareSummary)[];
    items: Map<string, { quantity: number; cents: number }>;
    offers: Map<string, { units: number; cents: number }>;
    unattributedOfferOrders: number;
}

/** With `foodIds`, only orders containing one of them are counted, and only those foods are listed. */
export const buildPeriod = (
    period: Period, orders: CompareOrder[], items: CompareItem[], offers: CompareOffer[], groupBy: GroupBy, foodIds: string[] = [],
): PeriodResult => {
    const wanted = new Set(foodIds);
    const byOrder = new Map<string, CompareItem[]>();
    for (const item of items) {
        if (!byOrder.has(item.orderId)) byOrder.set(item.orderId, []);
        byOrder.get(item.orderId)!.push(item);
    }

    // Every day of the period is listed, also days without orders
    const dayKeys = Array.from({ length: period.days }, (_, i) => addDays(period.startDate, i));
    const weekday = (day: string) => WEEKDAYS[dayjs.utc(day).day()];
    const keyOf = (day: string) => (groupBy === "day" ? day : weekday(day));
    const buckets = new Map<string, Bucket>();
    const daysPerKey = new Map<string, number>();
    for (const day of dayKeys) {
        const key = keyOf(day);
        if (!buckets.has(key)) buckets.set(key, new Bucket());
        daysPerKey.set(key, (daysPerKey.get(key) ?? 0) + 1);
    }

    const total = new Bucket();
    const itemSales = new Map<string, { quantity: number; cents: number }>();
    const offerSales = new Map<string, { units: number; cents: number }>();
    let unattributedOfferOrders = 0;

    for (const order of orders) {
        const lines = byOrder.get(order.id) ?? [];
        if (wanted.size && !lines.some((l) => wanted.has(l.foodId))) continue;

        const sales = matchOrderOffers(order, lines, offers);
        if ((order.isBundle || order.offerId) && !sales.length) unattributedOfferOrders++;
        total.add(order, sales);
        buckets.get(keyOf(toCairoDay(order.createdAt)))?.add(order, sales);

        for (const line of lines) {
            if (wanted.size && !wanted.has(line.foodId)) continue;
            const entry = itemSales.get(line.foodId) ?? { quantity: 0, cents: 0 };
            entry.quantity += line.quantity - line.refundedQuantity;
            entry.cents += netLineCents(line);
            itemSales.set(line.foodId, entry);
        }
        for (const sale of sales) {
            const entry = offerSales.get(sale.offerId) ?? { units: 0, cents: 0 };
            entry.units += sale.units;
            entry.cents += sale.cents;
            offerSales.set(sale.offerId, entry);
        }
    }

    return {
        summary: total.summary(period.days),
        breakdown: [...buckets].map(([key, bucket]) => ({ key, ...bucket.summary(daysPerKey.get(key)!) })),
        items: itemSales,
        offers: offerSales,
        unattributedOfferOrders,
    };
};

// ─── Comparison ─────────────────────────────────────────────────────────────

/** percent is null when there is nothing to compare with. */
export const change = (current: number, previous: number) => ({
    difference: Math.round((current - previous) * 100) / 100,
    percent: previous ? Math.round(((current - previous) / Math.abs(previous)) * 10000) / 100 : null,
});

export const compareSummaries = (current: CompareSummary, previous: CompareSummary) =>
    Object.fromEntries((Object.keys(current) as (keyof CompareSummary)[])
        .map((key) => [key, change(Number(current[key]), Number(previous[key]))])) as Record<keyof CompareSummary, ReturnType<typeof change>>;
