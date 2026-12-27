import { like, or } from "drizzle-orm";
import { db } from "../models/connection";
import { paymentMethods } from "../models/schema";
import type { DbTx } from "./financialLedger.helper";

/**
 * The platform's cash method (payment_methods), for a POS delivery paid at the door. orders.payment_method
 * is a foreign key, so the word "cash" can't be saved in it. The driver app and the cash reports
 * know a cash order by the name of this method. null = the platform has no cash method.
 */
export const findCashPaymentMethodId = async (conn: DbTx | typeof db): Promise<string | null> => {
    const rows = await conn.select().from(paymentMethods)
        .where(or(like(paymentMethods.name, "%cash%"), like(paymentMethods.nameAr, "%كاش%"), like(paymentMethods.nameAr, "%استلام%")));
    const rank = (m: (typeof rows)[number]) =>
        (m.isActive ? 0 : 2) + (/^cash([ _-]?on[ _-]?delivery)?$/i.test(m.name.trim()) ? 0 : 1);
    rows.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
    return rows[0]?.id ?? null;
};
