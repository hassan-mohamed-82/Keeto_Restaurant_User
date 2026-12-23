import { mysqlTable, char, timestamp, primaryKey, index, foreignKey } from "drizzle-orm/mysql-core";
import { cashiers } from "./cashier";
import { FinancialAccounts } from "./FinancialAccount";

/**
 * Card / wallet / bank accounts a POS can take payment on. Many POS may share one.
 * The cash account is NOT here: it stays in cashiers.financial_account_id (one per POS).
 */
export const cashierFinancialAccounts = mysqlTable("cashier_financial_accounts", {
    cashierId: char("cashier_id", { length: 36 }).notNull(),
    financialAccountId: char("financial_account_id", { length: 36 }).notNull(),
    createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
    pk: primaryKey({ name: "pk_cashier_fin_accounts", columns: [t.cashierId, t.financialAccountId] }),
    accountIdx: index("idx_cashier_fin_accounts_account").on(t.financialAccountId),
    cashierFk: foreignKey({ name: "fk_cashier_fin_accounts_cashier", columns: [t.cashierId], foreignColumns: [cashiers.id] }).onDelete("cascade"),
    accountFk: foreignKey({ name: "fk_cashier_fin_accounts_account", columns: [t.financialAccountId], foreignColumns: [FinancialAccounts.id] }),
}));
