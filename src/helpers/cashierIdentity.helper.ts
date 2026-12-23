import { and, eq, ne, sql, SQL } from "drizzle-orm";
import { db } from "../models/connection";
import { cashierMen } from "../models/schema";
import { BadRequest } from "../Errors";

/**
 * A cashier logs in with one identifier: phone, user name or email. Each is unique across all
 * restaurants, and their formats can't overlap (a phone has no letters, a user name has a letter
 * and no @, an email has @), so an identifier always points to one cashier.
 */
export const normalizePhone = (phone: string) => phone.replace(/[\s-]/g, "");

// Older rows may still be stored with spaces or dashes
const phoneIs = (phone: string): SQL =>
    sql`REPLACE(REPLACE(${cashierMen.phone}, ' ', ''), '-', '') = ${normalizePhone(phone)}`;

const isTaken = async (condition: SQL, exceptId?: string) => {
    const [row] = await db.select({ id: cashierMen.id }).from(cashierMen)
        .where(and(condition, exceptId ? ne(cashierMen.id, exceptId) : undefined))
        .limit(1);
    return !!row;
};

export const isUserNameTaken = (userName: string, exceptId?: string) =>
    isTaken(eq(cashierMen.userName, userName), exceptId);

export const assertUserName = async (userName: string, exceptId?: string) => {
    if (!/\p{L}/u.test(userName) || userName.includes("@")) {
        throw new BadRequest("User name must contain a letter and can't contain @");
    }
    if (await isUserNameTaken(userName, exceptId)) {
        throw new BadRequest("User name is already in use", { reason: "USER_NAME_EXISTS" });
    }
};

export const assertPhone = async (phone: string, exceptId?: string) => {
    if (!/^\+?\d{3,20}$/.test(phone)) throw new BadRequest("Phone must contain digits only");
    if (await isTaken(phoneIs(phone), exceptId)) {
        throw new BadRequest("Phone number is already in use", { reason: "PHONE_EXISTS" });
    }
};

export const assertEmail = async (email: string, exceptId?: string) => {
    if (await isTaken(eq(cashierMen.email, email), exceptId)) {
        throw new BadRequest("Email is already in use", { reason: "EMAIL_EXISTS" });
    }
};

export const findCashierByIdentifier = async (identifier: string) => {
    const value = identifier.trim();
    const condition = value.includes("@")
        ? eq(cashierMen.email, value.toLowerCase())
        : /\p{L}/u.test(value) ? eq(cashierMen.userName, value) : phoneIs(value);
    const [cashier] = await db.select().from(cashierMen).where(condition).limit(1);
    return cashier;
};
