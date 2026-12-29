import { z } from "zod";

const money = z.union([z.string(), z.number()]);

export const startShiftSchema = z.object({
    // Optional. Not sent = the server picks the shift by the time now
    shiftId: z.string().min(1).optional().nullable(),
    // The POS of the first session. Optional when the branch has one POS
    cashPointId: z.string().min(1).optional().nullable(),
    // Counted cash. Not sent = the cash this POS holds now
    openingCash: money.optional().nullable(),
});

export const openSessionSchema = z.object({
    cashPointId: z.string({ required_error: "cashPointId is required" }).min(1),
    openingCash: money,
});

export const cashMovementSchema = z.object({
    type: z.enum(["in", "out"]),
    amount: money,
    reason: z.string({ required_error: "reason is required" }).trim().min(1, "reason is required").max(500),
});

export const closeSessionSchema = z.object({
    countedCash: money,
    // true = close although tables of this session are still open. Another session takes their payment
    leaveOpenOrders: z.boolean().optional(),
    note: z.string().trim().max(500).optional().nullable(),
});
