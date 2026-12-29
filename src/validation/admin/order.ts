import { z } from "zod";

// ==========================================
// Transfer Order Branch Validation Schema
// ==========================================
export const transferOrderBranchSchema = z
    .object({
        orderId: z.string().uuid("Invalid orderId format").optional(),
        branchId: z.string().uuid("Invalid branchId format").optional(),
        targetBranchId: z.string().uuid("Invalid targetBranchId format").optional(),
        note: z.string().max(500, "Note must not exceed 500 characters").optional(),
    })
    .refine((data) => !!(data.branchId || data.targetBranchId), {
        message: "Target branch ID (branchId or targetBranchId) is required",
        path: ["branchId"],
    });

export type TransferOrderBranchInput = z.infer<typeof transferOrderBranchSchema>;

// ==========================================
// Get Restaurant Orders Query Schema
// ==========================================
const stringOrArray = z.union([z.string(), z.array(z.string())]).optional();

export const getRestaurantOrdersQuerySchema = z
    .object({
        branchId: stringOrArray,
        source: z.string().optional(),
        orderSource: z.string().optional(),
        zoneId: stringOrArray,
        cityId: stringOrArray,
        status: stringOrArray,
        orderStatus: stringOrArray,
        cancelReasonType: z.enum(["user", "restaurant"]).optional(),
        canceledType: z.enum(["user", "restaurant"]).optional(),
        paymentMethod: stringOrArray,
        payment_method: stringOrArray,
        paymentMethods: stringOrArray,
        payment_methods: stringOrArray,
        discountType: stringOrArray,
        discount_type: stringOrArray,
        discountTypes: stringOrArray,
        discount_types: stringOrArray,
        discountSource: stringOrArray,
        discount_source: stringOrArray,
        discountSources: stringOrArray,
        discount_sources: stringOrArray,
        discountId: stringOrArray,
        discount_id: stringOrArray,
        discountIds: stringOrArray,
        discount_ids: stringOrArray,
        couponId: stringOrArray,
        coupon_id: stringOrArray,
        couponIds: stringOrArray,
        coupon_ids: stringOrArray,
        couponCode: stringOrArray,
        coupon_code: stringOrArray,
        firstOrderDiscountId: stringOrArray,
        first_order_discount_id: stringOrArray,
        firstOrderDiscountIds: stringOrArray,
        first_order_discount_ids: stringOrArray,
        hasDiscount: z.string().optional(),
        isPointsRedeemed: z.string().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        date: z.string().optional(),
        orderType: stringOrArray,
        search: z.string().optional(),
        lang: z.string().optional(),
    })
    .passthrough();

export type GetRestaurantOrdersQueryInput = z.infer<typeof getRestaurantOrdersQuerySchema>;

// ==========================================
// Edit Order Schema (items / note of a customer's order)
// ==========================================
const editWeightSchema = z.preprocess(
    (v) => (v === "" || v === 0 || v === "0" ? null : v),
    z.coerce.number().positive("Weight must be greater than 0").nullable().optional()
);

const editDiscountSchema = z
    .object({
        type: z.enum(["percentage", "fixed_amount"]),
        value: z.coerce.number().min(0.01, "Discount must be greater than 0").max(99999999, "Discount is too large")
            .transform((v) => Math.round(v * 100) / 100),
    })
    .refine((d) => d.type !== "percentage" || d.value <= 100, { message: "A percentage discount can't be more than 100", path: ["value"] });

const editOrderItemSchema = z
    .object({
        // Sent = a line already on the order; not sent = a new line (foodId required)
        orderItemId: z.string().uuid("Invalid orderItemId").optional(),
        foodId: z.string().uuid("Invalid foodId").optional(),
        quantity: z.coerce.number().int("Quantity must be an integer").min(1, "Quantity must be at least 1").max(1000, "Quantity is too large"),
        weight: editWeightSchema,
        variations: z.array(z.any()).max(100).optional(),
        addons: z.array(z.any()).max(100).optional(),
        note: z.string().trim().max(500, "Note must not exceed 500 characters").nullable().optional(),
    })
    .refine((i) => Boolean(i.orderItemId || i.foodId), { message: "orderItemId or foodId is required", path: ["foodId"] });

export const editOrderSchema = z
    .object({
        // The whole order after the edit: a line that is not sent is removed
        items: z.array(editOrderItemSchema).min(1, "The order must keep at least one item. Cancel the order instead").max(100),
        note: z.string().trim().max(1000, "Note must not exceed 1000 characters").nullable().optional(),
        // The admin's own discount: not sent = stays as it is, null = removed
        discount: editDiscountSchema.nullable().optional(),
        removeCoupon: z.boolean().optional().default(false),
        // Total shown by the preview: the edit is refused when the total is no longer the same
        expectedTotal: z.coerce.number().min(0).optional(),
    })
    .superRefine((body, ctx) => {
        const seen = new Set<string>();
        body.items.forEach((item, index) => {
            if (!item.orderItemId) return;
            if (seen.has(item.orderItemId)) {
                ctx.addIssue({ code: "custom", message: "The same order item is sent more than once", path: ["items", index, "orderItemId"] });
            }
            seen.add(item.orderItemId);
        });
    });

export const editOrderParamsSchema = z.object({ orderId: z.string().uuid("Invalid orderId format") });

export type EditOrderInput = z.infer<typeof editOrderSchema>;
