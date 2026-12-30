import { z } from "zod";

const money = z.union([z.string(), z.number()]);
const id = z.string().trim().min(1).max(36);

const choices = {
    quantity: z.number().int().min(1).max(999),
    // Products sold by weight, in the product's weightUnit
    weight: z.union([z.string(), z.number()]).nullable(),
    variations: z.array(z.object({ variationId: id, optionIds: z.array(id).max(50) })).max(50),
    addons: z.array(z.object({ addonId: id, quantity: z.number().int().min(1).max(99).default(1) })).max(50),
    noteItemIds: z.array(id).max(50),
    note: z.string().trim().max(500).nullable(),
};
export const newLine = z.object({
    foodId: id,
    quantity: choices.quantity.default(1),
    weight: choices.weight.optional(),
    variations: choices.variations.optional(),
    addons: choices.addons.optional(),
    noteItemIds: choices.noteItemIds.optional(),
    note: choices.note.optional(),
});
// A line that is already in the cart: fields left out stay the same
const oldLine = z.object({ id, foodId: id.optional() }).extend(z.object(choices).partial().shape);

// A dine-in order has no cart: POST /orders opens the table
const base = {
    orderType: z.enum(["takeaway", "delivery"], { errorMap: () => ({ message: "orderType must be takeaway or delivery. Open a table with POST /orders" }) }),
    groupModuleId: id.nullable(),
    customerId: id.nullable(),
    addressId: id.nullable(),
    couponCode: z.string().trim().max(50).nullable(),
};

export const createCartSchema = z.object({
    ...base,
    groupModuleId: base.groupModuleId.optional(),
    customerId: base.customerId.optional(),
    addressId: base.addressId.optional(),
    couponCode: base.couponCode.optional(),
    items: z.array(newLine).max(200).default([]),
});

export const updateCartSchema = z.object(base).partial().extend({
    version: z.number({ required_error: "version is required" }).int(),
    items: z.array(z.union([oldLine, newLine])).max(200).optional(),
    // Needed to remove or reduce an item that is already in the kitchen
    voidReason: z.string().trim().max(500).optional().nullable(),
});

export const holdCartSchema = z.object({ holdLabel: z.string().trim().max(100).optional().nullable() });

export const abandonCartSchema = z.object({ reason: z.string().trim().max(500).optional().nullable() }).default({});

export const payment = z.object({
    financialAccountId: id,
    amount: money,
    // Cash only: what the customer gave
    tendered: money.optional().nullable(),
    reference: z.string().trim().max(150).optional().nullable(),
});

export const checkoutSchema = z.object({
    expectedTotal: money,
    payments: z.array(payment).max(20).default([]),
});

export const orderStatusSchema = z.object({
    status: z.enum(["preparing", "ready", "out_for_delivery", "delivered", "completed"]),
});

export const cancelOrderSchema = z.object({
    reasonId: id.optional().nullable(),
    reason: z.string().trim().max(500).optional().nullable(),
}).refine((b) => b.reasonId || b.reason, { message: "reason or reasonId is required", path: ["reason"] });

export const refundOrderSchema = z.object({
    items: z.array(z.object({ orderItemId: id, quantity: z.number().int().min(1) })).min(1).max(200).optional(),
    financialAccountId: id,
    reason: z.string({ required_error: "reason is required" }).trim().min(1, "reason is required").max(500),
});

const page = z.string().regex(/^\d+$/).optional();
export const heldCartsQuerySchema = z.object({ search: z.string().max(100).optional(), page, limit: page });

export const menuQuerySchema = z.object({
    orderType: z.enum(["takeaway", "delivery", "dine_in"]).optional(),
    groupModuleId: z.string().max(36).optional(),
    lang: z.string().max(10).optional(),
});

export const ordersQuerySchema = z.object({
    status: z.string().max(200).optional(),
    orderType: z.enum(["takeaway", "delivery", "dine_in"]).optional(),
    source: z.enum(["pos", "online", "all"]).optional(),
    sessionId: z.string().max(36).optional(),
    groupModuleId: z.string().max(36).optional(),
    deliveryManId: z.string().max(36).optional(),
    tableId: z.string().max(36).optional(),
    paymentStatus: z.enum(["unpaid", "partial", "paid", "due", "partially_refunded", "refunded"]).optional(),
    search: z.string().max(100).optional(),
    from: z.string().max(30).optional(),
    to: z.string().max(30).optional(),
    page,
    limit: page,
});

export const printQuerySchema = z.object({
    type: z.enum(["receipt", "kitchen", "void"]).optional(),
    // Dine-in kitchen tickets
    round: z.string().regex(/^\d+$/).optional(),
});

/** The PDF receipt. Arabic unless lang=en. */
export const receiptQuerySchema = z.object({
    lang: z.enum(["ar", "en"]).optional(),
    // One part of a split bill
    checkId: z.string().max(36).optional(),
});

export const kitchenReceiptQuerySchema = z.object({
    lang: z.enum(["ar", "en"]).optional(),
    round: z.string().regex(/^[1-9]\d{0,3}$/).optional(),
    // all, or the voided items as id:quantity
    void: z.string().max(8000).regex(/^(all|[\w-]{1,36}:\d{1,4}(,[\w-]{1,36}:\d{1,4})*)$/).optional(),
    reason: z.string().max(500).optional(),
    copy: z.literal("1").optional(),
});

export type CheckoutPayment = z.infer<typeof payment>;
