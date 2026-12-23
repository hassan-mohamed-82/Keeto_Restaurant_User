import { mysqlTable, varchar, char, decimal, timestamp, mysqlEnum, index, foreignKey } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { restaurants } from "./restaurants";
import { branches } from "./branches";
import { cashiers } from "./cashier";
import { FinancialAccounts } from "./FinancialAccount";

export const FINANCIAL_TRANSACTION_TYPES = [
    "opening_balance",
    "sale",
    "refund",
    "delivery_cash",
    "cash_in",
    "cash_out",
    "expense",
    "expense_reversal",
    "transfer_in",
    "transfer_out",
    "adjustment",
    "platform_payment",
] as const;

/**
 * Append-only ledger. Every change to FinancialAccounts.balance has exactly one
 * row here, written in the same DB transaction (helpers/financialLedger.helper.ts).
 */
export const financialTransactions = mysqlTable("financial_transactions", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    branchId: char("branch_id", { length: 36 }).notNull(),
    // POS (cashiers) that made the movement. NULL for branch-level movements.
    cashierId: char("cashier_id", { length: 36 }),
    financialAccountId: char("financial_account_id", { length: 36 }).notNull(),
    // POS session (pos_sessions) that was open on this POS
    sessionId: char("session_id", { length: 36 }),
    type: mysqlEnum("type", FINANCIAL_TRANSACTION_TYPES).notNull(),
    direction: mysqlEnum("direction", ["in", "out"]).notNull(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    balanceAfter: decimal("balance_after", { precision: 10, scale: 2 }).notNull(),
    // What caused it: expense / transfer / order ...
    referenceType: varchar("reference_type", { length: 30 }),
    referenceId: char("reference_id", { length: 36 }),
    note: varchar("note", { length: 500 }),
    createdBy: char("created_by", { length: 36 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    // Same names as migrations/add_pos_cash_accounts.sql (the generated account name exceeds the 64-char MySQL limit)
    restaurantFk: foreignKey({ name: "fk_fin_tx_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
    branchFk: foreignKey({ name: "fk_fin_tx_branch", columns: [t.branchId], foreignColumns: [branches.id] }),
    cashierFk: foreignKey({ name: "fk_fin_tx_cashier", columns: [t.cashierId], foreignColumns: [cashiers.id] }),
    accountFk: foreignKey({ name: "fk_fin_tx_account", columns: [t.financialAccountId], foreignColumns: [FinancialAccounts.id] }),
    reportIdx: index("idx_fin_tx_restaurant_created").on(t.restaurantId, t.createdAt),
    accountIdx: index("idx_fin_tx_account_created").on(t.financialAccountId, t.createdAt),
    cashierIdx: index("idx_fin_tx_cashier").on(t.cashierId),
    sessionIdx: index("idx_fin_tx_session").on(t.sessionId),
    referenceIdx: index("idx_fin_tx_reference").on(t.referenceType, t.referenceId),
}));

export type FinancialTransactionType = (typeof FINANCIAL_TRANSACTION_TYPES)[number];
