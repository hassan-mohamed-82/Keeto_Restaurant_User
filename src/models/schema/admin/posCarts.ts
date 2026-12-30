import { sql } from "drizzle-orm";
import {
    mysqlTable, char, varchar, int, decimal, json, text, timestamp, mysqlEnum, index, uniqueIndex, foreignKey,
} from "drizzle-orm/mysql-core";
import { restaurants } from "./restaurants";
import { branches } from "./branches";
import { cashierMen } from "./cashierMan";
import { groupModules } from "./groupModules";
import { food } from "./food";
import { orders } from "./order";
import { orderChecks } from "./posDineIn";
import { posSessions } from "./posSessions";
import { FinancialAccounts } from "./FinancialAccount";
import { users } from "../user/Users";
import { addresses } from "../user/address";

export const POS_CART_STATUSES = ["active", "held", "converted", "abandoned", "expired"] as const;

/** POS cart. Separate from the customer's cart_items, so online checkout is not touched. */
export const posCarts = mysqlTable("pos_carts", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    branchId: char("branch_id", { length: 36 }).notNull(),
    cashierManId: char("cashier_man_id", { length: 36 }).notNull(),
    orderType: mysqlEnum("order_type", ["delivery", "takeaway", "dine_in"]).notNull(),
    groupModuleId: char("group_module_id", { length: 36 }),
    userId: char("user_id", { length: 36 }),
    addressId: char("address_id", { length: 36 }),
    couponCode: varchar("coupon_code", { length: 50 }),
    status: mysqlEnum("status", POS_CART_STATUSES).notNull().default("active"),
    // +1 on every change, so two terminals can't overwrite each other
    version: int("version").notNull().default(1),
    // Shown as H-07. Given on the first hold: the smallest number free in the branch
    holdNumber: int("hold_number"),
    holdLabel: varchar("hold_label", { length: 100 }),
    heldAt: timestamp("held_at"),
    heldBy: char("held_by", { length: 36 }),
    expiresAt: timestamp("expires_at"),
    // Last calculated values, for the held list
    itemsCount: int("items_count").notNull().default(0),
    totalAmount: decimal("total_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
    orderId: char("order_id", { length: 36 }),
    // Kitchen, before payment. null = nothing was sent yet. The order keeps the same daily number
    orderStatus: mysqlEnum("order_status", ["preparing", "ready"]),
    dailyOrderNumber: int("daily_order_number"),
    abandonReason: varchar("abandon_reason", { length: 500 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow().onUpdateNow(),
}, (t) => ({
    restaurantFk: foreignKey({ name: "fk_pos_carts_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
    branchFk: foreignKey({ name: "fk_pos_carts_branch", columns: [t.branchId], foreignColumns: [branches.id] }),
    cashierManFk: foreignKey({ name: "fk_pos_carts_cashier_man", columns: [t.cashierManId], foreignColumns: [cashierMen.id] }),
    groupFk: foreignKey({ name: "fk_pos_carts_group", columns: [t.groupModuleId], foreignColumns: [groupModules.id] }),
    userFk: foreignKey({ name: "fk_pos_carts_user", columns: [t.userId], foreignColumns: [users.id] }).onDelete("set null"),
    addressFk: foreignKey({ name: "fk_pos_carts_address", columns: [t.addressId], foreignColumns: [addresses.id] }).onDelete("set null"),
    orderFk: foreignKey({ name: "fk_pos_carts_order", columns: [t.orderId], foreignColumns: [orders.id] }),
    heldIdx: index("idx_pos_carts_branch_status").on(t.branchId, t.status, t.heldAt),
}));

export type PosCartVariation = { variationId: string; optionIds: string[] };
export type PosCartAddon = { addonId: string; quantity: number };

export const posCartItems = mysqlTable("pos_cart_items", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    cartId: char("cart_id", { length: 36 }).notNull(),
    foodId: char("food_id", { length: 36 }).notNull(),
    quantity: int("quantity").notNull(),
    weight: decimal("weight", { precision: 10, scale: 3 }),
    variations: json("variations").$type<PosCartVariation[]>().notNull(),
    addons: json("addons").$type<PosCartAddon[]>().notNull(),
    noteItemIds: json("note_item_ids").$type<string[]>().notNull(),
    note: text("note"),
    // Price the cashier last saw, to warn when it changes
    unitPrice: decimal("unit_price", { precision: 10, scale: 2 }).notNull(),
    sort: int("sort").notNull().default(0),
    round: int("round"),
    sentAt: timestamp("sent_at"),
    // Names and prices when it was sent (SentLine)
    sentLine: json("sent_line"),
    voidedQuantity: int("voided_quantity").notNull().default(0),
    voidReason: varchar("void_reason", { length: 500 }),
    // Removed lines stay for the record
    removedAt: timestamp("removed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    cartFk: foreignKey({ name: "fk_pos_cart_items_cart", columns: [t.cartId], foreignColumns: [posCarts.id] }).onDelete("cascade"),
    foodFk: foreignKey({ name: "fk_pos_cart_items_food", columns: [t.foodId], foreignColumns: [food.id] }),
    cartIdx: index("idx_pos_cart_items_cart").on(t.cartId, t.removedAt),
}));

/** One row per payment of a POS order, so a bill can be split over several accounts. */
export const orderPayments = mysqlTable("order_payments", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    orderId: char("order_id", { length: 36 }).notNull(),
    financialAccountId: char("financial_account_id", { length: 36 }).notNull(),
    sessionId: char("session_id", { length: 36 }).notNull(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    // Cash only: what the customer gave, and what was returned
    tendered: decimal("tendered", { precision: 10, scale: 2 }),
    changeAmount: decimal("change_amount", { precision: 10, scale: 2 }).notNull().default("0.00"),
    reference: varchar("reference", { length: 150 }),
    note: varchar("note", { length: 500 }),
    // The part of a split bill it paid
    checkId: char("check_id", { length: 36 }),
    // Dine-in payments and cash collected from a driver. One request with many rows keeps its key on the first
    idempotencyKey: varchar("idempotency_key", { length: 100 }),
    requestHash: char("request_hash", { length: 64 }),
    createdBy: char("created_by", { length: 36 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    orderFk: foreignKey({ name: "fk_order_payments_order", columns: [t.orderId], foreignColumns: [orders.id] }),
    accountFk: foreignKey({ name: "fk_order_payments_account", columns: [t.financialAccountId], foreignColumns: [FinancialAccounts.id] }),
    sessionFk: foreignKey({ name: "fk_order_payments_session", columns: [t.sessionId], foreignColumns: [posSessions.id] }),
    checkFk: foreignKey({ name: "fk_order_payments_check", columns: [t.checkId], foreignColumns: [orderChecks.id] }).onDelete("set null"),
    keyIdx: uniqueIndex("uk_order_payments_key").on(t.idempotencyKey),
}));

export const orderRefunds = mysqlTable("order_refunds", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    orderId: char("order_id", { length: 36 }).notNull(),
    financialAccountId: char("financial_account_id", { length: 36 }).notNull(),
    sessionId: char("session_id", { length: 36 }).notNull(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    items: json("items").$type<{ orderItemId: string; quantity: number }[]>().notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 100 }).notNull(),
    requestHash: char("request_hash", { length: 64 }).notNull(),
    createdBy: char("created_by", { length: 36 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    orderFk: foreignKey({ name: "fk_order_refunds_order", columns: [t.orderId], foreignColumns: [orders.id] }),
    accountFk: foreignKey({ name: "fk_order_refunds_account", columns: [t.financialAccountId], foreignColumns: [FinancialAccounts.id] }),
    sessionFk: foreignKey({ name: "fk_order_refunds_session", columns: [t.sessionId], foreignColumns: [posSessions.id] }),
    keyIdx: uniqueIndex("uk_order_refunds_key").on(t.idempotencyKey),
}));

export type PosCart = typeof posCarts.$inferSelect;
export type PosCartItem = typeof posCartItems.$inferSelect;
