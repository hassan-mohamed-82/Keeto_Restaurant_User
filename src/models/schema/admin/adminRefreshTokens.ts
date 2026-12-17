import { mysqlTable, char, datetime, mysqlEnum, uniqueIndex, index } from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import { restrauntadmin } from "./restrauntadmin";

// datetime (not timestamp): drizzle writes UTC, and the DB session timezone must not shift it
export const adminRefreshTokens = mysqlTable("admin_refresh_tokens", {
    id: char("id", { length: 36 }).primaryKey().default(sql`(UUID())`),
    adminId: char("admin_id", { length: 36 })
        .references(() => restrauntadmin.id, { onDelete: "cascade" }).notNull(),
    // One login = one family; every rotation stays in the same family
    familyId: char("family_id", { length: 36 }).notNull(),
    // SHA-256 of the refresh token; the raw token is never stored
    tokenHash: char("token_hash", { length: 64 }).notNull(),
    // SHA-256 of the admin's password hash at login: any password change ends the session
    passwordFingerprint: char("password_fingerprint", { length: 64 }).notNull(),
    deviceType: mysqlEnum("device_type", ["web", "android", "ios"]).notNull(),
    expiresAt: datetime("expires_at").notNull(),
    rotatedAt: datetime("rotated_at"),
    revokedAt: datetime("revoked_at"),
}, (t) => ({
    uniqHash: uniqueIndex("unique_admin_refresh_token_hash").on(t.tokenHash),
    adminIdx: index("idx_admin_refresh_tokens_admin").on(t.adminId),
    familyIdx: index("idx_admin_refresh_tokens_family").on(t.familyId),
}));
