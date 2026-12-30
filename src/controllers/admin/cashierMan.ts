import { Request, Response } from "express";
import { db } from "../../models/connection";
import { cashierMen, cashierShifts, branches, cashiers } from "../../models/schema";
import { eq, and, desc, count, or, like, ne } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, ConflictError, NotFound } from "../../Errors";
import { assertEmail, assertPhone, assertUserName, isUserNameTaken, normalizePhone } from "../../helpers/cashierIdentity.helper";
import { randomInt } from "crypto";
import { v4 as uuidv4 } from "uuid";
import bcrypt from "bcrypt";
import { saveBase64Image, handleImageUpdate, deleteImage } from "../../utils/handleImages";
import { extractLang, getLocalizedName, parseJsonArray } from "../../helpers/localization.helper";
import { ALLOWED_REPORT_PERMISSIONS } from "../../validation/pos/cashierMan";
import { POS_PERMISSIONS } from "../../types/posPermissions";

// ==========================================
// Helpers
// ==========================================
/** "Ahmed Ali" -> "ahmed4821". Names without Latin letters become "cashier4821". */
const generateUserName = async (name?: string | null) => {
    const base = (name ?? "").trim().split(/\s+/)[0].toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) || "cashier";
    for (let digits = 4; digits <= 9; digits++) {
        const min = 10 ** (digits - 1);
        for (let attempt = 0; attempt < 5; attempt++) {
            const candidate = `${base}${randomInt(min, min * 10)}`;
            if (!(await isUserNameTaken(candidate))) return candidate;
        }
    }
    throw new ConflictError("Could not generate a user name, try again");
};

// ==========================================
// 1. Create CashierMan
// ==========================================
export const createCashierMan = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const {
        name,
        user_name,
        phone,
        email,
        password,
        branch_id,
        branchId,
        my_id,
        myId,
        image,
        roles,
        report_perimission,
        status,
    } = req.body;

    const targetBranchId = branch_id || branchId;

    // 1. Validate Branch belongs to restaurant
    const [targetBranch] = await db
        .select()
        .from(branches)
        .where(and(eq(branches.id, targetBranchId), eq(branches.restaurantId, restaurantId)))
        .limit(1);

    if (!targetBranch) {
        throw new BadRequest("Invalid branch selected: branch not found or does not belong to your restaurant");
    }

    // 2. user_name: generated when not sent, unique across all restaurants
    const requestedUserName = user_name ? user_name.trim() : "";
    if (requestedUserName) await assertUserName(requestedUserName);
    if (email) await assertEmail(email);

    // 3. Phone: unique across all restaurants
    await assertPhone(phone);

    // 4. Hash password with bcrypt
    const hashedPassword = await bcrypt.hash(password, 10);

    // 5. Handle image if provided
    let savedImageUrl: string | null = null;
    if (image) {
        if (typeof image === "string" && image.startsWith("http")) {
            savedImageUrl = image;
        } else {
            savedImageUrl = await saveBase64Image(image, req, "cashiers");
        }
    }

    const parsedRoles = parseJsonArray(roles);
    const parsedPermissions = parseJsonArray(report_perimission);

    const rawMyId = my_id !== undefined ? my_id : myId;
    const finalMyId = rawMyId && typeof rawMyId === "string" && rawMyId.trim() !== "" ? rawMyId.trim() : null;

    const finalUserName = requestedUserName || await generateUserName(name);

    const id = uuidv4();
    await db.insert(cashierMen).values({
        id,
        restaurantId,
        branchId: targetBranchId,
        myId: finalMyId,
        name: name ? name.trim() : finalUserName,
        userName: finalUserName,
        phone: phone.trim(),
        email: email || null,
        password: hashedPassword,
        image: savedImageUrl,
        roles: parsedRoles,
        report_perimission: parsedPermissions,
        status: status !== undefined ? Boolean(status) : true,
    });

    const [created] = await db
        .select({
            id: cashierMen.id,
            restaurantId: cashierMen.restaurantId,
            branchId: cashierMen.branchId,
            my_id: cashierMen.myId,
            name: cashierMen.name,
            userName: cashierMen.userName,
            phone: cashierMen.phone,
            email: cashierMen.email,
            image: cashierMen.image,
            roles: cashierMen.roles,
            report_perimission: cashierMen.report_perimission,
            status: cashierMen.status,
            createdAt: cashierMen.createdAt,
            updatedAt: cashierMen.updatedAt,
        })
        .from(cashierMen)
        .where(eq(cashierMen.id, id))
        .limit(1);

    return SuccessResponse(
        res,
        {
            message: "Cashier created successfully",
            data: created,
        },
        201
    );
};

// ==========================================
// 2. Get All CashierMen (Paginated & Filtered)
// ==========================================
export const getAllCashierMen = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const params = { ...req.query, ...req.body };
    const { search, status, branch_id, branchId, my_id, myId, all } = params;

    const page = Math.max(1, parseInt(params.page as string) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(params.limit as string) || 10));
    const offset = (page - 1) * limit;

    const conditions = [eq(cashierMen.restaurantId, restaurantId)];

    const targetBranchId = branch_id || branchId;
    if (targetBranchId) {
        conditions.push(eq(cashierMen.branchId, targetBranchId));
    }

    const filterMyId = my_id || myId;
    if (filterMyId && typeof filterMyId === "string" && filterMyId.trim() !== "") {
        conditions.push(eq(cashierMen.myId, filterMyId.trim()));
    }

    if (status !== undefined && status !== "") {
        const boolStatus = status === true || status === "true" || status === 1 || status === "1";
        conditions.push(eq(cashierMen.status, boolStatus));
    }

    if (search && typeof search === "string" && search.trim() !== "") {
        const term = `%${search.trim()}%`;
        conditions.push(
            or(
                like(cashierMen.name, term),
                like(cashierMen.userName, term),
                like(cashierMen.phone, term),
                like(cashierMen.myId, term)
            ) as any
        );
    }

    const isAll = all === "true" || all === true;

    const [totalCountResult, rawCashiers] = await Promise.all([
        db
            .select({ count: count() })
            .from(cashierMen)
            .where(and(...conditions)),
        isAll
            ? db
                .select({
                    id: cashierMen.id,
                    restaurantId: cashierMen.restaurantId,
                    branchId: cashierMen.branchId,
                    cashierId: cashierMen.cashierId,
                    myId: cashierMen.myId,
                    cashierName: cashiers.name,
                    cashierArName: cashiers.ar_name,
                    name: cashierMen.name,
                    userName: cashierMen.userName,
                    phone: cashierMen.phone,
            email: cashierMen.email,
                    image: cashierMen.image,
                    roles: cashierMen.roles,
                    report_perimission: cashierMen.report_perimission,
                    status: cashierMen.status,
                    createdAt: cashierMen.createdAt,
                    updatedAt: cashierMen.updatedAt,
                    branchName: branches.name,
                    branchNameAr: branches.nameAr,
                    branchNameFr: branches.nameFr,
                    branchLat: branches.lat,
                    branchLng: branches.lng,
                })
                .from(cashierMen)
                .leftJoin(branches, eq(cashierMen.branchId, branches.id))
                .leftJoin(cashiers, eq(cashierMen.cashierId, cashiers.id))
                .where(and(...conditions))
                .orderBy(desc(cashierMen.createdAt))
            : db
                .select({
                    id: cashierMen.id,
                    restaurantId: cashierMen.restaurantId,
                    branchId: cashierMen.branchId,
                    cashierId: cashierMen.cashierId,
                    myId: cashierMen.myId,
                    cashierName: cashiers.name,
                    cashierArName: cashiers.ar_name,
                    name: cashierMen.name,
                    userName: cashierMen.userName,
                    phone: cashierMen.phone,
            email: cashierMen.email,
                    image: cashierMen.image,
                    roles: cashierMen.roles,
                    report_perimission: cashierMen.report_perimission,
                    status: cashierMen.status,
                    createdAt: cashierMen.createdAt,
                    updatedAt: cashierMen.updatedAt,
                    branchName: branches.name,
                    branchNameAr: branches.nameAr,
                    branchNameFr: branches.nameFr,
                    branchLat: branches.lat,
                    branchLng: branches.lng,
                })
                .from(cashierMen)
                .leftJoin(branches, eq(cashierMen.branchId, branches.id))
                .leftJoin(cashiers, eq(cashierMen.cashierId, cashiers.id))
                .where(and(...conditions))
                .orderBy(desc(cashierMen.createdAt))
                .limit(limit)
                .offset(offset),
    ]);

    const totalItems = Number(totalCountResult[0]?.count || 0);
    const totalPages = isAll ? 1 : Math.ceil(totalItems / limit);

    const formattedList = rawCashiers.map((item) => ({
        id: item.id,
        my_id: item.myId,
        name: item.name,
        user_name: item.userName,
        userName: item.userName,
        phone: item.phone,
        email: item.email,
        image: item.image,
        roles: parseJsonArray(item.roles),
        report_perimission: parseJsonArray(item.report_perimission),
        status: item.status,
        branch: item.branchId
            ? {
                id: item.branchId,
                name: getLocalizedName(
                    {
                        name: item.branchName || "",
                        nameAr: item.branchNameAr,
                        nameFr: item.branchNameFr,
                    },
                    lang
                ),
            }
            : null,
        cashier: item.cashierId
            ? {
                id: item.cashierId,
                name: lang === "ar" && item.cashierArName ? item.cashierArName : (item.cashierName || ""),
            }
            : null,
        map: item.branchLat && item.branchLng ? `https://maps.google.com/?q=${item.branchLat},${item.branchLng}` : null,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
    }));

    return SuccessResponse(res, {
        message: "Cashiers fetched successfully",
        data: formattedList,
        pagination: {
            page: isAll ? 1 : page,
            limit: isAll ? totalItems : limit,
            totalItems,
            totalPages,
        },
    });
};

// ==========================================
// 3. Get Branches & Report Permissions for Cashier
// ==========================================
export const getBranchesAndPermissionsForCashier = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);

    const activeBranches = await db
        .select({
            id: branches.id,
            name: branches.name,
            nameAr: branches.nameAr,
            nameFr: branches.nameFr,
        })
        .from(branches)
        .where(
            and(
                eq(branches.restaurantId, restaurantId),
                eq(branches.status, "active")
            )
        )
        .orderBy(desc(branches.createdAt));

    const formattedBranches = activeBranches.map((b) => ({
        id: b.id,
        name: getLocalizedName(b, lang),
    }));

    return SuccessResponse(res, {
        message: "Branches and report permissions fetched successfully",
        data: {
            branches: formattedBranches,
            report_perimission: [...ALLOWED_REPORT_PERMISSIONS],
        },
    });
};

// ==========================================
// 4. Get CashierMan By ID
// ==========================================
export const getCashierManById = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const { id } = req.params;

    const [row] = await db
        .select({
            id: cashierMen.id,
            restaurantId: cashierMen.restaurantId,
            branchId: cashierMen.branchId,
            cashierId: cashierMen.cashierId,
            myId: cashierMen.myId,
            name: cashierMen.name,
            userName: cashierMen.userName,
            phone: cashierMen.phone,
            email: cashierMen.email,
            image: cashierMen.image,
            roles: cashierMen.roles,
            report_perimission: cashierMen.report_perimission,
            status: cashierMen.status,
            createdAt: cashierMen.createdAt,
            updatedAt: cashierMen.updatedAt,
            branchName: branches.name,
            branchNameAr: branches.nameAr,
            branchNameFr: branches.nameFr,
            branchLat: branches.lat,
            branchLng: branches.lng,
        })
        .from(cashierMen)
        .leftJoin(branches, eq(cashierMen.branchId, branches.id))
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)))
        .limit(1);

    if (!row) {
        throw new NotFound("Cashier not found");
    }

    const result = {
        id: row.id,
        my_id: row.myId,
        name: row.name,
        user_name: row.userName,
        userName: row.userName,
        phone: row.phone,
        email: row.email,
        image: row.image,
        roles: parseJsonArray(row.roles),
        report_perimission: parseJsonArray(row.report_perimission),
        status: row.status,
        branch: row.branchId
            ? {
                id: row.branchId,
                name: getLocalizedName(
                    {
                        name: row.branchName || "",
                        nameAr: row.branchNameAr,
                        nameFr: row.branchNameFr,
                    },
                    lang
                ),
            }
            : null,
        map: row.branchLat && row.branchLng ? `https://maps.google.com/?q=${row.branchLat},${row.branchLng}` : null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };

    return SuccessResponse(res, {
        message: "Cashier fetched successfully",
        data: result,
    });
};

// ==========================================
// 5. Update CashierMan
// ==========================================
export const updateCashierMan = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const { id } = req.params;

    const [existing] = await db
        .select()
        .from(cashierMen)
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)))
        .limit(1);

    if (!existing) {
        throw new NotFound("Cashier not found");
    }

    const {
        name,
        user_name,
        phone,
        email,
        password,
        branch_id,
        branchId,
        my_id,
        myId,
        image,
        roles,
        report_perimission,
        status,
    } = req.body;

    const targetBranchId = branch_id || branchId;
    if (targetBranchId && targetBranchId !== existing.branchId) {
        const [targetBranch] = await db
            .select()
            .from(branches)
            .where(and(eq(branches.id, targetBranchId), eq(branches.restaurantId, restaurantId)))
            .limit(1);

        if (!targetBranch) {
            throw new BadRequest("Invalid branch selected: branch not found or does not belong to your restaurant");
        }
    }

    // Check user_name uniqueness if changed
    if (user_name && user_name.trim() !== existing.userName) {
        await assertUserName(user_name.trim(), id);
    }

    if (email && email !== existing.email) await assertEmail(email, id);

    // Check phone uniqueness if changed
    if (phone && phone !== normalizePhone(existing.phone)) await assertPhone(phone, id);

    const updateData: Partial<typeof cashierMen.$inferInsert> = {};
    if (name !== undefined) updateData.name = name.trim();
    if (user_name !== undefined) updateData.userName = user_name.trim();
    if (phone !== undefined) updateData.phone = phone.trim();
    if (email !== undefined) updateData.email = email || null;
    if (targetBranchId !== undefined) updateData.branchId = targetBranchId;
    if (roles !== undefined) updateData.roles = parseJsonArray(roles);
    if (report_perimission !== undefined) updateData.report_perimission = parseJsonArray(report_perimission);
    if (status !== undefined) updateData.status = Boolean(status);

    if (my_id !== undefined || myId !== undefined) {
        const rawMyId = my_id !== undefined ? my_id : myId;
        updateData.myId = rawMyId && typeof rawMyId === "string" && rawMyId.trim() !== "" ? rawMyId.trim() : null;
    }

    // Hash password if provided
    if (password && typeof password === "string" && password.trim() !== "") {
        updateData.password = await bcrypt.hash(password, 10);
    }

    // Handle image update (deletes old image if new one provided)
    if (image !== undefined) {
        const updatedImage = await handleImageUpdate(req, existing.image, image, "cashiers");
        updateData.image = updatedImage;
    }

    if (Object.keys(updateData).length > 0) {
        await db
            .update(cashierMen)
            .set(updateData)
            .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)));
    }

    const [updated] = await db
        .select({
            id: cashierMen.id,
            restaurantId: cashierMen.restaurantId,
            branchId: cashierMen.branchId,
            my_id: cashierMen.myId,
            name: cashierMen.name,
            userName: cashierMen.userName,
            phone: cashierMen.phone,
            email: cashierMen.email,
            image: cashierMen.image,
            roles: cashierMen.roles,
            report_perimission: cashierMen.report_perimission,
            status: cashierMen.status,
            createdAt: cashierMen.createdAt,
            updatedAt: cashierMen.updatedAt,
        })
        .from(cashierMen)
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)))
        .limit(1);

    return SuccessResponse(res, {
        message: "Cashier updated successfully",
        data: updated,
    });
};

// ==========================================
// 6. Delete CashierMan (Deletes image file first)
// ==========================================
export const deleteCashierMan = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const { id } = req.params;

    const [existing] = await db
        .select()
        .from(cashierMen)
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)))
        .limit(1);

    if (!existing) {
        throw new NotFound("Cashier not found");
    }

    const [worked] = await db.select({ id: cashierShifts.id }).from(cashierShifts)
        .where(eq(cashierShifts.cashierManId, id)).limit(1);
    if (worked) {
        throw new ConflictError("This cashier has worked shifts and can't be deleted. Deactivate the account instead", {
            reason: "CASHIER_HAS_SHIFTS",
        });
    }

    // Delete image file first before removing database record
    if (existing.image) {
        await deleteImage(existing.image);
    }

    await db
        .delete(cashierMen)
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)));

    return SuccessResponse(res, {
        message: "Cashier deleted successfully",
    });
};

// ==========================================
// 7. Toggle CashierMan Status
// ==========================================
export const toggleCashierManStatus = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const { id } = req.params;

    const [existing] = await db
        .select()
        .from(cashierMen)
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)))
        .limit(1);

    if (!existing) {
        throw new NotFound("Cashier not found");
    }

    const newStatus = !existing.status;

    await db
        .update(cashierMen)
        .set({ status: newStatus })
        .where(and(eq(cashierMen.id, id), eq(cashierMen.restaurantId, restaurantId)));

    return SuccessResponse(res, {
        message: `Cashier status changed to ${newStatus ? "active" : "inactive"}`,
        data: { id, status: newStatus },
    });
};

// GET /cashier-men/permissions — القيم المسموحة في roles
export const getCashierPermissions = async (_req: Request, res: Response) =>
    SuccessResponse(res, { message: "Cashier permissions fetched successfully", data: POS_PERMISSIONS });
