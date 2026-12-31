import {
    mysqlTable,
    varchar,
    char,
    timestamp,
    boolean,
    int,
    mysqlEnum,
} from "drizzle-orm/mysql-core";
import { sql, relations } from "drizzle-orm";
import { restaurants } from "./restaurants";
import { halls } from "./hall";
import { TABLE_SHAPES } from "../../../types/hallLayout";

export const hallTables = mysqlTable("hall_tables", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    restaurantId: char("restaurant_id", { length: 36 })
        .references(() => restaurants.id, { onDelete: "cascade" })
        .notNull(),
    hallId: char("hall_id", { length: 36 })
        .references(() => halls.id, { onDelete: "cascade" })
        .notNull(),
    tblNumber: varchar("tbl_number", { length: 50 }).notNull(),
    capacity: int("capacity").default(1).notNull(),
    qr: varchar("qr", { length: 500 }).notNull(),
    occupied: boolean("occupied").default(false).notNull(),
    status: boolean("status").default(true).notNull(),
    // Place on the drawing of the hall. NULL = not placed yet
    shape: mysqlEnum("shape", TABLE_SHAPES).default("square").notNull(),
    posX: int("pos_x"),
    posY: int("pos_y"),
    width: int("width"),
    height: int("height"),
    rotation: int("rotation").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow(),
    updatedAt: timestamp("updated_at").defaultNow().onUpdateNow(),
});

export const hallTablesRelations = relations(hallTables, ({ one }) => ({
    restaurant: one(restaurants, {
        fields: [hallTables.restaurantId],
        references: [restaurants.id],
    }),
    hall: one(halls, {
        fields: [hallTables.hallId],
        references: [halls.id],
    }),
}));

export type HallTable = typeof hallTables.$inferSelect;
export type NewHallTable = typeof hallTables.$inferInsert;
