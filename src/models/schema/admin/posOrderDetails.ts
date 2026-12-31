import { mysqlTable, char, int, boolean, json, mysqlEnum, index, foreignKey, decimal } from "drizzle-orm/mysql-core";
import { orders, POS_ORDER_STATUSES } from "./order";
import { posSessions } from "./posSessions";
import { cashierMen } from "./cashierMan";
import { groupModules } from "./groupModules";
import { hallTables } from "./hallTable";
import { captainOrders } from "./captainOrder";

/**
 * What only a POS order has: one row per POS order, none for an online order.
 * Totals, items, customer and driver stay in `orders`, which both kinds share.
 */
export const posOrderDetails = mysqlTable("pos_order_details", {
    orderId: char("order_id", { length: 36 }).primaryKey(),
    // orders.status keeps the closest online status, so reports and lists still work
    posStatus: mysqlEnum("pos_status", POS_ORDER_STATUSES).notNull(),
    posPaymentStatus: mysqlEnum("pos_payment_status", ["unpaid", "partial", "paid", "due", "partially_refunded", "refunded"]).notNull(),
    // The session and cashier that created the order
    posSessionId: char("pos_session_id", { length: 36 }),
    cashierManId: char("cashier_man_id", { length: 36 }),
    // Outside platform (Talabat...) the order came from
    groupModuleId: char("group_module_id", { length: 36 }),
    // true = the platform pays the restaurant later (its due switch when the order was created)
    isPlatformDue: boolean("is_platform_due").notNull().default(false),
    // The restaurant's service fees, already inside orders.totalAmount. orders.serviceFee is the Keeto platform's fee
    serviceCharge: decimal("service_charge", { precision: 10, scale: 2 }).notNull().default("0.00"),
    // Dine-in only
    tableId: char("table_id", { length: 36 }),
    captainId: char("captain_id", { length: 36 }),
    guests: int("guests"),
    mergedIntoId: char("merged_into_id", { length: 36 }),
    // Discounts already counted as used by this order, so a second round doesn't count them again
    posDiscountIds: json("pos_discount_ids").$type<string[]>(),
    // Same idempotency key with a different body is refused
    posRequestHash: char("pos_request_hash", { length: 64 }),
}, (t) => ({
    tableStatusIdx: index("idx_pos_order_details_table").on(t.tableId, t.posStatus),
    sessionIdx: index("idx_pos_order_details_session").on(t.posSessionId),
    groupModuleIdx: index("idx_pos_order_details_group").on(t.groupModuleId),
    orderFk: foreignKey({ name: "fk_pos_order_details_order", columns: [t.orderId], foreignColumns: [orders.id] }).onDelete("cascade"),
    sessionFk: foreignKey({ name: "fk_pos_order_details_session", columns: [t.posSessionId], foreignColumns: [posSessions.id] }),
    cashierManFk: foreignKey({ name: "fk_pos_order_details_cashier_man", columns: [t.cashierManId], foreignColumns: [cashierMen.id] }),
    groupFk: foreignKey({ name: "fk_pos_order_details_group", columns: [t.groupModuleId], foreignColumns: [groupModules.id] }),
    tableFk: foreignKey({ name: "fk_pos_order_details_table", columns: [t.tableId], foreignColumns: [hallTables.id] }).onDelete("set null"),
    captainFk: foreignKey({ name: "fk_pos_order_details_captain", columns: [t.captainId], foreignColumns: [captainOrders.id] }).onDelete("set null"),
    mergedFk: foreignKey({ name: "fk_pos_order_details_merged", columns: [t.mergedIntoId], foreignColumns: [orders.id] }).onDelete("set null"),
}));

export type PosOrderDetails = typeof posOrderDetails.$inferSelect;
