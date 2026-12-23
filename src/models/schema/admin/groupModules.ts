import { mysqlTable, varchar, char, decimal, boolean, timestamp, mysqlEnum, index, uniqueIndex, foreignKey } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { restaurants } from "./restaurants";
import { FinancialAccounts } from "./FinancialAccount";

export const GROUP_PERCENTAGE_TYPES = ["increase", "decrease"] as const;

/** Outside platforms such as Talabat. Their orders are takeaway only and have their own prices. */
export const groupModules = mysqlTable("group_modules", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    groupName: varchar("group_name", { length: 255 }).notNull(),
    // Applied to product and variation prices
    percentageType: mysqlEnum("percentage_type", GROUP_PERCENTAGE_TYPES).default("increase").notNull(),
    percentage: decimal("percentage", { precision: 5, scale: 2 }).default("0.00").notNull(),
    icon: varchar("icon", { length: 500 }),
    // true = the platform collects from the customer and pays the restaurant later
    due: boolean("due").default(false).notNull(),
    status: mysqlEnum("status", ["active", "inactive"]).default("active").notNull(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
}, (t) => ({
    nameIdx: uniqueIndex("uk_group_modules_restaurant_name").on(t.restaurantId, t.groupName),
    restaurantFk: foreignKey({ name: "fk_group_modules_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
}));

/** Money received from a platform. The matching balance change is in financial_transactions. */
export const groupModulePayments = mysqlTable("group_module_payments", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    groupModuleId: char("group_module_id", { length: 36 }).notNull(),
    financialAccountId: char("financial_account_id", { length: 36 }).notNull(),
    amount: decimal("amount", { precision: 10, scale: 2 }).notNull(),
    reference: varchar("reference", { length: 150 }),
    note: varchar("note", { length: 500 }),
    createdBy: char("created_by", { length: 36 }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => ({
    groupIdx: index("idx_group_module_payments_group").on(t.groupModuleId, t.createdAt),
    restaurantFk: foreignKey({ name: "fk_group_payments_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
    groupFk: foreignKey({ name: "fk_group_payments_group", columns: [t.groupModuleId], foreignColumns: [groupModules.id] }),
    accountFk: foreignKey({ name: "fk_group_payments_account", columns: [t.financialAccountId], foreignColumns: [FinancialAccounts.id] }),
}));

export type GroupModule = typeof groupModules.$inferSelect;
