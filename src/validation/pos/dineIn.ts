import { z } from "zod";
import { newLine, payment } from "./carts";

const id = z.string().trim().min(1).max(36);
const reason = z.string({ required_error: "reason is required" }).trim().min(1, "reason is required").max(500);
const items = z.array(newLine).max(200);

export const openTableSchema = z.object({
    // Takeaway and delivery orders come from a cart
    orderType: z.literal("dine_in", { errorMap: () => ({ message: "Only dine_in orders are opened here. Use a cart for the others" }) }).default("dine_in"),
    tableId: id,
    guests: z.number().int().min(1).max(999).default(1),
    captainId: id.optional().nullable(),
    customerId: id.optional().nullable(),
    note: z.string().trim().max(500).optional().nullable(),
    items: items.default([]),
});
export const addItemsSchema = z.object({ items: items.min(1, "items is required") });
export const updateItemSchema = z.object({
    // 0 removes the item
    quantity: z.number().int().min(0).max(999).optional(),
    note: z.string().trim().max(500).optional().nullable(),
}).refine((b) => b.quantity !== undefined || b.note !== undefined, "Send quantity or note");
export const voidItemSchema = z.object({ quantity: z.number().int().min(1).max(999).optional(), reason });
export const moveTableSchema = z.object({ toTableId: id });
export const releaseTableSchema = z.object({ tableId: id });
export const mergeSchema = z.object({ sourceOrderIds: z.array(id).min(1).max(20) });
export const printCheckSchema = z.object({ checkId: id.optional().nullable() }).default({});
export const splitSchema = z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("equal"), parts: z.number().int().min(2).max(50) }),
    z.object({
        mode: z.literal("items"),
        checks: z.array(z.object({
            items: z.array(z.object({ orderItemId: id, quantity: z.number().int().min(1) })).min(1).max(200),
        })).min(1).max(50),
    }),
    // Back to one bill
    z.object({ mode: z.literal("none") }),
]);
export const payOrderSchema = z.object({ checkId: id.optional().nullable(), payments: z.array(payment).max(20).default([]) });
export const tablesQuerySchema = z.object({ hallId: z.string().max(36).optional() });
