import { Request, Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { branches, branchAutoAcceptWeights, food, subcategories } from "../../models/schema";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors/NotFound";
import { SuccessResponse } from "../../utils/response";
import { activeFoodCondition, activeSubcategoryCondition } from "../../helpers/foodConditions";
import { parseBooleanInput } from "../../helpers/weightPricing.helper";
import { getFoodWeightClosures, getSubcategoryWeightClosures } from "../../helpers/weightRequestClosure.helper";
import {
    isClosedForBranch,
    closedBranchesFor,
    parseClosureModule,
    SERVICE_MODULES,
    type ClosureModule,
} from "../../helpers/weightRequestClosure.rules";

const getRestaurantId = (req: Request): string => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID missing or unauthorized");
    return restaurantId;
};

/** Branches the switch applies to: the given branch (or the staff member's own), otherwise all of them. */
const resolveTargetBranchIds = async (req: Request, restaurantId: string) => {
    const userBranchId = req.user?.branchId;
    const branchId: string | undefined = req.params.branchId || req.body?.branchId || userBranchId || undefined;
    if (branchId && userBranchId && branchId !== userBranchId) {
        throw new BadRequest("Unauthorized: You cannot manage another branch's weight requests");
    }
    const rows = await db
        .select({ id: branches.id })
        .from(branches)
        .where(and(eq(branches.restaurantId, restaurantId), ...(branchId ? [eq(branches.id, branchId)] : [])));
    if (rows.length === 0) {
        throw new NotFound(branchId ? "Branch not found or does not belong to your restaurant" : "Restaurant has no branches");
    }
    return { branchId: branchId ?? null, branchIds: rows.map((b) => b.id) };
};

/** Body { autoAcceptWeight } sets the switch; without it the current state is flipped. */
const readRequestedState = (req: Request): boolean | undefined => {
    // isWeightRequestClosed = the old name of the key
    const raw = req.body?.autoAcceptWeight ?? req.body?.isWeightRequestClosed;
    if (raw === undefined) return undefined;
    const parsed = parseBooleanInput(raw);
    if (parsed === undefined) throw new BadRequest("autoAcceptWeight must be true or false");
    return parsed;
};

/** serviceModule (body for the switch, query for the list): one module, or "all" / nothing for all of them. */
const readServiceModule = (raw: unknown): ClosureModule | null => {
    const parsed = parseClosureModule(raw);
    if (!parsed && raw !== undefined && raw !== null && raw !== "" && raw !== "all") {
        throw new BadRequest(`serviceModule must be one of: ${SERVICE_MODULES.join(", ")}, all`);
    }
    return parsed;
};

const applySwitch = async (
    target: { foodId: string } | { subcategoryId: string },
    branchIds: string[],
    serviceModule: ClosureModule | null,
    requested: boolean | undefined
): Promise<boolean> => {
    const isTarget = "foodId" in target
        ? eq(branchAutoAcceptWeights.foodId, target.foodId)
        : eq(branchAutoAcceptWeights.subcategoryId, target.subcategoryId);
    const modules = serviceModule ? [serviceModule] : [...SERVICE_MODULES];
    const wanted = branchIds.flatMap((branchId) => modules.map((m) => ({ branchId, serviceModule: m })));
    const condition = and(
        isTarget,
        inArray(branchAutoAcceptWeights.branchId, branchIds),
        inArray(branchAutoAcceptWeights.serviceModule, modules)
    );

    return db.transaction(async (tx) => {
        const existing = await tx
            .select({
                branchId: branchAutoAcceptWeights.branchId,
                serviceModule: branchAutoAcceptWeights.serviceModule,
            })
            .from(branchAutoAcceptWeights)
            .where(condition);
        const closedKeys = new Set(existing.map((r) => `${r.branchId}:${r.serviceModule}`));
        const missing = wanted.filter((w) => !closedKeys.has(`${w.branchId}:${w.serviceModule}`));
        const next = requested ?? missing.length > 0;

        if (!next) {
            await tx.delete(branchAutoAcceptWeights).where(condition);
        } else if (missing.length > 0) {
            // ignore(): two staff members closing at the same moment must not fail
            await tx
                .insert(branchAutoAcceptWeights)
                .ignore()
                .values(missing.map((w) => ({ id: uuidv4(), ...w, ...target })));
        }
        return next;
    });
};

// PUT /food/:id/branch/:branchId/weight-request   (one branch)
// PUT /food/:id/weight-request                    (staff's branch, or all branches for the owner)
export const toggleFoodWeightRequest = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { id } = req.params;
    const requested = readRequestedState(req);
    const serviceModule = readServiceModule(req.body?.serviceModule);
    const { branchId, branchIds } = await resolveTargetBranchIds(req, restaurantId);

    const [item] = await db
        .select({ id: food.id, sold_by: food.sold_by, subcategoryId: food.subcategoryid })
        .from(food)
        .where(and(eq(food.id, id), eq(food.restaurantid, restaurantId), activeFoodCondition))
        .limit(1);
    if (!item) throw new NotFound("Food not found or does not belong to you");
    if (item.sold_by !== "weight") throw new BadRequest("This food is not sold by weight, so it has no weight requests");

    // A closed subcategory closes all its foods, so a single food cannot be switched on inside it.
    const subClosure = (await getSubcategoryWeightClosures([item.subcategoryId])).get(item.subcategoryId ?? "");
    const autoAcceptBySubcategory = subClosure?.closedBranches.filter(
        (b) => branchIds.includes(b.id) && (!serviceModule || b.serviceModules.includes(serviceModule))
    ) ?? [];
    if (autoAcceptBySubcategory.length > 0 && requested !== true) {
        throw new BadRequest("Auto accept is on for this food's subcategory. Turn it off for the subcategory first.", {
            autoAcceptBranches: autoAcceptBySubcategory,
        });
    }

    const autoAcceptWeight = await applySwitch({ foodId: id }, branchIds, serviceModule, requested);
    return SuccessResponse(res, {
        message: autoAcceptWeight
            ? "Auto accept is on: this food is now ordered directly without weighing"
            : "Auto accept is off: this food needs a weight request",
        data: { foodId: id, branchId, branchIds, serviceModule: serviceModule ?? "all", autoAcceptWeight },
    });
};

// PUT /subcategories/:id/branch/:branchId/weight-request
// PUT /subcategories/:id/weight-request
export const toggleSubcategoryWeightRequest = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { id } = req.params;
    const requested = readRequestedState(req);
    const serviceModule = readServiceModule(req.body?.serviceModule);
    const { branchId, branchIds } = await resolveTargetBranchIds(req, restaurantId);

    const [sub] = await db
        .select({ id: subcategories.id })
        .from(subcategories)
        .where(and(eq(subcategories.id, id), eq(subcategories.restaurantId, restaurantId), activeSubcategoryCondition))
        .limit(1);
    if (!sub) throw new NotFound("Subcategory not found or does not belong to your restaurant");

    const autoAcceptWeight = await applySwitch({ subcategoryId: id }, branchIds, serviceModule, requested);
    return SuccessResponse(res, {
        message: autoAcceptWeight
            ? "Auto accept is on: foods of this subcategory are now ordered directly without weighing"
            : "Auto accept is off: foods of this subcategory need a weight request",
        data: { subcategoryId: id, branchId, branchIds, serviceModule: serviceModule ?? "all", autoAcceptWeight },
    });
};

// GET /weight-requests/closures?branchId=&serviceModule=
// Everything the switch screen needs: weight foods and their subcategories with their state.
export const getWeightRequestClosures = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const branchId = (req.user?.branchId || req.query.branchId || null) as string | null;
    const serviceModule = readServiceModule(req.query.serviceModule);
    if (branchId) {
        const [branch] = await db
            .select({ id: branches.id })
            .from(branches)
            .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId)))
            .limit(1);
        if (!branch) throw new NotFound("Branch not found or does not belong to your restaurant");
    }

    const foods = await db
        .select({
            id: food.id, name: food.name, nameAr: food.nameAr, nameFr: food.nameFr,
            image: food.image, weight_unit: food.weight_unit, subcategoryId: food.subcategoryid,
        })
        .from(food)
        .where(and(eq(food.restaurantid, restaurantId), eq(food.sold_by, "weight"), activeFoodCondition));

    const subcategoryIds = [...new Set(foods.map((f) => f.subcategoryId).filter(Boolean))] as string[];
    const [subs, foodClosures, subClosures] = await Promise.all([
        subcategoryIds.length
            ? db
                .select({
                    id: subcategories.id, name: subcategories.name, nameAr: subcategories.nameAr,
                    nameFr: subcategories.nameFr, image: subcategories.image,
                })
                .from(subcategories)
                .where(and(inArray(subcategories.id, subcategoryIds), activeSubcategoryCondition))
            : Promise.resolve([]),
        getFoodWeightClosures(foods.map((f) => f.id)),
        getSubcategoryWeightClosures(subcategoryIds),
    ]);

    return SuccessResponse(res, {
        message: "Weight request closures fetched successfully",
        data: {
            branchId,
            serviceModule: serviceModule ?? "all",
            subcategories: subs.map((s) => ({
                ...s,
                autoAcceptWeight: isClosedForBranch(subClosures.get(s.id), branchId, serviceModule),
                autoAcceptBranches: closedBranchesFor(subClosures.get(s.id), serviceModule),
            })),
            foods: foods.map((f) => ({
                ...f,
                autoAcceptWeight: isClosedForBranch(foodClosures.get(f.id), branchId, serviceModule),
                // the food's own switch is locked while its subcategory is closed
                autoAcceptBySubcategory: isClosedForBranch(subClosures.get(f.subcategoryId ?? ""), branchId, serviceModule),
                autoAcceptBranches: closedBranchesFor(foodClosures.get(f.id), serviceModule),
            })),
        },
    });
};
