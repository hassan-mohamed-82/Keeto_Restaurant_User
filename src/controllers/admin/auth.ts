import { Request, Response } from "express";
import { db } from "../../models/connection";
import { branches, restaurants, restrauntadmin, restaurantSchedules } from "../../models/schema";
import { role_restaurant } from "../../models/schema/admin/role_restaurant";
import { eq, inArray, and } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { UnauthorizedError } from "../../Errors";
import bcrypt from "bcrypt";
import { generateRestaurantAdminToken, adminAccessTokenExpiry } from "../../utils/jwt";
import { registerAdminToken, removeAdminToken, parseDeviceType } from "../../utils/adminTokens";
import {
    issueRefreshToken,
    findUsableRefreshToken,
    rotateRefreshToken,
    revokeSession,
} from "../../utils/adminRefreshTokens";

const ADMIN_PANEL_TYPES = ["owner", "subadmin", "branch_manager", "staff"] as const;

export async function login(req: Request, res: Response) {
    const { email, password, fcmToken, deviceType } = req.body;

    if (!email || !password) {
        throw new BadRequest("Email and password are required");
    }

    // 1. البحث في جدول الحسابات الموحد
    const [user] = await db
        .select()
        .from(restrauntadmin)
        .where(and(
            eq(restrauntadmin.email, email.trim().toLowerCase()),
            inArray(restrauntadmin.type, [...ADMIN_PANEL_TYPES])
        ))
        .limit(1);

    if (!user) {
        throw new UnauthorizedError("Invalid Credentials");
    }

    // 2. كلمة المرور
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
        throw new UnauthorizedError("Invalid Credentials");
    }

    // 3. حالة الحساب
    if (user.status === "inactive") {
        throw new UnauthorizedError("Your account is deactivated. Please contact support.");
    }

    // 4. حالة المطعم واسمه
    let restaurantName: string | null = null;
    let restaurantNameAr: string | null = null;
    let restaurantNameFr: string | null = null;
    let restaurantLogo: string | null = null;

    if (user.restaurantId) {
        const [restaurant] = await db
            .select({
                status: restaurants.status,
                name: restaurants.name,
                nameAr: restaurants.nameAr,
                nameFr: restaurants.nameFr,
                logo: restaurants.logo,
            })
            .from(restaurants)
            .where(eq(restaurants.id, user.restaurantId))
            .limit(1);

        if (restaurant) {
            if (restaurant.status === "inactive") {
                throw new UnauthorizedError("The restaurant business is currently suspended.");
            }
            restaurantName = restaurant.name as string;
            restaurantNameAr = restaurant.nameAr as string | null;
            restaurantNameFr = restaurant.nameFr as string | null;
            restaurantLogo = restaurant.logo as string | null;
        }
    }

    // 4.5 أسماء الفرع
    let branchName: string | null = null;
    let branchNameAr: string | null = null;
    let branchNameFr: string | null = null;

    if (user.branchId) {
        const [branch] = await db
            .select({ name: branches.name, nameAr: branches.nameAr, nameFr: branches.nameFr })
            .from(branches)
            .where(eq(branches.id, user.branchId))
            .limit(1);

        if (branch) {
            branchName = branch.name as string;
            branchNameAr = branch.nameAr as string | null;
            branchNameFr = branch.nameFr as string | null;
        }
    }

    // 5. الـ Role
    let role = null;
    if (user.roleId) {
        const [roleResult] = await db
            .select()
            .from(role_restaurant)
            .where(eq(role_restaurant.id, user.roleId))
            .limit(1);
        role = roleResult ?? null;
    }

    // 5.5 مواعيد المطعم
    let schedules: any[] = [];
    if (user.restaurantId) {
        schedules = await db
            .select()
            .from(restaurantSchedules)
            .where(eq(restaurantSchedules.restaurantId, user.restaurantId));
    }

    // 5.6 تسجيل توكن الجهاز (الأدمن يقدر يفتح من iOS وAndroid معاً)
    const tokenToSave = fcmToken && String(fcmToken).trim() !== "" ? String(fcmToken).trim() : null;

    if (tokenToSave) {
        const devType = parseDeviceType(deviceType) || "web";
        await registerAdminToken(user.id, tokenToSave, devType);
    }

    const currentFcmToken = tokenToSave;

    // 6. Token Payload
    const tokenPayload = {
        id: user.id,
        restaurantId: user.restaurantId,
        name: user.name,
        restaurantName,
        restaurantNameAr,
        restaurantNameFr,
        restaurantLogo,
        branchId: user.branchId,
        branchName,
        branchNameAr,
        branchNameFr,
        type: user.type,
    };

    const token = generateRestaurantAdminToken(tokenPayload, adminAccessTokenExpiry());
    const refreshToken = await issueRefreshToken(user, parseDeviceType(deviceType) || "web");

    // 7. الصلاحيات
    let resolvedPermissions: any[];

    if (user.type === "owner") {
        resolvedPermissions = [];
    } else {
        const parsePerms = (p: any): any[] => {
            if (!p) return [];
            if (Array.isArray(p)) return p;
            if (typeof p === "string") {
                try {
                    const parsed = JSON.parse(p);
                    return Array.isArray(parsed) ? parsed : [];
                } catch {
                    return [];
                }
            }
            return [];
        };

        const effectivePermissions: any[] = [
            ...(role && (role as any).permissions ? parsePerms((role as any).permissions) : []),
            ...(user.permissions ? parsePerms(user.permissions) : [])
        ];

        const mergedPermissionsMap = new Map<string, Set<string>>();
        for (const perm of effectivePermissions) {
            if (!perm?.module) continue;
            if (!mergedPermissionsMap.has(perm.module)) {
                mergedPermissionsMap.set(perm.module, new Set());
            }
            for (const act of perm.actions ?? []) {
                const actionName = typeof act === "string" ? act : act?.action;
                if (actionName) mergedPermissionsMap.get(perm.module)!.add(actionName);
            }
        }
        resolvedPermissions = Array.from(mergedPermissionsMap.entries()).map(([module, actions]) => ({
            module,
            actions: Array.from(actions),
        }));
    }

    return SuccessResponse(res, {
        message: `${user.type === "owner" ? "Owner" : "Staff"} logged in successfully`,
        token,
        refreshToken,
        admin: {
            id: user.id,
            name: user.name,
            email: user.email,
            phoneNumber: user.phoneNumber,
            roleId: user.roleId,
            permissions: resolvedPermissions,
            status: user.status,
            type: user.type,
            restaurantId: user.restaurantId,
            restaurantName,
            restaurantNameAr,
            restaurantNameFr,
            restaurantLogo,
            branchId: user.branchId,
            branchName,
            branchNameAr,
            branchNameFr,
            fcmToken: currentFcmToken
        },
        schedules
    }, 200);
}

// ==========================================
// Refresh: بيبدل الـ refresh token بزوج جديد (access + refresh)
// ==========================================
export async function refresh(req: Request, res: Response) {
    const stored = await findUsableRefreshToken(req.body?.refreshToken);

    // Re-read the account so a new role, branch or status applies immediately
    const [row] = await db
        .select({ user: restrauntadmin, restaurantStatus: restaurants.status })
        .from(restrauntadmin)
        .leftJoin(restaurants, eq(restaurants.id, restrauntadmin.restaurantId))
        .where(and(
            eq(restrauntadmin.id, stored.adminId),
            inArray(restrauntadmin.type, [...ADMIN_PANEL_TYPES])
        ))
        .limit(1);

    if (!row || row.user.status === "inactive") {
        throw new UnauthorizedError("Your account is deactivated. Please contact support.", { code: "ACCOUNT_INACTIVE" });
    }
    if (row.restaurantStatus === "inactive") {
        throw new UnauthorizedError("The restaurant business is currently suspended.", { code: "RESTAURANT_INACTIVE" });
    }

    const refreshToken = await rotateRefreshToken(stored, row.user);
    const token = generateRestaurantAdminToken(row.user, adminAccessTokenExpiry());

    return SuccessResponse(res, { message: "Token refreshed successfully", token, refreshToken });
}

// ==========================================
// Admin Logout: يمسح توكن الجهاز ده بس (لو deviceType اتبعت)
// ==========================================
export async function logout(req: Request | any, res: Response) {
    if (!req.user?.id) {
        throw new UnauthorizedError("Unauthenticated");
    }

    const deviceType = parseDeviceType(req.body?.deviceType);
    await removeAdminToken(req.user.id, deviceType);
    await revokeSession(req.user.id, req.body?.refreshToken, deviceType);

    return SuccessResponse(res, {
        message: "Logged out successfully and FCM token dissociated",
    });
}