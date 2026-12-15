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

export const fromCents = (cents: number): string => {
    const abs = Math.abs(cents);
    return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};
