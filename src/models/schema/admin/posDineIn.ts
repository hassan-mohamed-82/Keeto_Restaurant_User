import { sql } from "drizzle-orm";
import { mysqlTable, char, varchar, int, decimal, json, timestamp, index, uniqueIndex, foreignKey } from "drizzle-orm/mysql-core";
import { orders } from "./order";

export type CheckItem = { orderItemId: string; quantity: number };

/** One part of a split bill. It is paid in full, so it is either unpaid or paid. */
export const orderChecks = mysqlTable("order_checks", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    orderId: char("order_id", { length: 36 }).notNull(),
    number: int("number").notNull(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    // NULL = an equal part, not tied to items
    items: json("items").$type<CheckItem[]>(),
    paidAt: timestamp("paid_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    orderFk: foreignKey({ name: "fk_order_checks_order", columns: [t.orderId], foreignColumns: [orders.id] }).onDelete("cascade"),
    numberIdx: uniqueIndex("uk_order_checks_number").on(t.orderId, t.number),
}));

export type PosOrderEvent = "void" | "move_table" | "release_table" | "merge" | "split" | "cancel";

/** Audit log of a POS order. */
export const orderEvents = mysqlTable("order_events", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    orderId: char("order_id", { length: 36 }).notNull(),
    type: varchar("type", { length: 30 }).$type<PosOrderEvent>().notNull(),
    data: json("data").$type<Record<string, unknown>>().notNull(),
    createdBy: char("created_by", { length: 36 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    orderFk: foreignKey({ name: "fk_order_events_order", columns: [t.orderId], foreignColumns: [orders.id] }).onDelete("cascade"),
    orderIdx: index("idx_order_events_order").on(t.orderId, t.createdAt),
}));

export type OrderCheck = typeof orderChecks.$inferSelect;
