
import { Request, Response } from "express";
import { db } from "../../models/connection";
import { branches, cashierMen, restaurants, restrauntadmin, rolesadmin, restaurantSchedules } from "../../models/schema";
import { eq, and, ne } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { UnauthorizedError } from "../../Errors";
import bcrypt from "bcrypt";
import { generateRestaurantAdminToken } from "../../utils/jwt";
import { findOpenShift, listOpenSessions, presentShift } from "../../helpers/posSession.helper";
import { findCashierByIdentifier } from "../../helpers/cashierIdentity.helper";
import { parseJsonArray } from "../../helpers/localization.helper";
import { getCashier } from "../../middlewares/cashierAuth";
import { closeOpenShift, withShiftReport } from "./shifts";

/** Cashiers created from /cashier-men. The shift is not started here. */
const loginCashierMan = async (res: Response, cashier: typeof cashierMen.$inferSelect, fcmToken?: string | null) => {
    if (!cashier.status) {
        throw new UnauthorizedError("Your account is deactivated. Please contact support.");
    }
    const [[restaurant], [branch]] = await Promise.all([
        db.select({ name: restaurants.name, status: restaurants.status }).from(restaurants)
            .where(eq(restaurants.id, cashier.restaurantId)).limit(1),
        db.select({ name: branches.name, nameAr: branches.nameAr, nameFr: branches.nameFr }).from(branches)
            .where(eq(branches.id, cashier.branchId)).limit(1),
    ]);
    if (!restaurant || restaurant.status === "inactive") {
        throw new UnauthorizedError("The restaurant business is currently suspended.");
    }

    if (fcmToken !== undefined) {
        const token = fcmToken?.trim() || null;
        // الجهاز الواحد يستقبل إشعارات آخر كاشير سجل دخول عليه فقط
        if (token) {
            await db.update(cashierMen).set({ fcmToken: null })
                .where(and(eq(cashierMen.fcmToken, token), ne(cashierMen.id, cashier.id)));
        }
        await db.update(cashierMen).set({ fcmToken: token }).where(eq(cashierMen.id, cashier.id));
    }

    const openShift = await findOpenShift(db, cashier.id);
    const name = cashier.name || cashier.userName;
    return SuccessResponse(res, {
        message: "Cashier logged in successfully",
        token: generateRestaurantAdminToken({
            id: cashier.id, name, type: "cashier", restaurantId: cashier.restaurantId, branchId: cashier.branchId,
        }),
        user: {
            id: cashier.id,
            name,
            userName: cashier.userName,
            phone: cashier.phone,
            email: cashier.email,
            image: cashier.image,
            type: "cashier",
            permissions: parseJsonArray(cashier.roles),
        },
        restaurant: { restaurantId: cashier.restaurantId, name: restaurant.name },
        branch: { branchId: cashier.branchId, ...branch },
        shift: openShift ? presentShift(openShift) : null,
    }, 200);
};

// POST /api/pos/auth/login  { identifier: phone | userName | email, password, fcmToken? }
export async function login_cashier(req: Request, res: Response) {
    const { identifier, password, fcmToken } = req.body;

    const cashier = await findCashierByIdentifier(identifier);
    if (cashier && await bcrypt.compare(password, cashier.password)) {
        return loginCashierMan(res, cashier, fcmToken);
    }

    // الحسابات القديمة من نوع cashier في restrauntadmin تدخل بالإيميل كما كانت

    // ====================================================
    // 1. البحث في جدول الحسابات الموحد (restrauntadmin)
    // ====================================================
    const [user] = await db
        .select()
        .from(restrauntadmin)
        .where(and(eq(restrauntadmin.email, identifier.toLowerCase()),
        eq(restrauntadmin.type, "cashier")))
        .limit(1);

    // إذا لم يتم العثور على الحساب
    if (!user) {
        throw new UnauthorizedError("Invalid Credentials");
    }

    // 2. التحقق من صحة كلمة المرور
    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
        throw new UnauthorizedError("Invalid Credentials");
    }

    // 3. التحقق من حالة حساب المستخدم نفسه
    if (user.status === "inactive") {
        throw new UnauthorizedError("Your account is deactivated. Please contact support.");
    }

    // 4. التحقق من حالة المطعم وجلب اسمه
    let restaurantName: string | null = null;
    if (user.restaurantId) {
        const [restaurant] = await db
            .select({ status: restaurants.status, name: restaurants.name })
            .from(restaurants)
            .where(eq(restaurants.id, user.restaurantId))
            .limit(1);

        if (restaurant) {
            if (restaurant.status === "inactive") {
                throw new UnauthorizedError("The restaurant business is currently suspended.");
            }
            restaurantName = restaurant.name as string;
        }
    }

    // 🌐 4.5 جلب أسماء الفرع باللغات المختلفة
    let branchName: string | null = null;
    let branchNameAr: string | null = null;
    let branchNameFr: string | null = null;

    if (user.branchId) {
        const [branch] = await db
            .select({
                name: branches.name,
                nameAr: branches.nameAr,
                nameFr: branches.nameFr,
            })
            .from(branches)
            .where(eq(branches.id, user.branchId))
            .limit(1);

        if (branch) {
            branchName = branch.name as string;
            branchNameAr = branch.nameAr as string | null;
            branchNameFr = branch.nameFr as string | null;
        }
    }

    // 5. جلب الـ Role إذا كان المستخدم موظفاً وله دور محدد
    let role = null;
    if (user.roleId) {
        const [roleResult] = await db
            .select()
            .from(rolesadmin)
            .where(eq(rolesadmin.id, user.roleId))
            .limit(1);
        role = roleResult;
    }

    // 5.5 جلب جدول مواعيد المطعم (Restaurant Schedules)
    let schedules: any[] = [];
    if (user.restaurantId) {
        schedules = await db
            .select()
            .from(restaurantSchedules)
            .where(eq(restaurantSchedules.restaurantId, user.restaurantId));
    }

    // 5.6 تحديث الـ FCM Token في جدول الأدمن والمطعم في حال تم إرساله عند تسجيل الدخول
    let currentFcmToken = user.fcmToken;
    if (fcmToken !== undefined) {
        const tokenToSave = fcmToken && String(fcmToken).trim() !== "" ? String(fcmToken).trim() : null;
        await db
            .update(restrauntadmin)
            .set({ fcmToken: tokenToSave })
            .where(eq(restrauntadmin.id, user.id));
    }

    // 6. تجهيز الـ Token Payload الديناميكي
    const tokenPayload = {
        id: user.id,
        restaurantId: user.restaurantId,
        name: user.name,
        restaurantName,
        branchId: user.branchId,
        branchName,
        branchNameAr,
        branchNameFr,
        type: user.type, // "owner" | "branch_manager" | "staff"
    };

    const token = generateRestaurantAdminToken(tokenPayload);

    // 7. صياغة الاستجابة الموحدة لتناسب الـ Frontend
    return SuccessResponse(res, {
        message: `Cashier logged in successfully`,
        token,
        admin: {
            id: user.id,
            name: user.name,
            email: user.email,
            phoneNumber: user.phoneNumber,
            roleId: user.roleId,
            permissions: user.permissions || [],
            status: user.status,
            type: user.type,
            restaurantId: user.restaurantId,
            restaurantName,
            branchId: user.branchId,
            branchName,
            branchNameAr,
            branchNameFr,
            fcmToken: currentFcmToken
        },
        schedules
    }, 200);
}

// POST /auth/logout — يقفل الوردية المفتوحة إن وجدت
export const logoutCashier = async (_req: Request, res: Response) => {
    const cashier = getCashier(res);
    const shift = await db.transaction(async (tx) => {
        const closed = await closeOpenShift(tx, cashier.id);
        await tx.update(cashierMen).set({ fcmToken: null }).where(eq(cashierMen.id, cashier.id));
        return closed;
    });
    return SuccessResponse(res, { message: shift ? "Logged out, shift closed" : "Logged out", data: { shift: shift && await withShiftReport(cashier, shift) } });
};

// GET /auth/profile
export const getCashierProfile = async (_req: Request, res: Response) => {
    const cashier = getCashier(res);
    const [[restaurant], [branch], shift, openSessions] = await Promise.all([
        db.select({ name: restaurants.name }).from(restaurants).where(eq(restaurants.id, cashier.restaurantId)).limit(1),
        db.select({ name: branches.name, nameAr: branches.nameAr, nameFr: branches.nameFr }).from(branches)
            .where(eq(branches.id, cashier.branchId)).limit(1),
        findOpenShift(db, cashier.id),
        listOpenSessions(db, cashier.id),
    ]);
    return SuccessResponse(res, {
        message: "Profile fetched successfully",
        data: {
            user: {
                id: cashier.id, name: cashier.name || cashier.userName, userName: cashier.userName,
                phone: cashier.phone, email: cashier.email, image: cashier.image,
                type: "cashier", permissions: parseJsonArray(cashier.roles),
            },
            restaurant: { restaurantId: cashier.restaurantId, name: restaurant?.name },
            branch: { branchId: cashier.branchId, ...branch },
            shift: shift ? presentShift(shift) : null,
            openSessions,
        },
    });
};
