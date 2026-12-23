import { and, eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import { cashiers, FinancialAccounts, financialTransactions, posSessions } from "../models/schema";
import type { FinancialTransactionType } from "../models/schema/admin/financialTransactions";
import { BadRequest, ConflictError, NotFound } from "../Errors";
import { fromCents, MAX_CENTS, toCents } from "./money.helper";

export type DbTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type FinancialAccount = typeof FinancialAccounts.$inferSelect;

/**
 * Locks accounts until the transaction ends. Always in id order, so two
 * requests that touch the same accounts can't deadlock.
 */
export const lockAccounts = async (tx: DbTx, restaurantId: string, ids: string[]) => {
    const locked = new Map<string, FinancialAccount>();
    for (const id of [...new Set(ids)].sort()) {
        const [account] = await tx.select().from(FinancialAccounts)
            .where(and(eq(FinancialAccounts.id, id), eq(FinancialAccounts.restaurantId, restaurantId)))
            .limit(1)
            .for("update");
        if (!account) throw new NotFound("Financial account not found");
        locked.set(id, account);
    }
    return locked;
};

/** The POS whose cash drawer is this account (null when none, or shared by several). */
export const findAccountPos = async (tx: DbTx, accountId: string): Promise<string | null> => {
    const owners = await tx.select({ id: cashiers.id }).from(cashiers)
        .where(eq(cashiers.financialAccountId, accountId)).limit(2);
    return owners.length === 1 ? owners[0].id : null;
};

export interface LedgerEntry {
    restaurantId: string;
    accountId: string;
    /** Signed: positive adds money to the account, negative takes it out. */
    cents: number;
    type: FinancialTransactionType;
    /** POS of the movement. undefined = the POS that owns the account. */
    cashierId?: string | null;
    /** undefined = the session open on that POS now, if any. */
    sessionId?: string | null;
    referenceType?: string;
    referenceId?: string;
    note?: string | null;
    createdBy?: string | null;
    /** Reject when the account doesn't hold enough money. */
    requireFunds?: boolean;
}

/** The only place that changes FinancialAccounts.balance. Must run in a transaction. */
export const postLedgerEntry = async (tx: DbTx, entry: LedgerEntry) => {
    if (!Number.isSafeInteger(entry.cents) || entry.cents === 0) {
        throw new BadRequest("Amount must not be zero");
    }
    const account = (await lockAccounts(tx, entry.restaurantId, [entry.accountId])).get(entry.accountId)!;

    const after = toCents(account.balance ?? "0", "balance") + entry.cents;
    if (entry.requireFunds && entry.cents < 0 && after < 0) {
        throw new ConflictError(`Not enough money in "${account.name}"`, {
            reason: "INSUFFICIENT_BALANCE",
            balance: account.balance ?? "0.00",
        });
    }
    if (Math.abs(after) > MAX_CENTS) throw new BadRequest("Account balance is out of range");

    const cashierId = entry.cashierId === undefined
        ? await findAccountPos(tx, account.id)
        : entry.cashierId;
    let sessionId = entry.sessionId ?? null;
    if (entry.sessionId === undefined && cashierId) {
        const [open] = await tx.select({ id: posSessions.id }).from(posSessions)
            .where(eq(posSessions.openCashierId, cashierId)).limit(1);
        sessionId = open?.id ?? null;
    }

    const id = uuidv4();
    await tx.update(FinancialAccounts).set({ balance: fromCents(after) }).where(eq(FinancialAccounts.id, account.id));
    await tx.insert(financialTransactions).values({
        id,
        restaurantId: entry.restaurantId,
        branchId: account.branchId,
        cashierId,
        financialAccountId: account.id,
        sessionId,
        type: entry.type,
        direction: entry.cents > 0 ? "in" : "out",
        amount: fromCents(Math.abs(entry.cents)),
        balanceAfter: fromCents(after),
        referenceType: entry.referenceType,
        referenceId: entry.referenceId,
        note: entry.note ?? null,
        createdBy: entry.createdBy ?? null,
        createdAt: new Date(),
    });
    return { id, balance: fromCents(after) };
};

/** Cancels whatever an expense still has in the ledger. Returns false if it never had any rows. */
export const reverseExpense = async (
    tx: DbTx, restaurantId: string, expenseId: string, createdBy: string | undefined, note: string,
    /** Account the caller posts to next; locked here together with the old ones. */
    nextAccountId?: string | null
): Promise<boolean> => {
    const rows = await tx.select().from(financialTransactions).where(and(
        eq(financialTransactions.restaurantId, restaurantId),
        eq(financialTransactions.referenceType, "expense"),
        eq(financialTransactions.referenceId, expenseId),
    ));
    await lockAccounts(tx, restaurantId, [
        ...rows.map((r) => r.financialAccountId),
        ...(nextAccountId ? [nextAccountId] : []),
    ]);

    const net = new Map<string, { accountId: string; cashierId: string | null; cents: number }>();
    for (const r of rows) {
        const key = `${r.financialAccountId}|${r.cashierId ?? ""}`;
        const item = net.get(key) ?? { accountId: r.financialAccountId, cashierId: r.cashierId, cents: 0 };
        item.cents += (r.direction === "in" ? 1 : -1) * toCents(r.amount, "amount");
        net.set(key, item);
    }
    for (const item of net.values()) {
        if (item.cents === 0) continue;
        await postLedgerEntry(tx, {
            restaurantId, accountId: item.accountId, cashierId: item.cashierId, cents: -item.cents,
            type: "expense_reversal", referenceType: "expense", referenceId: expenseId, createdBy, note,
        });
    }
    return rows.length > 0;
};

/** Does this account or POS have any ledger row? */
export const hasMovements = async (tx: DbTx, by: { accountId?: string; cashierId?: string }) => {
    const [row] = await tx.select({ id: financialTransactions.id }).from(financialTransactions)
        .where(by.accountId
            ? eq(financialTransactions.financialAccountId, by.accountId)
            : eq(financialTransactions.cashierId, by.cashierId!))
        .limit(1);
    return !!row;
};
