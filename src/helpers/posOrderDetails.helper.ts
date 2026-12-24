import { eq, getTableColumns, sql } from "drizzle-orm";
import type { db } from "../models/connection";
import { orders, posOrderDetails, type PosOrderDetails } from "../models/schema";
import type { DbTx } from "./financialLedger.helper";

type Db = DbTx | typeof db;
type Details = Omit<PosOrderDetails, "orderId">;

/** An order with its POS details. They are all null on an online order. */
export type OrderRow = typeof orders.$inferSelect & { [K in keyof Details]: Details[K] | null };

const { orderId: _orderId, ...detailColumns } = getTableColumns(posOrderDetails);

/** Columns of an OrderRow. Use with a join on `posDetailsJoin`. */
export const posOrderColumns = { ...getTableColumns(orders), ...detailColumns };
export const posDetailsJoin = eq(posOrderDetails.orderId, orders.id);

/** Saves a new POS order in both tables. */
export const insertPosOrder = async (
    tx: DbTx, order: typeof orders.$inferInsert & { id: string }, details: Omit<typeof posOrderDetails.$inferInsert, "orderId">,
) => {
    await tx.insert(orders).values(order);
    await tx.insert(posOrderDetails).values({ ...details, orderId: order.id });
};

/** Updates a POS order. Each change goes to the table that has its column. */
export const updatePosOrder = async (tx: DbTx, orderId: string, changes: Partial<OrderRow>) => {
    const shared: Record<string, unknown> = {}, details: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(changes)) {
        if (value !== undefined) (key in detailColumns ? details : shared)[key] = value;
    }
    if (Object.keys(shared).length) await tx.update(orders).set(shared).where(eq(orders.id, orderId));
    if (Object.keys(details).length) await tx.update(posOrderDetails).set(details).where(eq(posOrderDetails.orderId, orderId));
};

// ─── For online code, which must skip POS orders ─────────────────────────
// orders.order_source can't tell: the online checkout accepts "pos" as a source too.

/** Condition on `orders`: leaves out the orders made on the POS. */
export const notPosOrder = sql`NOT EXISTS (SELECT 1 FROM ${posOrderDetails} WHERE ${posOrderDetails.orderId} = ${orders.id})`;

export const isPosOrder = async (conn: Db, orderId: string): Promise<boolean> => {
    const [row] = await conn.select({ id: posOrderDetails.orderId }).from(posOrderDetails).where(eq(posOrderDetails.orderId, orderId)).limit(1);
    return !!row;
};
