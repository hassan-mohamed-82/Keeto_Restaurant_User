import { z } from "zod";
import { normalizeCustomerPhone } from "../../helpers/posDelivery.helper";

const id = z.string().trim().min(1).max(36);
const text = (max: number) => z.string().trim().max(max);
const phone = z.string({ required_error: "phone is required" }).trim().max(30).transform(normalizeCustomerPhone)
    .refine((p) => /^\+?\d{6,15}$/.test(p), "phone must be a valid phone number");
const latitude = z.coerce.number().min(-90).max(90);
const longitude = z.coerce.number().min(-180).max(180);

const fields = {
    type: z.enum(["home", "work", "other"]),
    title: text(255).min(1, "title is required"),
    street: text(255).min(1, "street is required"),
    number: text(20),
    floor: text(20).nullable(),
    apartment: text(50).nullable(),
    landmark: text(500).nullable(),
    // The place on the map, or the zone chosen by name when the cashier has no location
    lat: latitude,
    lng: longitude,
    zoneId: id,
};
const pair = (a: { lat?: number; lng?: number }) => (a.lat === undefined) === (a.lng === undefined);
const newAddress = z.object({
    ...fields, type: fields.type.default("home"), number: fields.number.default(""), floor: fields.floor.optional(),
    apartment: fields.apartment.optional(), landmark: fields.landmark.optional(),
    lat: latitude.optional(), lng: longitude.optional(), zoneId: id.optional(),
}).refine((a) => pair(a) && (a.lat !== undefined || a.zoneId), "Send lat and lng, or zoneId");
const oldAddress = z.object({ id }).extend(z.object(fields).partial().shape).refine(pair, "Send lat and lng together");

export const createCustomerSchema = z.object({
    name: text(255).min(1, "name is required"), phone, addresses: z.array(newAddress).max(20).default([]),
});
export const updateCustomerSchema = z.object({
    name: text(255).min(1).optional(), phone: phone.optional(), addresses: z.array(z.union([oldAddress, newAddress])).max(20).default([]),
});

const page = z.string().regex(/^\d+$/).optional();
export const customersQuerySchema = z.object({
    phone: z.string().max(30).optional(), search: z.string().max(100).optional(), page, limit: page,
});
export const quoteSchema = z.object({ addressId: id });
export const driversQuerySchema = z.object({ available: z.enum(["true", "false"]).optional() });
export const assignSchema = z.object({ deliveryManId: id });
const orderIds = z.array(id).min(1, "Choose at least one order").max(50).transform((ids) => [...new Set(ids)]);
export const assignOrdersSchema = z.object({ deliveryManId: id, orderIds });
export const driverCashQuerySchema = z.object({ deliveryManId: id.optional(), status: z.enum(["pending", "collected"]).optional() });
export const collectDriverCashSchema = z.object({ deliveryManId: id, orderIds, note: text(500).optional().nullable() });
export const collectCashSchema = z.object({
    amount: z.union([z.string(), z.number()]).optional().nullable(),
    note: text(500).optional().nullable(),
});
