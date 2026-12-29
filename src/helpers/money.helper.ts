import { BadRequest } from "../Errors/BadRequest";

/** decimal(10,2) upper limit. */
export const MAX_CENTS = 9_999_999_999;

/** "12.5" -> 1250. Integers avoid floating point errors when adding money. */
export const toCents = (value: unknown, field = "amount"): number => {
    const text = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
    const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
    if (!match) throw new BadRequest(`${field} must be a number with at most 2 decimal places`);
    const cents = Number(match[2]) * 100 + Number((match[3] ?? "").padEnd(2, "0"));
    if (cents > MAX_CENTS) throw new BadRequest(`${field} is too large`);
    return match[1] && cents !== 0 ? -cents : cents;
};

export const toPositiveCents = (value: unknown, field = "amount"): number => {
    const cents = toCents(value, field);
    if (cents <= 0) throw new BadRequest(`${field} must be greater than 0`);
    return cents;
};

export type DifferenceType = "over" | "shortage" | "balanced";

/**
 * Counted cash against expected cash, for API answers: the amount is never negative, the type says which way.
 * cashDifference("difference", "-15.00") -> { difference: "15.00", differenceType: "shortage" }
 * null (not counted yet) keeps both null. The database and the ledger keep the signed value.
 */
export const cashDifference = <K extends string, V extends string | null>(key: K, signed: V) => {
    const cents = signed === null ? null : toCents(signed, key);
    const type: DifferenceType | null = cents === null ? null : cents > 0 ? "over" : cents < 0 ? "shortage" : "balanced";
    return { [key]: cents === null ? null : fromCents(Math.abs(cents)), [`${key}Type`]: type } as
        Record<K, V> & Record<`${K}Type`, DifferenceType | null>;
};

export const fromCents = (cents: number): string => {
    const abs = Math.abs(cents);
    return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};
