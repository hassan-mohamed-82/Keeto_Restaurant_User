import { and, asc, count, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../models/connection";
import {
    addresses, deliveryMen, freeDeliveryOffers, orders, posOrderDetails, restaurant_users, restaurantZoneDeliveryFees, users, zones,
} from "../models/schema";
import { BadRequest, ConflictError, NotFound } from "../Errors";
import type { DbTx } from "./financialLedger.helper";
import { parseJsonArray } from "./localization.helper";
import { priceToCents } from "./posCatalog.helper";
import type { OrderRow } from "./posOrder.helper";
import { unprocessable } from "./posPricing.helper";
import { haversineKm, isPointInPolygon, parseAndNormalizeCoordinates } from "./zone.helper";
import { posDetailsJoin, posOrderColumns, updatePosOrder } from "./posOrderDetails.helper";

type Db = DbTx | typeof db;
export type AddressRow = typeof addresses.$inferSelect;
export type CustomerRow = typeof users.$inferSelect;

// ─── Phone ───────────────────────────────────────────────────────────────

/** One way to save a phone: 0100…, whatever the cashier typed (+20, 0020, spaces, dashes). */
export const normalizeCustomerPhone = (value: string) => {
    const phone = value.replace(/[\s\-().]/g, "");
    return /^(?:\+|00)?20(1\d{9})$/.test(phone) ? phone.replace(/^(?:\+|00)?20/, "0") : phone;
};
/** Online accounts were saved in any of these forms. */
export const phoneForms = (phone: string) =>
    phone.startsWith("0") && !phone.startsWith("00") ? [phone, `+20${phone.slice(1)}`, `20${phone.slice(1)}`, `0020${phone.slice(1)}`] : [phone];

// ─── Customers ───────────────────────────────────────────────────────────

/** A cashier sees only people who are customers of this restaurant. */
export const isCustomerOf = (restaurantId: string) => and(
    eq(users.isDeleted, false),
    or(
        sql`EXISTS (SELECT 1 FROM ${restaurant_users} WHERE ${restaurant_users.userId} = ${users.id} AND ${restaurant_users.restaurantId} = ${restaurantId})`,
        sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.userId} = ${users.id} AND ${orders.restaurantId} = ${restaurantId})`,
    ),
);

export const findCustomer = async (conn: Db, restaurantId: string, id: string): Promise<CustomerRow> => {
    const [customer] = await conn.select().from(users).where(and(eq(users.id, id), isCustomerOf(restaurantId))).limit(1);
    if (!customer) throw new NotFound("Customer not found");
    return customer;
};

export const assertNotBlocked = async (conn: Db, restaurantId: string, customer: CustomerRow) => {
    const [link] = await conn.select({ id: restaurant_users.id }).from(restaurant_users).where(and(
        eq(restaurant_users.userId, customer.id), eq(restaurant_users.restaurantId, restaurantId), eq(restaurant_users.status, "blocked"),
    )).limit(1);
    if (link || customer.status === "blocked") throw new ConflictError("This customer is blocked", { reason: "CUSTOMER_BLOCKED" });
};

/** Of an online account, only the addresses this restaurant added or already delivered to. */
export const visibleAddresses = async (conn: Db, restaurantId: string, userIds: string[]): Promise<AddressRow[]> => {
    if (!userIds.length) return [];
    return conn.select().from(addresses).where(and(
        inArray(addresses.userId, userIds),
        or(
            eq(addresses.posRestaurantId, restaurantId),
            sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.addressId} = ${addresses.id} AND ${orders.restaurantId} = ${restaurantId})`,
        ),
    )).orderBy(asc(addresses.createdAt), asc(addresses.id));
};

/** "0" = no location: the cashier chose the zone by name. */
const coordinate = (value: string | null) => Number(value) || null;

export const presentAddress = (a: AddressRow) => ({
    id: a.id, title: a.title, street: a.street, number: a.number, floor: a.floor, apartment: a.apartment, landmark: a.landmark,
    lat: coordinate(a.lat), lng: coordinate(a.lng), zoneId: a.zoneId,
});

// ─── Zones and fee ───────────────────────────────────────────────────────

const outOfZone = () => unprocessable("This address is outside the delivery zones of the branch", "OUT_OF_ZONE");

const loadZones = async (restaurantId: string, branchId: string) => {
    const rows = await db.select({ fee: restaurantZoneDeliveryFees, zone: zones }).from(restaurantZoneDeliveryFees)
        .innerJoin(zones, eq(zones.id, restaurantZoneDeliveryFees.zoneId))
        .where(and(
            eq(restaurantZoneDeliveryFees.restaurantId, restaurantId), eq(restaurantZoneDeliveryFees.status, "active"),
            or(eq(restaurantZoneDeliveryFees.branchId, branchId), isNull(restaurantZoneDeliveryFees.branchId)),
        ));
    return rows.map(({ fee, zone }) => ({ ...fee, zone, cents: priceToCents(fee.deliveryFee) }));
};
type BranchZone = Awaited<ReturnType<typeof loadZones>>[number];

/** GeoJSON or a list of points. */
const points = (raw: unknown) => {
    let value: any = raw;
    while (typeof value === "string") {
        try { value = JSON.parse(value); } catch { return []; }
    }
    if (value?.type === "FeatureCollection") value = value.features?.[0];
    if (value?.type === "Feature") value = value.geometry;
    if (value?.type === "Polygon") value = value.coordinates;
    if (value && !Array.isArray(value) && value.lat !== undefined) value = [value];
    return parseAndNormalizeCoordinates(value);
};

const covers = (z: BranchZone, lat: number, lng: number) => {
    const area = points(z.customCoordinates ?? z.zone.coordinates);
    if (z.coverageType !== "RADIUS") return isPointInPolygon(lat, lng, area);
    const radius = Number(z.customRadiusKm ?? z.zone.coverageAreaRadiusKm ?? 0);
    return radius > 0 && area.length > 0 && haversineKm(lat, lng, area[0].lat, area[0].lng) <= radius;
};

/** Same rule as online: the branch's own zones first, and the highest fee when several cover the address. */
const pickZone = (list: BranchZone[], branchId: string, matches: (z: BranchZone) => boolean) => {
    const found = list.filter(matches);
    const own = found.filter((z) => z.branchId === branchId);
    return (own.length ? own : found).sort((a, b) => b.cents - a.cents)[0];
};

export const resolveZone = async (
    restaurantId: string, branchId: string, address: Pick<AddressRow, "lat" | "lng" | "zoneId">
): Promise<BranchZone> => {
    const list = await loadZones(restaurantId, branchId);
    const lat = coordinate(address.lat), lng = coordinate(address.lng);
    const zone = lat !== null && lng !== null
        ? pickZone(list, branchId, (z) => covers(z, lat, lng))
        : address.zoneId ? pickZone(list, branchId, (z) => z.zoneId === address.zoneId) : undefined;
    if (!zone) throw outOfZone();
    return zone;
};

export const listZones = async (restaurantId: string, branchId: string) => {
    const list = await loadZones(restaurantId, branchId);
    return [...new Set(list.map((z) => z.zoneId))].map((id) => pickZone(list, branchId, (z) => z.zoneId === id));
};

/** The restaurant's running free delivery offer. A new or unknown customer has no orders yet. */
export const hasFreeDelivery = async (restaurantId: string, branchId: string, subtotalCents: number, userId: string | null) => {
    const [offer] = await db.select().from(freeDeliveryOffers)
        .where(and(eq(freeDeliveryOffers.restaurantId, restaurantId), eq(freeDeliveryOffers.status, "active"))).limit(1);
    const now = new Date();
    if (!offer || (offer.startDate && offer.startDate > now) || (offer.endDate && offer.endDate < now)) return false;
    if (subtotalCents < priceToCents(offer.minOrderAmount)) return false;
    const only = parseJsonArray(offer.branchIds);
    if (only.length && !only.includes(branchId)) return false;
    if (!offer.maxOrdersPerUser || !userId) return true;
    const [{ n }] = await db.select({ n: count() }).from(orders).where(and(
        eq(orders.userId, userId), eq(orders.restaurantId, restaurantId), sql`${orders.status} NOT IN ('cancelled', 'failed')`,
    ));
    return n < offer.maxOrdersPerUser;
};

// ─── Drivers ─────────────────────────────────────────────────────────────

/** The restaurant's own drivers who may work for this branch. */
export const branchDrivers = (restaurantId: string, branchId: string) => and(
    eq(deliveryMen.restaurantId, restaurantId), isNull(deliveryMen.shippingCompanyId),
    or(isNull(deliveryMen.branchId), eq(deliveryMen.branchId, branchId)),
    eq(deliveryMen.isActive, true), ne(deliveryMen.isDeleted, true),
);

export const addToDriver = (tx: DbTx, id: string, change: 1 | -1) => tx.update(deliveryMen)
    .set({ activeOrdersCount: sql`GREATEST(0, ${deliveryMen.activeOrdersCount} + ${change})` }).where(eq(deliveryMen.id, id));

/** The driver is still counted as busy with this order. */
export const holdsDriver = (o: OrderRow) => !!o.deliveryManId && (o.shippingStatus === "assigned" || o.shippingStatus === "picked_up");

const BEFORE_PICKUP = ["accepted", "preparing", "ready"];

/**
 * One delivery step, for the cashier and for the driver app. The order must be locked.
 * A paid order is finished when it is delivered; cash on delivery waits for the driver's cash.
 */
export const moveDelivery = async (tx: DbTx, order: OrderRow, step: "out_for_delivery" | "delivered", from: string[]) => {
    if (!from.includes(order.posStatus!)) {
        throw new ConflictError(`An order that is ${order.posStatus} can't become ${step}`, { reason: "INVALID_TRANSITION", status: order.posStatus });
    }
    if (!order.deliveryManId) throw new ConflictError("Choose a driver first", { reason: "DRIVER_REQUIRED" });
    const now = new Date();
    const changes: Partial<OrderRow> = step === "out_for_delivery"
        ? { posStatus: step, status: step, shippingStatus: "picked_up", pickedUpAt: now, statusChangedAt: now }
        : {
            posStatus: order.posPaymentStatus === "paid" ? "completed" : "delivered", status: "delivered",
            shippingStatus: "delivered", pickedUpAt: order.pickedUpAt ?? now, deliveredAt: now, statusChangedAt: now,
        };
    if (step === "delivered" && holdsDriver(order)) await addToDriver(tx, order.deliveryManId, -1);
    await updatePosOrder(tx, order.id, changes);
    return changes;
};

/** Driver app. Returns the order with its changes, for the notification. */
export const moveByDriver = async (tx: DbTx, orderId: string, deliveryManId: string, step: "out_for_delivery" | "delivered" | "reject") => {
    const [order] = await tx.select(posOrderColumns).from(orders).leftJoin(posOrderDetails, posDetailsJoin)
        .where(eq(orders.id, orderId)).limit(1).for("update");
    // قد يكون الكاشير نقله لسائق آخر في نفس اللحظة
    if (!order || order.deliveryManId !== deliveryManId) throw new NotFound("Order not found or not assigned to you");
    if (step === "reject") {
        if (!BEFORE_PICKUP.includes(order.posStatus!)) throw new BadRequest("You can't reject an order you already picked up");
        const changes: Partial<OrderRow> = { deliveryManId: null, shippingStatus: "pending_dispatch", shippingAssignedAt: null };
        if (holdsDriver(order)) await addToDriver(tx, deliveryManId, -1);
        await updatePosOrder(tx, order.id, changes);
        return { ...order, ...changes };
    }
    const from = step === "delivered" ? [...BEFORE_PICKUP, "out_for_delivery"] : BEFORE_PICKUP;
    return { ...order, ...(await moveDelivery(tx, order, step, from)) };
};
