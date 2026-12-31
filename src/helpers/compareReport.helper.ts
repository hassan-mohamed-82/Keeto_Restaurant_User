import { parseFilterDate } from "../utils/filterDate";
import { fromCents, toCents } from "./money.helper";

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export interface Day { date: string; weekday: (typeof WEEKDAYS)[number]; start: Date; end: Date }

/** One whole Cairo day, "YYYY-MM-DD". */
export const readDay = (date: string): Day => ({
    date,
    start: parseFilterDate(date, "start"),
    end: parseFilterDate(date, "end"),
    weekday: WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()],
});

export interface CompareOrder {
    id: string;
    userId: string | null;
    totalAmount: string;
    refunded: string;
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

    summary() {
        return {
            users: this.users.size,
            orders: this.orders,
            guestOrders: this.guestOrders,
            grossRevenue: fromCents(this.gross),
            averageOrderGross: average(this.gross, this.orders),
            averageUserGross: average(this.registeredGross, this.users.size),
            offerOrders: this.offerOrders,
            offerUnits: this.offerUnits,
            offerRevenue: fromCents(this.offerCents),
            offerRevenueShare: ratio(this.offerCents, this.gross),
        };
    }
}

export type CompareSummary = ReturnType<Bucket["summary"]>;

export interface DayResult {
    summary: CompareSummary;
    items: Map<string, { quantity: number; cents: number }>;
    offers: Map<string, { units: number; cents: number }>;
    unattributedOfferOrders: number;
}

/** With `foodIds`, only orders containing one of them are counted, and only those foods are listed. */
export const buildDay = (orders: CompareOrder[], items: CompareItem[], offers: CompareOffer[], foodIds: string[] = []): DayResult => {
    const wanted = new Set(foodIds);
    const byOrder = new Map<string, CompareItem[]>();
    for (const item of items) {
        if (!byOrder.has(item.orderId)) byOrder.set(item.orderId, []);
        byOrder.get(item.orderId)!.push(item);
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

    return { summary: total.summary(), items: itemSales, offers: offerSales, unattributedOfferOrders };
};

// ─── Comparison ─────────────────────────────────────────────────────────────

/** How `end` differs from `start`. percent is null when start is 0. */
export const change = (end: number, start: number) => ({
    difference: Math.round((end - start) * 100) / 100,
    percent: start ? Math.round(((end - start) / Math.abs(start)) * 10000) / 100 : null,
});

export const compareSummaries = (end: CompareSummary, start: CompareSummary) =>
    Object.fromEntries((Object.keys(end) as (keyof CompareSummary)[])
        .map((key) => [key, change(Number(end[key]), Number(start[key]))])) as Record<keyof CompareSummary, ReturnType<typeof change>>;
