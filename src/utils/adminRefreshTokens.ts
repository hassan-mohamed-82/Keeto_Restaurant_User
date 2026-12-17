import crypto from "crypto";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import { adminRefreshTokens } from "../models/schema";
import { UnauthorizedError } from "../Errors";
import { DeviceType } from "./adminTokens";

const DAY_MS = 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * DAY_MS;
// Two tabs may refresh with the same token at the same moment
const ROTATION_GRACE_MS = 30 * 1000;
// Rotated tokens are kept this long to detect reuse, then pruned
const ROTATED_RETENTION_MS = DAY_MS;

const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

const invalidRefreshToken = () =>
    new UnauthorizedError("Session expired, please log in again", { code: "REFRESH_TOKEN_INVALID" });

type RefreshTokenRow = typeof adminRefreshTokens.$inferSelect;

export async function issueRefreshToken(
    admin: { id: string; password: string },
    deviceType: DeviceType,
    familyId: string = uuidv4()
): Promise<string> {
    const token = crypto.randomBytes(48).toString("base64url");

    await db.insert(adminRefreshTokens).values({
        id: uuidv4(),
        adminId: admin.id,
        familyId,
        tokenHash: sha256(token),
        passwordFingerprint: sha256(admin.password),
        deviceType,
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    });

    return token;
}

// Returns the stored row if the token may be used, otherwise throws 401
export async function findUsableRefreshToken(token: unknown): Promise<RefreshTokenRow> {
    // 401 (not 400) so sessions from before this feature are sent to login too
    if (typeof token !== "string" || !token) throw invalidRefreshToken();

    const [row] = await db
        .select()
        .from(adminRefreshTokens)
        .where(eq(adminRefreshTokens.tokenHash, sha256(token)))
        .limit(1);

    if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) throw invalidRefreshToken();

    if (row.rotatedAt && Date.now() - row.rotatedAt.getTime() > ROTATION_GRACE_MS) {
        // An already replaced token came back: treat it as stolen and end the whole session
        await revokeFamily(row.familyId);
        throw invalidRefreshToken();
    }

    return row;
}

export async function rotateRefreshToken(
    row: RefreshTokenRow,
    admin: { id: string; password: string }
): Promise<string> {
    if (row.passwordFingerprint !== sha256(admin.password)) {
        await revokeFamily(row.familyId);
        throw invalidRefreshToken();
    }

    const token = await issueRefreshToken(admin, row.deviceType, row.familyId);
    const now = Date.now();

    // Keep the first rotation time, so reuse inside the grace period cannot extend it
    await db.update(adminRefreshTokens)
        .set({ rotatedAt: new Date(now) })
        .where(and(eq(adminRefreshTokens.id, row.id), isNull(adminRefreshTokens.rotatedAt)));

    await db.delete(adminRefreshTokens).where(and(
        eq(adminRefreshTokens.adminId, admin.id),
        or(
            lt(adminRefreshTokens.expiresAt, new Date(now)),
            lt(adminRefreshTokens.rotatedAt, new Date(now - ROTATED_RETENTION_MS)),
        ),
    ));

    return token;
}

async function revokeFamily(familyId: string) {
    await db.update(adminRefreshTokens)
        .set({ revokedAt: new Date() })
        .where(eq(adminRefreshTokens.familyId, familyId));
}

export async function revokeAllRefreshTokens(adminId: string, deviceType?: DeviceType | null) {
    await db.update(adminRefreshTokens)
        .set({ revokedAt: new Date() })
        .where(deviceType
            ? and(eq(adminRefreshTokens.adminId, adminId), eq(adminRefreshTokens.deviceType, deviceType))
            : eq(adminRefreshTokens.adminId, adminId));
}

// Logout: ends only the session this token belongs to.
// Without a token, falls back to deviceType / all devices, same as removeAdminToken.
export async function revokeSession(adminId: string, token: unknown, deviceType?: DeviceType | null) {
    if (typeof token !== "string" || !token) {
        await revokeAllRefreshTokens(adminId, deviceType);
        return;
    }

    const [row] = await db
        .select({ familyId: adminRefreshTokens.familyId })
        .from(adminRefreshTokens)
        .where(and(
            eq(adminRefreshTokens.tokenHash, sha256(token)),
            eq(adminRefreshTokens.adminId, adminId),
        ))
        .limit(1);

    if (row) await revokeFamily(row.familyId);
}
