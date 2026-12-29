import { mysqlTable, varchar, char, int, decimal, timestamp, mysqlEnum, index, uniqueIndex, foreignKey } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { restaurants } from "./restaurants";
import { branches } from "./branches";
import { shifts } from "./shifts";
import { cashiers } from "./cashier";
import { cashierMen } from "./cashierMan";
import { FinancialAccounts } from "./FinancialAccount";

/** One row per cashier per worked shift. Many cashiers can work the same shift. */
export const cashierShifts = mysqlTable("cashier_shifts", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    branchId: char("branch_id", { length: 36 }).notNull(),
    shiftId: char("shift_id", { length: 36 }),
    // Name and end time are copied, so editing the shift later doesn't change what was worked
    shiftName: varchar("shift_name", { length: 255 }).notNull(),
    cashierManId: char("cashier_man_id", { length: 36 }).notNull(),
    status: mysqlEnum("status", ["open", "closed"]).notNull().default("open"),
    // = cashierManId while open, NULL when closed. Unique: one open shift per cashier
    openCashierManId: char("open_cashier_man_id", { length: 36 }),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    expectedEndAt: timestamp("expected_end_at"),
    // shift.ended is sent once
    endNotifiedAt: timestamp("end_notified_at"),
    // The cashier chose to keep working after the end time (overtime)
    continuedAt: timestamp("continued_at"),
    endedAt: timestamp("ended_at"),
}, (t) => ({
    restaurantFk: foreignKey({ name: "fk_cashier_shifts_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
    branchFk: foreignKey({ name: "fk_cashier_shifts_branch", columns: [t.branchId], foreignColumns: [branches.id] }),
    shiftFk: foreignKey({ name: "fk_cashier_shifts_shift", columns: [t.shiftId], foreignColumns: [shifts.id] }).onDelete("set null"),
    cashierManFk: foreignKey({ name: "fk_cashier_shifts_cashier_man", columns: [t.cashierManId], foreignColumns: [cashierMen.id] }),
    openIdx: uniqueIndex("uk_cashier_shifts_open").on(t.openCashierManId),
    endIdx: index("idx_cashier_shifts_end").on(t.status, t.expectedEndAt),
    branchIdx: index("idx_cashier_shifts_branch").on(t.branchId, t.startedAt),
}));

/** One closed run of a whole shift (Morning of 27 Dec). Written by the admin after every cashier closed theirs. */
export const shiftClosings = mysqlTable("shift_closings", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    branchId: char("branch_id", { length: 36 }).notNull(),
    shiftId: char("shift_id", { length: 36 }),
    shiftName: varchar("shift_name", { length: 255 }).notNull(),
    // End time of the run, tells one day's run from another
    endAt: timestamp("end_at").notNull(),
    closedBy: char("closed_by", { length: 36 }),
    closedAt: timestamp("closed_at").notNull().defaultNow(),
}, (t) => ({
    restaurantFk: foreignKey({ name: "fk_shift_closings_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
    branchFk: foreignKey({ name: "fk_shift_closings_branch", columns: [t.branchId], foreignColumns: [branches.id] }),
    shiftFk: foreignKey({ name: "fk_shift_closings_shift", columns: [t.shiftId], foreignColumns: [shifts.id] }).onDelete("set null"),
    runIdx: uniqueIndex("uk_shift_closings_run").on(t.shiftId, t.endAt),
}));

/** One cashier on one POS drawer, with its own cash count. */
export const posSessions = mysqlTable("pos_sessions", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 }).notNull(),
    branchId: char("branch_id", { length: 36 }).notNull(),
    // 1, 2, 3... inside the branch. Shown as S-0001
    number: int("number").notNull(),
    cashierShiftId: char("cashier_shift_id", { length: 36 }).notNull(),
    cashierManId: char("cashier_man_id", { length: 36 }).notNull(),
    // The POS (cashiers)
    cashierId: char("cashier_id", { length: 36 }).notNull(),
    financialAccountId: char("financial_account_id", { length: 36 }).notNull(),
    status: mysqlEnum("status", ["open", "closed"]).notNull().default("open"),
    // = cashierId while open, NULL when closed. Unique: one open session per POS
    openCashierId: char("open_cashier_id", { length: 36 }),
    openingCash: decimal("opening_cash", { precision: 10, scale: 2 }).notNull(),
    // Counted at opening minus what the account held
    openingDifference: decimal("opening_difference", { precision: 10, scale: 2 }).notNull().default("0.00"),
    expectedCash: decimal("expected_cash", { precision: 10, scale: 2 }),
    countedCash: decimal("counted_cash", { precision: 10, scale: 2 }),
    difference: decimal("difference", { precision: 10, scale: 2 }),
    note: varchar("note", { length: 500 }),
    openedAt: timestamp("opened_at").notNull().defaultNow(),
    closedAt: timestamp("closed_at"),
}, (t) => ({
    restaurantFk: foreignKey({ name: "fk_pos_sessions_restaurant", columns: [t.restaurantId], foreignColumns: [restaurants.id] }),
    branchFk: foreignKey({ name: "fk_pos_sessions_branch", columns: [t.branchId], foreignColumns: [branches.id] }),
    shiftFk: foreignKey({ name: "fk_pos_sessions_shift", columns: [t.cashierShiftId], foreignColumns: [cashierShifts.id] }),
    cashierManFk: foreignKey({ name: "fk_pos_sessions_cashier_man", columns: [t.cashierManId], foreignColumns: [cashierMen.id] }),
    posFk: foreignKey({ name: "fk_pos_sessions_pos", columns: [t.cashierId], foreignColumns: [cashiers.id] }),
    accountFk: foreignKey({ name: "fk_pos_sessions_account", columns: [t.financialAccountId], foreignColumns: [FinancialAccounts.id] }),
    openIdx: uniqueIndex("uk_pos_sessions_open").on(t.openCashierId),
    numberIdx: uniqueIndex("uk_pos_sessions_number").on(t.branchId, t.number),
    shiftIdx: index("idx_pos_sessions_shift").on(t.cashierShiftId),
}));

export type CashierShift = typeof cashierShifts.$inferSelect;
export type PosSession = typeof posSessions.$inferSelect;
