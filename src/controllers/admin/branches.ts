// controllers/branch.controller.ts

import { Request, Response } from "express";
import { db } from "../../models/connection";
import { branches, zones, restaurantSettings } from "../../models/schema";
import { eq, and } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors/NotFound";
import { v4 as uuidv4 } from "uuid";
import { parseBranchModules, formatBranchModules } from "../../helpers/branchModules.helper";

export const createBranch = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const { name, address, phoneNumber, zoneId, nameAr, nameFr, addressAr, addressFr,deliveryRadiusKm,lat,lng ,status,inactiveReason, modules} = req.body;

    if (!name || !address || !zoneId) {
        throw new BadRequest("Missing required fields (name, address, zoneId)");
    }

    // Not sent / "all" → all modules (delivery, takeaway, dine_in)
    const branchModules = parseBranchModules(modules);

    const zoneExists = await db.select().from(zones).where(eq(zones.id, zoneId)).limit(1);
    if (!zoneExists[0]) throw new BadRequest("Zone not found");

    const id = uuidv4();

    await db.insert(branches).values({
        id,
        restaurantId,
        name,
        nameAr,
        nameFr,
        address,
        addressAr,
        addressFr,
        deliveryRadiusKm,
        lat,
        lng,
        phoneNumber: phoneNumber || null,
        zoneId,
        status: status || "active",
        inactiveReason: status === "inactive" ? inactiveReason : null,
        modules: branchModules,
    });

    return SuccessResponse(res, { message: "Branch created successfully", data: { id, modules: branchModules } }, 201);
};

export const getMyBranches = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const myBranches = await db.select({
        id: branches.id,
        name: branches.name,
        nameAr: branches.nameAr,
        nameFr: branches.nameFr,
        address: branches.address,
        addressAr: branches.addressAr,
        addressFr: branches.addressFr,
        deliveryRadiusKm: branches.deliveryRadiusKm,
        lat: branches.lat,
        lng: branches.lng,
        phoneNumber: branches.phoneNumber,
        status: branches.status,
        inactiveReason: branches.inactiveReason,
        visa_status: branches.visa_status,
        cash_status: branches.cash_status,
        modules: branches.modules,
        zone: {
            id: zones.id,
            name: zones.name,
            nameAr: zones.nameAr,
            nameFr: zones.nameFr,
        }
    })
    .from(branches)
    .leftJoin(zones, eq(branches.zoneId, zones.id))
    .where(eq(branches.restaurantId, restaurantId));

    return SuccessResponse(res, {
        message: "Get branches success",
        data: myBranches.map((b) => ({ ...b, modules: formatBranchModules(b.modules) })),
    });
};

export const getBranchById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const branch = await db.select({
        id: branches.id,
        name: branches.name,
        nameAr: branches.nameAr,
        nameFr: branches.nameFr,
        address: branches.address,
        addressAr: branches.addressAr,
        addressFr: branches.addressFr,
        deliveryRadiusKm: branches.deliveryRadiusKm,
        lat: branches.lat,
        lng: branches.lng,
        phoneNumber: branches.phoneNumber,
        status: branches.status,
        inactiveReason: branches.inactiveReason,
        visa_status: branches.visa_status,
        cash_status: branches.cash_status,
        modules: branches.modules,
        zone: {
            id: zones.id,
            name: zones.name,
            nameAr: zones.nameAr,
            nameFr: zones.nameFr,
        }
    })
    .from(branches)
    .leftJoin(zones, eq(branches.zoneId, zones.id))
    .where(
        and(
            eq(branches.id, id),
            eq(branches.restaurantId, restaurantId)
        )
    )
    .limit(1);

    if (!branch[0]) throw new NotFound("Branch not found or does not belong to your restaurant");

    return SuccessResponse(res, {
        message: "Get branch by id success",
        data: { ...branch[0], modules: formatBranchModules(branch[0].modules) },
    });
};

export const updateBranch = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, address, phoneNumber, zoneId, status, nameAr, nameFr, addressAr, addressFr ,deliveryRadiusKm,lat,lng ,inactiveReason, modules} = req.body;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const existingBranch = await db
        .select()
        .from(branches)
        .where(
            and(
                eq(branches.id, id),
                eq(branches.restaurantId, restaurantId)
            )
        )
        .limit(1);

    if (!existingBranch[0]) throw new NotFound("Branch not found or you don't have permission to edit it");

    const updateData: any = {};
    if (name) updateData.name = name;
    if (nameAr !== undefined) updateData.nameAr = nameAr;
    if (nameFr !== undefined) updateData.nameFr = nameFr;
    if (address) updateData.address = address;
    if (addressAr !== undefined) updateData.addressAr = addressAr;
    if (addressFr !== undefined) updateData.addressFr = addressFr;
    if (phoneNumber) updateData.phoneNumber = phoneNumber;
    if (deliveryRadiusKm) updateData.deliveryRadiusKm = deliveryRadiusKm;
    if (lat) updateData.lat = lat;
    if (lng) updateData.lng = lng;
    if (zoneId) {
        const zoneExists = await db.select().from(zones).where(eq(zones.id, zoneId)).limit(1);
        if (!zoneExists[0]) throw new BadRequest("Zone not found");
        updateData.zoneId = zoneId;
    }
    if (status) updateData.status = status;
    if (inactiveReason !== undefined && status === "inactive") updateData.inactiveReason = inactiveReason;
    // Only touched when sent; "all" → all modules
    if (modules !== undefined) updateData.modules = parseBranchModules(modules);

    await db
        .update(branches)
        .set(updateData)
        .where(eq(branches.id, id));

    return SuccessResponse(res, { message: "Branch updated successfully" });
};

export const deleteBranch = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const existingBranch = await db
        .select()
        .from(branches)
        .where(
            and(
                eq(branches.id, id),
                eq(branches.restaurantId, restaurantId)
            )
        )
        .limit(1);

    if (!existingBranch[0]) throw new NotFound("Branch not found or you don't have permission to delete it");

    await db.delete(branches).where(eq(branches.id, id));

    return SuccessResponse(res, { message: "Branch deleted successfully" });
};


export const updateBranchStatus = async (req: Request, res: Response) => {
    const { id } = req.params;
    const { status, inactiveReason } = req.body;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    // if (status === "inactive" && !reason) {
    //     throw new BadRequest("A reason is required when setting branch status to inactive");
    // }

    const existingBranch = await db
        .select()
        .from(branches)
        .where(
            and(
                eq(branches.id, id),
                eq(branches.restaurantId, restaurantId)
            )
        )
        .limit(1);

    if (!existingBranch[0]) throw new NotFound("Branch not found or you don't have permission to edit it");

    await db
        .update(branches)
        .set({
            status,
            inactiveReason: status === "inactive" ? inactiveReason : null,
        })
        .where(eq(branches.id, id));

    return SuccessResponse(res, { message: "Branch status updated successfully" });
};



export const getallzones = async (req: Request, res: Response) => {
    const zone = await db.select().from(zones).where(eq(zones.status, "active"));
    return SuccessResponse(res, { message: "Get zones success", data: zone });
};

// ==========================================
// Toggle visa_status per branch
// ==========================================
export const updateBranchVisaStatus = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const { visa_status } = req.body;
    if (typeof visa_status !== "boolean") {
        throw new BadRequest("visa_status must be a boolean");
    }

    // 1. Check restaurant has enableOnlinePayment = true (global master switch)
    const [settings] = await db
        .select({ enableOnlinePayment: restaurantSettings.enableOnlinePayment })
        .from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, restaurantId))
        .limit(1);

    if (!settings?.enableOnlinePayment) {
        throw new BadRequest(
            "Cannot toggle branch visa status: Online payment (Visa) is globally disabled for this restaurant. Enable it in restaurant settings first."
        );
    }

    // 2. Verify branch belongs to this restaurant
    const [existingBranch] = await db
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.id, id), eq(branches.restaurantId, restaurantId)))
        .limit(1);

    if (!existingBranch) throw new NotFound("Branch not found or does not belong to your restaurant");

    // 3. Update visa_status
    await db
        .update(branches)
        .set({ visa_status })
        .where(eq(branches.id, id));

    return SuccessResponse(res, {
        message: `Branch visa (online payment) ${visa_status ? "enabled" : "disabled"} successfully`,
        data: { branchId: id, visa_status },
    });
};

// ==========================================
// Toggle visa_status for ALL branches of this restaurant
// ==========================================
export const updateAllBranchesVisaStatus = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing");

    const { visa_status } = req.body;
    if (typeof visa_status !== "boolean") {
        throw new BadRequest("visa_status must be a boolean");
    }

    await db.transaction(async (tx) => {
        // 1. Sync the global setting with the toggle
        await tx
            .update(restaurantSettings)
            .set({ enableOnlinePayment: visa_status })
            .where(eq(restaurantSettings.restaurantId, restaurantId));

        // 2. Update all branches
        await tx
            .update(branches)
            .set({ visa_status })
            .where(eq(branches.restaurantId, restaurantId));
    });

    return SuccessResponse(res, {
        message: `Visa (online payment) ${visa_status ? "enabled" : "disabled"} for all branches successfully`,
        data: { restaurantId, visa_status, enableOnlinePayment: visa_status },
    });
};