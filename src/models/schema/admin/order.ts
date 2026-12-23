import {
    mysqlTable,
    varchar,
    char,
    timestamp,
    decimal,
    mysqlEnum,
    text,
    int,
    json,
    boolean,
    index,
    foreignKey
} from "drizzle-orm/mysql-core";
import { sql, relations } from "drizzle-orm";
import { restaurants } from "./restaurants";
import { food } from "./food";
import { users } from "../user/Users";
import { branches, coupons, discounts, offers } from "../../schema";
import { addresses } from "../user/address";
import { ORDER_SOURCES } from "../../../types/orderSources";
import { selectReasons } from "./selectReasons";
import { deliveryMen } from "./delivery_man";
import { shippingCompanies } from "./shippingCompany";
import { groupModules } from "./groupModules";

// ==========================================
// 1. جدول الطلبات (Orders Table)
// ==========================================
export const POS_ORDER_STATUSES = [
    "open", "billing", "accepted", "preparing", "ready", "out_for_delivery", "delivered", "completed", "cancelled", "refunded", "merged",
] as const;

export const orders = mysqlTable("orders", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    orderNumber: varchar("order_number", { length: 20 }).notNull().unique(),
    idempotencyKey: varchar("idempotency_key", { length: 100 }).unique(),

    // NULL only for a POS walk-in customer
    userId: char("user_id", { length: 36 })
        .references(() => users.id),

    restaurantId: char("restaurant_id", { length: 36 })
        .references(() => restaurants.id)
        .notNull(),

    branchId: char("branch_id", { length: 36 })
        .references(() => branches.id),

    addressId: char("address_id", { length: 36 })
        .references(() => addresses.id),

    zoneId: char("zone_id", { length: 36 }),

    // online_order_web | online_order_app | food_aggregator | food_aggregator_web | my_keeto | mykeeto_web | pos
    orderSource: mysqlEnum("order_source", ORDER_SOURCES).notNull(),

    paymentMethod: char("payment_method", { length: 36 }),

    orderType: mysqlEnum("order_type", ["delivery", "takeaway", "dine_in"]).default("delivery"),

    subtotal: decimal("subtotal", { precision: 10, scale: 2 }).notNull(),
    deliveryFee: decimal("delivery_fee", { precision: 10, scale: 2 }).default("0.00"),
    serviceFee: decimal("service_fee", { precision: 10, scale: 2 }).default("0.00"),
    appCommission: decimal("app_commission", { precision: 10, scale: 2 }).default("0.00"),
    visaCommission: decimal("visa_commission", { precision: 10, scale: 2 }).default("0.00"),

    // --- Discount & Coupon Fields ---
    discountId: char("discount_id", { length: 36 })
        .references(() => discounts.id, { onDelete: "set null" }),
    discountAmount: decimal("discount_amount", { precision: 10, scale: 2 }).default("0.00"),
    discountType: mysqlEnum("discount_type", ["percentage", "fixed_amount"]),
    discountValue: decimal("discount_value", { precision: 10, scale: 2 }),
    discountSource: mysqlEnum("discount_source", ["food_level", "restaurant_discount", "global_discount", "coupon", "first_order_discount"]),

    couponId: char("coupon_id", { length: 36 })
        .references(() => coupons.id, { onDelete: "set null" }),
    couponCode: varchar("coupon_code", { length: 50 }),

    firstOrderDiscountId: char("first_order_discount_id", { length: 36 }),
    // ---------------------------------

    // --- Tax Fields ---
    // taxAmount = sum of active "exclude" taxes (already added to totalAmount)
    taxAmount: decimal("tax_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
    // includedTaxAmount = tax already inside food prices ("include" taxes, display only)
    includedTaxAmount: decimal("included_tax_amount", { precision: 10, scale: 2 }).default("0.00").notNull(),
    taxDetails: json("tax_details").$type<any[]>(),

    totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull(),

    status: mysqlEnum("status", [
        "pending",
        "accepted",
        "preparing",
        "out_for_delivery",
        "delivered",
        "cancelled",
        "refund",
        "failed"
    ]).default("pending"),

    // Duration (in minutes) the restaurant expects to prepare the order
    durationOrderPreparing: int("duration_order_preparing").default(30),

    isPointsRedeemed: boolean("is_points_redeemed").default(false),
    redeemCode: varchar("redeem_code", { length: 10 }),
    redeemCodeExpiresAt: timestamp("redeem_code_expires_at"),

    cancelReasonId: char("cancel_reason_id", { length: 36 })
        .references(() => selectReasons.id),
    cancelReason: text("cancel_reason"),
    cancelReasonType: mysqlEnum("cancel_reason_type", ["user", "restaurant"]),

    note: text("note"),

    deliveryManId: char("delivery_man_id", { length: 36 })
        .references(() => deliveryMen.id),
    shippingCompanyId: char("shipping_company_id", { length: 36 })
        .references(() => shippingCompanies.id, { onDelete: "set null" }),

    // حالة الشحن والتوزيع التلقائي
    shippingStatus: mysqlEnum("shipping_status", [
        "pending_dispatch",
        "assigned",
        "picked_up",
        "delivered",
        "manual_required"
    ]).default("pending_dispatch"),

    // سبب الفشل في التوزيع التلقائي (في حالة تحولها لـ manual_required)
    shippingFailReason: mysqlEnum("shipping_fail_reason", [
        "no_company",
        "company_inactive",
        "out_of_zone",
        "no_courier",
        "max_attempts",
        "no_coordinates"
    ]),

    dispatchAttempts: int("dispatch_attempts").default(0).notNull(),

    // تحصيل الكاش من مندوب التوصيل وتوريده لخزينة المطعم
    isCashCollected: boolean("is_cash_collected").default(false),
    cashCollectedAt: timestamp("cash_collected_at"),
    cashCollectedBy: char("cash_collected_by", { length: 36 }),

    dailyOrderNumber: int("daily_order_number"),

    rating: int("rating"),
    ratingComment: text("rating_comment"),

    // 🟢 2. حفظ لقطة ثابته من بيانات العنوان وقت الأوردر (Address Snapshot)
    shippingAddress: json("shipping_address").$type<{
        title?: string;
        street?: string;
        building?: string | null;
        floor?: string | null;
        apartment?: string | null;
        landmark?: string | null;
        location?: string | null;
        fulladdress?: string | null;
        lat?: number;
        lng?: number;
        phone?: string | null;
        addressZoneId?: string | null;
        restaurantZoneId?: string | null;
        addressZoneName?: string | null;
        addressZoneNameAr?: string | null;
    }>(),

    // 🟢 3. حفظ لقطة ثابته لبيانات الفرع وقت الأوردر (Branch Snapshot)
    branchSnapshot: json("branch_snapshot").$type<{
        id?: string;
        name: string;
        nameAr?: string | null;
        nameFr?: string | null;
        address: string;
        addressAr?: string | null;
        addressFr?: string | null;
        phone?: string | null;
        status?: string;
        zoneId?: string | null;
        zoneName?: string | null;
        zoneNameAr?: string | null;
        cityId?: string | null;
        cityName?: string | null;
        cityNameAr?: string | null;
        oldBranch?: {
            id: string;
            name: string;
            nameAr?: string | null;
            nameFr?: string | null;
        } | null;
        note?: string | null;
    }>(),

    isDelayEmailSent: boolean("is_delay_email_sent").default(false),

    offerId: char("offer_id", { length: 36 })
        .references(() => offers.id, { onDelete: "set null" }),

    isBundle: boolean("is_bundle").default(false),
    // Unified payment gateway columns (supports Kashier, Paymob, and Geidea)
    paymentGateway: mysqlEnum("payment_gateway", ["kashier", "paymob", "geidea"]),
    paymentGatewayType: mysqlEnum("payment_gateway_type", ["SYSTEM", "CUSTOM"]),
    paymentOrderId: varchar("payment_order_id", { length: 150 }),        // رقم البوابة: Kashier orderId / Paymob order.id / Geidea orderId
    paymentTransactionId: varchar("payment_transaction_id", { length: 150 }), // رقم العملية: Kashier transactionId / Paymob id / Geidea transactionId
    paymentStatus: mysqlEnum("payment_status", ["pending_payment", "paid", "payment_failed"]),
    paymentFailureReason: text("payment_failure_reason"), // سبب آخر فشل لسرعة العرض في تفاصيل الأوردر
    paymentIssueNotifiedAt: timestamp("payment_issue_notified_at"),
    paymentIssueType: varchar("payment_issue_type", { length: 30 }),

    // Phase 1: Shipping timestamps for performance/reports
    shippingAssignedAt: timestamp("shipping_assigned_at"),
    pickedUpAt: timestamp("picked_up_at"),
    deliveredAt: timestamp("delivered_at"),
    cancelledAt: timestamp("cancelled_at"),

    // وقت آخر تغيير لحالة الأوردر (status فقط)، بمعزل عن أي تعديلات أخرى.
    // يستخدمه الـ Cron لمعرفة كم مضى على دخول الأوردر حالته الحالية.
    statusChangedAt: timestamp("status_changed_at"),

    // POS only: outside platform (Talabat...) the order came from. NULL for every other order
    groupModuleId: char("group_module_id", { length: 36 }),
    // true = the platform pays the restaurant later (its due switch when the order was created)
    isPlatformDue: boolean("is_platform_due").notNull().default(false),
    // POS orders only. `status` above keeps the closest online status, so reports and lists still work
    posStatus: mysqlEnum("pos_status", POS_ORDER_STATUSES),
    posPaymentStatus: mysqlEnum("pos_payment_status", ["unpaid", "partial", "paid", "due", "partially_refunded", "refunded"]),
    // Foreign keys to pos_sessions and cashier_men are in the migration (posSessions.ts would import this file in a circle)
    posSessionId: char("pos_session_id", { length: 36 }),
    cashierManId: char("cashier_man_id", { length: 36 }),
    // Same idempotency key with a different body is refused
    posRequestHash: char("pos_request_hash", { length: 64 }),
    // Dine-in only. Foreign keys are in the migration
    tableId: char("table_id", { length: 36 }),
    captainId: char("captain_id", { length: 36 }),
    guests: int("guests"),
    mergedIntoId: char("merged_into_id", { length: 36 }),
    // Discounts already counted as used by this order, so a second round doesn't count them again
    posDiscountIds: json("pos_discount_ids").$type<string[]>(),

    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
    createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
    // يستخدمه الـ Cron للبحث في الأوردرات النشطة حسب وقت دخول الحالة
    statusChangedIdx: index("idx_orders_status_changed").on(table.status, table.statusChangedAt),
    tableStatusIdx: index("idx_orders_table_status").on(table.tableId, table.posStatus),
    posSessionIdx: index("idx_orders_pos_session").on(table.posSessionId),
    branchCreatedIdx: index("idx_orders_branch_created").on(table.branchId, table.createdAt),
    groupModuleIdx: index("idx_orders_group_module").on(table.groupModuleId, table.createdAt),
    groupModuleFk: foreignKey({ name: "fk_orders_group_module", columns: [table.groupModuleId], foreignColumns: [groupModules.id] }),
}));

// ==========================================
// 2. جدول أصناف الأوردر (Order Items Table)
// ==========================================
export const orderItems = mysqlTable("order_items", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),

    orderId: char("order_id", { length: 36 })
        .references(() => orders.id, { onDelete: "cascade" })
        .notNull(),

    foodId: char("food_id", { length: 36 })
        .references(() => food.id)
        .notNull(),

    quantity: int("quantity").notNull(),

    basePrice: decimal("base_price", { precision: 10, scale: 2 }).notNull(),

    variationsPrice: decimal("variations_price", { precision: 10, scale: 2 }).default("0.00"),

    addonsPrice: decimal("addons_price", { precision: 10, scale: 2 }).default("0.00"),

    totalPrice: decimal("total_price", { precision: 10, scale: 2 }).notNull(),
    // POS refunds
    refundedQuantity: int("refunded_quantity").notNull().default(0),
    // POS dine-in: NULL until sent to the kitchen
    round: int("round"),
    sentAt: timestamp("sent_at"),
    // Taken off after it was sent. `quantity` is what is left
    voidedQuantity: int("voided_quantity").notNull().default(0),

    variations: json("variations"),

    addons: json("addons"),

    note: text("note"),

    // ── Weight-based item columns ──────────────────────────────────────────
    // NULL for unit-sold items. Populated when food.sold_by = 'weight'.
    // NOTE: basePrice already stores the per-weight_unit price snapshot for
    // weighted items (price per kg or per gm). No separate unit_price needed.
    /** Weight the customer originally requested (in food's weight_unit). */
    orderedWeight: decimal("ordered_weight", { precision: 10, scale: 3 }),
    /** Actual weight confirmed by the restaurant (copied from cart_items.final_weight). */
    finalWeight: decimal("final_weight", { precision: 10, scale: 3 }),
    /** Snapshot of food.weight_unit at order-creation time. */
    weightUnit: mysqlEnum("weight_unit", ["kg", "gm"]),
});

// ==========================================
// 3. Drizzle ORM Relations (للربط البرمجي)
// ==========================================
export const ordersRelations = relations(orders, ({ one, many }) => ({
    user: one(users, {
        fields: [orders.userId],
        references: [users.id],
    }),
    restaurant: one(restaurants, {
        fields: [orders.restaurantId],
        references: [restaurants.id],
    }),
    branch: one(branches, {
        fields: [orders.branchId],
        references: [branches.id],
    }),
    discount: one(discounts, {
        fields: [orders.discountId],
        references: [discounts.id],
    }),
    coupon: one(coupons, {
        fields: [orders.couponId],
        references: [coupons.id],
    }),
    items: many(orderItems),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
    order: one(orders, {
        fields: [orderItems.orderId],
        references: [orders.id],
    }),
    food: one(food, {
        fields: [orderItems.foodId],
        references: [food.id],
    }),
}));