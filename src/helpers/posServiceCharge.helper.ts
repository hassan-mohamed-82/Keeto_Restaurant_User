import { and, eq } from "drizzle-orm";
import type { db } from "../models/connection";
import { serviceFees } from "../models/schema";
import type { DbTx } from "./financialLedger.helper";
import { parseJsonArray } from "./localization.helper";
import type { ServiceModule } from "./pricing.overrides";

/** service_fees writes takeaway in its own way. */
const FEE_MODULE = { takeaway: "take_away", delivery: "delivery", dine_in: "dine_in" } as const;

/**
 * The restaurant's own service fees on a POS order, added together.
 * `cents` = the items after the coupon, without tax and delivery fee. An order without items has no fee.
 * A platform order (Talabat...) has none: its customer pays the platform's price.
 */
export const serviceChargeOf = async (
    conn: DbTx | typeof db, order: { restaurantId: string; branchId: string; orderType: ServiceModule; isPlatform?: boolean }, cents: number,
): Promise<number> => {
    if (cents <= 0 || order.isPlatform) return 0;
    const fees = await conn.select().from(serviceFees)
        .where(and(eq(serviceFees.restaurantId, order.restaurantId), eq(serviceFees.status, "active")));
    return fees
        .filter((f) => {
            const modules = parseJsonArray(f.modules);
            return parseJsonArray(f.branchIds).includes(order.branchId) && (modules.includes("all") || modules.includes(FEE_MODULE[order.orderType]));
        })
        .reduce((t, f) => t + Math.round(f.amountType === "percentage" ? (cents * Number(f.amount)) / 100 : Number(f.amount) * 100), 0);
};
