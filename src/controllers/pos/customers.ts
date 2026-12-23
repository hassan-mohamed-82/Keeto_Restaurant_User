import { Request, Response } from "express";
import { and, asc, count, eq, inArray, like, max, ne, or, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { addresses, orders, restaurant_users, restaurantSettings, userRestaurantPoints, users } from "../../models/schema";
import { BadRequest, ConflictError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { getCashier, type CashierMan } from "../../middlewares/cashierAuth";
import type { DbTx } from "../../helpers/financialLedger.helper";
import { extractLang, getLocalizedName } from "../../helpers/localization.helper";
import { fromCents } from "../../helpers/money.helper";
import {
    findCustomer, isCustomerOf, listZones, normalizeCustomerPhone, phoneForms, presentAddress, resolveZone, visibleAddresses,
    type AddressRow, type CustomerRow,
} from "../../helpers/posDelivery.helper";
import { runOpeningTx } from "../../helpers/posSession.helper";

const presentCustomer = async (cashier: CashierMan, id: string) => {
    const customer = await findCustomer(db, cashier.restaurantId, id);
    const list = await visibleAddresses(db, cashier.restaurantId, [id]);
    return {
        id: customer.id, name: customer.name, phone: customer.phone, hasAccount: hasAccount(cashier, customer), addresses: list.map(presentAddress),
    };
};
/** Not added by this POS: the name, phone and saved addresses belong to the customer. */
const hasAccount = (cashier: CashierMan, c: CustomerRow) => c.posRestaurantId !== cashier.restaurantId;

const assertPhoneFree = async (tx: DbTx, cashier: CashierMan, phone: string, exceptId?: string) => {
    const [found] = await tx.select({ id: users.id, name: users.name }).from(users).where(and(
        inArray(users.phone, phoneForms(phone)), isCustomerOf(cashier.restaurantId), exceptId ? ne(users.id, exceptId) : undefined,
    )).limit(1);
    if (found) throw new ConflictError("A customer with this phone already exists", { reason: "PHONE_EXISTS", customerId: found.id, name: found.name });
};

/** Checks the zone of the address in this branch and saves it with the address. */
const addressValues = async (cashier: CashierMan, a: any, old?: AddressRow) => {
    // منطقة جديدة بالاسم بدون موقع: الموقع القديم لم يعد صحيحاً
    const moved = a.lat !== undefined || a.zoneId !== undefined;
    const values = {
        type: a.type ?? old?.type ?? "home" as const, title: a.title ?? old!.title, street: a.street ?? old!.street,
        number: a.number ?? old!.number, floor: a.floor === undefined ? old?.floor ?? null : a.floor || null,
        apartment: a.apartment === undefined ? old?.apartment ?? null : a.apartment || null,
        landmark: a.landmark === undefined ? old?.landmark ?? null : a.landmark || null,
        lat: a.lat !== undefined ? String(a.lat) : moved ? "0" : old!.lat, lng: a.lng !== undefined ? String(a.lng) : moved ? "0" : old!.lng,
        zoneId: a.zoneId ?? old?.zoneId ?? null,
    };
    if (moved) values.zoneId = (await resolveZone(cashier.restaurantId, cashier.branchId, values)).zoneId;
    return values;
};

// GET /customers?phone&search&page&limit
export const getCustomers = async (req: Request, res: Response) => {
    const { restaurantId } = getCashier(res);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const search = String(req.query.search ?? "").trim();
    const phone = normalizeCustomerPhone(String(req.query.phone ?? ""));
    if (phone && !/^\+?\d{4,}$/.test(phone)) throw new BadRequest("phone needs at least 4 digits");

    const where = and(
        isCustomerOf(restaurantId),
        phone ? or(...phoneForms(phone).map((p) => like(users.phone, `${p}%`))) : undefined,
        search ? like(users.name, `%${search}%`) : undefined,
    );
    const [[{ n }], rows] = await Promise.all([
        db.select({ n: count() }).from(users).where(where),
        db.select({ id: users.id, name: users.name, phone: users.phone }).from(users).where(where)
            .orderBy(asc(users.name), asc(users.id)).limit(limit).offset((page - 1) * limit),
    ]);
    const ids = rows.map((r) => r.id);
    const [stats, points] = ids.length ? await Promise.all([
        db.select({ id: orders.userId, n: count(), last: max(orders.createdAt) }).from(orders)
            .where(and(inArray(orders.userId, ids), eq(orders.restaurantId, restaurantId), sql`${orders.status} NOT IN ('cancelled', 'failed')`))
            .groupBy(orders.userId),
        db.select({ id: userRestaurantPoints.userId, points: userRestaurantPoints.points }).from(userRestaurantPoints)
            .where(and(inArray(userRestaurantPoints.userId, ids), eq(userRestaurantPoints.restaurantId, restaurantId))),
    ]) : [[], []];
    return SuccessResponse(res, {
        message: "Customers fetched successfully",
        data: rows.map((r) => {
            const stat = stats.find((s) => s.id === r.id);
            return { ...r, ordersCount: stat?.n ?? 0, lastOrderAt: stat?.last ?? null, points: points.find((p) => p.id === r.id)?.points ?? 0 };
        }),
        pagination: { page, limit, totalItems: n, totalPages: Math.ceil(n / limit) },
    });
};

// GET /customers/:id
export const getCustomer = async (req: Request, res: Response) =>
    SuccessResponse(res, { message: "Customer fetched successfully", data: await presentCustomer(getCashier(res), req.params.id) });

// GET /customers/:id/addresses
export const getCustomerAddresses = async (req: Request, res: Response) => {
    const customer = await presentCustomer(getCashier(res), req.params.id);
    return SuccessResponse(res, { message: "Addresses fetched successfully", data: customer.addresses });
};

// POST /customers  { name, phone, addresses? }
export const createCustomer = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { restaurantId } = cashier;
    const list = await Promise.all(req.body.addresses.map((a: any) => addressValues(cashier, a)));
    const id = uuidv4();
    // صف الفرع مقفول: نفس الرقم من كاشيرين في نفس اللحظة لا يتكرر
    await runOpeningTx(cashier.branchId, async (tx) => {
        await assertPhoneFree(tx, cashier, req.body.phone);
        // isGuest: لا كلمة مرور له، ورقمه لا يمنع أحداً من الطلب أونلاين
        await tx.insert(users).values({
            id, name: req.body.name, phone: req.body.phone, isGuest: true, authProvider: "guest", posRestaurantId: restaurantId,
        });
        await tx.insert(restaurant_users).values({ id: uuidv4(), restaurantId, userId: id });
        for (const a of list) await tx.insert(addresses).values({ id: uuidv4(), userId: id, posRestaurantId: restaurantId, ...a });
    });
    return SuccessResponse(res, { message: "Customer created", data: await presentCustomer(cashier, id) }, 201);
};

// PUT /customers/:id  { name?, phone?, addresses? }
export const updateCustomer = async (req: Request, res: Response) => {
    const cashier = getCashier(res);
    const { restaurantId } = cashier;
    const customer = await findCustomer(db, restaurantId, req.params.id);
    const { name, phone } = req.body;
    const own = !hasAccount(cashier, customer);
    if (!own && ((name !== undefined && name !== customer.name) || (phone !== undefined && phone !== normalizeCustomerPhone(customer.phone ?? "")))) {
        throw new ConflictError("This customer has an online account, so only the customer can change the name and phone", { reason: "CUSTOMER_HAS_ACCOUNT" });
    }
    const saved = new Map((await visibleAddresses(db, restaurantId, [customer.id])).map((a) => [a.id, a]));
    const list: { old?: AddressRow; values: Awaited<ReturnType<typeof addressValues>> }[] = [];
    for (const a of req.body.addresses) {
        const old = a.id ? saved.get(a.id) : undefined;
        if (a.id && !old) throw new NotFound(`Address ${a.id} not found`);
        if (old && old.posRestaurantId !== restaurantId) {
            throw new ConflictError("The customer saved this address online. Add a new one instead", { reason: "CUSTOMER_HAS_ACCOUNT", addressId: old.id });
        }
        list.push({ old, values: await addressValues(cashier, a, old) });
    }
    await runOpeningTx(cashier.branchId, async (tx) => {
        if (own && phone !== undefined) await assertPhoneFree(tx, cashier, phone, customer.id);
        if (own && (name !== undefined || phone !== undefined)) await tx.update(users).set({ name, phone }).where(eq(users.id, customer.id));
        for (const { old, values } of list) {
            if (old) await tx.update(addresses).set({ ...values, updatedAt: new Date() }).where(eq(addresses.id, old.id));
            else await tx.insert(addresses).values({ id: uuidv4(), userId: customer.id, posRestaurantId: restaurantId, ...values });
        }
    });
    return SuccessResponse(res, { message: "Customer updated", data: await presentCustomer(cashier, customer.id) });
};

// GET /delivery/zones — لاختيار المنطقة بالاسم لو مفيش موقع
export const getDeliveryZones = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const lang = extractLang(req);
    const list = await listZones(restaurantId, branchId);
    return SuccessResponse(res, {
        message: "Delivery zones fetched successfully",
        data: list.map((z) => ({ zoneId: z.zoneId, name: getLocalizedName(z.zone as any, lang), deliveryFee: fromCents(z.cents) }))
            .sort((a, b) => a.name.localeCompare(b.name)),
    });
};

// POST /delivery/quote  { addressId }
export const quoteDelivery = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const [address] = await db.select().from(addresses).where(eq(addresses.id, req.body.addressId)).limit(1);
    const visible = address ? await visibleAddresses(db, restaurantId, [address.userId]) : [];
    if (!visible.some((a) => a.id === req.body.addressId)) throw new NotFound("Address not found");
    const zone = await resolveZone(restaurantId, branchId, address);
    const [settings] = await db.select({ minutes: restaurantSettings.maxDeliveryTime }).from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, restaurantId)).limit(1);
    return SuccessResponse(res, {
        message: "Delivery quote",
        data: { deliverable: true, zoneId: zone.zoneId, deliveryFee: fromCents(zone.cents), estimatedMinutes: settings?.minutes ?? 25 },
    });
};
