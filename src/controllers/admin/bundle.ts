import { Request, Response } from "express";
import { db } from "../../models/connection";
import { offers, offerFoods, branches, food, foodVariations, variationOptions, addons } from "../../models/schema";
import { eq, and, desc, inArray, count, or, like, isNull, sql } from "drizzle-orm";
import { activeFoodCondition } from "../../helpers/foodConditions";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound } from "../../Errors";
import { v4 as uuidv4 } from "uuid";
import { saveBase64Image, handleImageUpdate, deleteImage } from "../../utils/handleImages";
import { effectiveLinkPrice, loadFoodOptionAddons, loadOptionAddonLinks, resolveOptionAddons } from "../../helpers/optionAddons.helper";
import { extractLang, getLocalizedName, Language } from "../../helpers/localization.helper";

/**
 * Robustly parses any JSON / array / string representation into a string array.
 * Handles MySQL JSON string column returns, double-stringified JSON, and comma-separated lists.
 */
export function parseJsonArray(val: any): string[] {
    if (!val) return [];
    if (Array.isArray(val)) return val.map(String).filter(Boolean);
    if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed) return [];
        try {
            let parsed = JSON.parse(trimmed);
            if (typeof parsed === "string") {
                try {
                    parsed = JSON.parse(parsed);
                } catch {
                    // keep parsed as string
                }
            }
            if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
        } catch {
            if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
                const inner = trimmed.slice(1, -1).trim();
                if (!inner) return [];
                return inner
                    .split(",")
                    .map((s) => s.replace(/["']/g, "").trim())
                    .filter(Boolean);
            }
            return [trimmed];
        }
    }
    return [];
}

/**
 * Deeply parses any stringified JSON into native JavaScript objects/arrays
 */
export const deepParseJSON = (data: any): any => {
    if (!data) return data;
    if (typeof data === "string") {
        const trimmed = data.trim();
        if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
            try {
                return deepParseJSON(JSON.parse(trimmed));
            } catch {
                return data;
            }
        }
        return data;
    }
    return data;
};

/**
 * Helper to fetch and hierarchically enrich offer foods with variations and options
 */
async function fetchAndEnrichOfferFoods(offerIds: string[], lang: Language = "en") {
    if (offerIds.length === 0) return new Map<string, any[]>();

    const offerFoodRows = await db
        .select()
        .from(offerFoods)
        .where(inArray(offerFoods.offerId, offerIds));

    if (offerFoodRows.length === 0) return new Map<string, any[]>();

    // Parse JSON columns cleanly (prevents string issues from MySQL)
    const rawParsedRows = offerFoodRows.map((r) => {
        const parsedVars = deepParseJSON(r.variations);
        const variations = Array.isArray(parsedVars) ? parsedVars : [];
        const parsedOpts = deepParseJSON(r.optionIds);
        const optionIds = Array.isArray(parsedOpts) ? parsedOpts : [];
        const parsedAddons = deepParseJSON((r as any).addonIds);
        const addonIds = Array.isArray(parsedAddons)
            ? parsedAddons.map(String).filter(Boolean)
            : parseJsonArray((r as any).addonIds);
        return {
            ...r,
            variations,
            optionIds,
            addonIds,
        };
    });

    // Consolidate rows by (offerId, foodId) so multiple variations or duplicate rows merge seamlessly
    const groupedByOfferAndFood = new Map<string, Map<string, any>>();
    for (const r of rawParsedRows) {
        if (!groupedByOfferAndFood.has(r.offerId)) {
            groupedByOfferAndFood.set(r.offerId, new Map());
        }
        const foodMapForOffer = groupedByOfferAndFood.get(r.offerId)!;
        if (!foodMapForOffer.has(r.foodId)) {
            foodMapForOffer.set(r.foodId, {
                id: r.id,
                offerId: r.offerId,
                foodId: r.foodId,
                quantity: r.quantity || 1,
                variations: [...r.variations],
                optionIds: [...r.optionIds],
                addonIds: [...r.addonIds],
            });
        } else {
            const ex = foodMapForOffer.get(r.foodId)!;
            ex.quantity = Math.max(ex.quantity, r.quantity || 1);
            ex.variations.push(...r.variations);
            ex.optionIds = Array.from(new Set([...ex.optionIds, ...r.optionIds]));
            ex.addonIds = Array.from(new Set([...ex.addonIds, ...r.addonIds]));
        }
    }

    const parsedRows: any[] = [];
    for (const foodMapForOffer of groupedByOfferAndFood.values()) {
        for (const unifiedFood of foodMapForOffer.values()) {
            parsedRows.push(unifiedFood);
        }
    }

    const foodIds = Array.from(new Set(parsedRows.map((r) => r.foodId).filter(Boolean)));
    const allAddonIds = Array.from(
        new Set(
            parsedRows.flatMap((r) => (Array.isArray(r.addonIds) ? r.addonIds : [])).map(String).filter(Boolean)
        )
    );

    // Collect all option IDs explicitly passed
    const allOptionIds = Array.from(
        new Set(
            parsedRows.flatMap((r) => {
                const flatOpts = Array.isArray(r.optionIds) ? r.optionIds : [];
                const varOpts = Array.isArray(r.variations)
                    ? (r.variations as Array<{ variationId?: string | null; options: string[] }>).flatMap(
                        (v) => (Array.isArray(v.options) ? v.options : [])
                    )
                    : [];
                return [...flatOpts, ...varOpts].map(String).filter(Boolean);
            })
        )
    );

    // Concurrently fetch foods, explicitly passed options, AND default variations for foods with empty variations
    const foodIdsWithEmptyVars = Array.from(
        new Set(parsedRows.filter((r) => r.variations.length === 0).map((r) => r.foodId))
    );

    const [foodList, optionList, defaultVarsList, addonList] = await Promise.all([
        foodIds.length > 0
            ? db
                .select({
                    id: food.id,
                    name: food.name,
                    nameAr: food.nameAr,
                    nameFr: food.nameFr,
                    price: food.price,
                    image: food.image,
                    addonsId: food.addonsId,
                })
                .from(food)
                .where(and(inArray(food.id, foodIds), activeFoodCondition))
            : Promise.resolve([]),
        allOptionIds.length > 0
            ? db
                .select()
                .from(variationOptions)
                .where(inArray(variationOptions.id, allOptionIds))
            : Promise.resolve([]),
        foodIdsWithEmptyVars.length > 0
            ? db
                .select()
                .from(foodVariations)
                .where(inArray(foodVariations.foodId, foodIdsWithEmptyVars))
            : Promise.resolve([]),
        allAddonIds.length > 0
            ? db
                .select()
                .from(addons)
                .where(inArray(addons.id, allAddonIds))
            : Promise.resolve([]),
    ]);

    const foodMap = new Map<string, (typeof foodList)[0]>();
    for (const f of foodList) {
        foodMap.set(f.id, f);
    }

    const addonMap = new Map<string, (typeof addonList)[0]>();
    for (const a of addonList) {
        addonMap.set(a.id, a);
    }

    // Also fetch options for default variations
    const defaultVarIds = defaultVarsList.map((v) => v.id);
    const defaultOptsList = defaultVarIds.length > 0
        ? await db
            .select()
            .from(variationOptions)
            .where(inArray(variationOptions.variationId, defaultVarIds))
        : [];

    const defaultOptsByVarId = new Map<string, typeof defaultOptsList>();
    for (const opt of defaultOptsList) {
        if (!defaultOptsByVarId.has(opt.variationId)) {
            defaultOptsByVarId.set(opt.variationId, []);
        }
        defaultOptsByVarId.get(opt.variationId)!.push(opt);
    }

    const defaultVarsByFoodId = new Map<string, any[]>();
    for (const v of defaultVarsList) {
        if (!defaultVarsByFoodId.has(v.foodId)) {
            defaultVarsByFoodId.set(v.foodId, []);
        }
        const opts = (defaultOptsByVarId.get(v.id) || []).map((o) => ({
            optionId: o.id,
            name: getLocalizedName(
                { name: o.optionName, nameAr: o.optionNameAr, nameFr: o.optionNameFr },
                lang
            ),
            nameAr: o.optionNameAr,
            nameFr: o.optionNameFr,
            additionalPrice: o.additionalPrice,
        }));
        defaultVarsByFoodId.get(v.foodId)!.push({
            variationId: v.id,
            name: getLocalizedName(v, lang),
            nameAr: v.nameAr,
            nameFr: v.nameFr,
            selectionType: v.selectionType,
            isRequired: v.isRequired,
            options: opts,
        });
    }

    // Variations for explicitly passed options AND explicitly passed variationIds
    const varIdsFromOpts = optionList.map((o) => o.variationId).filter(Boolean);
    const explicitVarIds = parsedRows.flatMap((r) =>
        (r.variations || []).map((v: any) => v.variationId).filter(Boolean)
    );
    const allVarIdsToQuery = Array.from(new Set([...varIdsFromOpts, ...explicitVarIds]));

    const varList = allVarIdsToQuery.length > 0
        ? await db
            .select()
            .from(foodVariations)
            .where(inArray(foodVariations.id, allVarIdsToQuery))
        : [];

    const varMap = new Map<string, (typeof varList)[0]>();
    for (const v of varList) {
        varMap.set(v.id, v);
    }

    const optionMap = new Map<string, (typeof optionList)[0]>();
    for (const o of optionList) {
        optionMap.set(o.id, o);
    }

    const optionAddonConfigs = await loadFoodOptionAddons(db, foodIds);

    const result = new Map<string, any[]>();
    for (const row of parsedRows) {
        if (!result.has(row.offerId)) {
            result.set(row.offerId, []);
        }

        const foodItem = foodMap.get(row.foodId);
        if (!foodItem) continue; // deleted food
        const variations = Array.isArray(row.variations)
            ? (row.variations as Array<{ variationId?: string | null; options: string[] }>)
            : [];

        // Consolidate variations with the same variationId
        const consolidatedVarMap = new Map<string, { variationId?: string | null; options: string[] }>();
        for (const v of variations) {
            const vOpts = (Array.isArray(v.options) ? v.options : []).map(String).filter(Boolean);
            const vKey = v.variationId ? String(v.variationId) : `auto_${Math.random()}`;
            if (!consolidatedVarMap.has(vKey)) {
                consolidatedVarMap.set(vKey, { variationId: v.variationId || null, options: [...vOpts] });
            } else {
                const ex = consolidatedVarMap.get(vKey)!;
                ex.options = Array.from(new Set([...ex.options, ...vOpts]));
            }
        }

        let enrichedVariations = Array.from(consolidatedVarMap.values()).map((v) => {
            const opts = (Array.isArray(v.options) ? v.options : []).map((optId) => {
                const optInfo = optionMap.get(String(optId));
                return {
                    optionId: String(optId),
                    name: optInfo
                        ? getLocalizedName(
                            {
                                name: optInfo.optionName,
                                nameAr: optInfo.optionNameAr,
                                nameFr: optInfo.optionNameFr,
                            },
                            lang
                        )
                        : null,
                    nameAr: optInfo?.optionNameAr || null,
                    nameFr: optInfo?.optionNameFr || null,
                    additionalPrice: optInfo?.additionalPrice || "0",
                    variationId: optInfo?.variationId || null,
                };
            });

            // Automatically detect variationId from options if not provided
            const detectedVarId = v.variationId || opts.find((o) => o.variationId)?.variationId || null;
            const varInfo = detectedVarId ? varMap.get(detectedVarId) : null;

            return {
                variationId: detectedVarId,
                name: varInfo ? getLocalizedName(varInfo, lang) : null,
                nameAr: varInfo?.nameAr || null,
                nameFr: varInfo?.nameFr || null,
                selectionType: varInfo?.selectionType || null,
                isRequired: varInfo?.isRequired ?? false,
                options: opts,
            };
        });

        // Smart fallback: if no specific variations were selected for this food, return all available variations of this food
        if (enrichedVariations.length === 0) {
            enrichedVariations = defaultVarsByFoodId.get(row.foodId) || [];
        }

        const rawRowAddonIds = Array.isArray(row.addonIds) ? row.addonIds : [];
        const linkedPrices = resolveOptionAddons({
            config: optionAddonConfigs.get(row.foodId),
            selectedOptionIds: [
                ...(row.optionIds || []),
                ...variations.flatMap((v) => (Array.isArray(v.options) ? v.options : [])),
            ].map(String),
            addonIds: rawRowAddonIds,
        }).prices;
        const enrichedAddons = rawRowAddonIds.map((addonId: string) => {
            const addonInfo = addonMap.get(String(addonId));
            return {
                id: String(addonId),
                name: addonInfo
                    ? getLocalizedName(
                        {
                            name: addonInfo.name,
                            nameAr: addonInfo.nameAr,
                            nameFr: addonInfo.nameFr,
                        },
                        lang
                    )
                    : "",
                nameAr: addonInfo?.nameAr || null,
                nameFr: addonInfo?.nameFr || null,
                price: linkedPrices.get(String(addonId))?.toFixed(2) ?? (addonInfo?.price || "0"),
                status: addonInfo?.status || "active",
                stock_type: addonInfo?.stock_type || "unlimited",
            };
        });

        result.get(row.offerId)!.push({
            id: row.id,
            foodId: row.foodId,
            name: foodItem ? getLocalizedName(foodItem, lang) : "",
            nameAr: foodItem?.nameAr || null,
            nameFr: foodItem?.nameFr || null,
            price: foodItem?.price || "0",
            image: foodItem?.image || null,
            quantity: row.quantity || 1,
            variations: enrichedVariations,
            addons: enrichedAddons,
            addonIds: rawRowAddonIds,
        });
    }

    return result;
}

/**
 * Helper to enrich offers with branch and food details
 */
async function enrichOffersWithBranchesAndFoods<
    T extends { id: string; branchIds: any; foodIds?: any; name: string; nameAr?: string | null; nameFr?: string | null }
>(items: T[], restaurantId: string, lang: Language = "en") {
    if (items.length === 0) return [];

    const offerIds = items.map((i) => i.id);
    const allBranchIds = Array.from(
        new Set(items.flatMap((item) => parseJsonArray(item.branchIds)))
    );

    const [branchList, offerFoodsMap] = await Promise.all([
        allBranchIds.length > 0
            ? db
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
                        inArray(branches.id, allBranchIds)
                    )
                )
            : Promise.resolve([]),
        fetchAndEnrichOfferFoods(offerIds, lang),
    ]);

    const branchMap = new Map<
        string,
        { id: string; name: string; nameAr: string | null; nameFr: string | null }
    >();
    for (const b of branchList) {
        branchMap.set(b.id, b);
    }

    // Check if any offers had no offerFoods rows and need legacy food enrichment
    const missingOfferFoodIds = items
        .filter((item) => !offerFoodsMap.has(item.id) || offerFoodsMap.get(item.id)!.length === 0)
        .flatMap((item) => parseJsonArray(item.foodIds));

    const legacyFoodMap = new Map<string, any>();
    if (missingOfferFoodIds.length > 0) {
        const legacyFoods = await db
            .select({
                id: food.id,
                name: food.name,
                nameAr: food.nameAr,
                nameFr: food.nameFr,
                price: food.price,
                image: food.image,
            })
            .from(food)
            .where(
                and(
                    eq(food.restaurantid, restaurantId),
                    inArray(food.id, missingOfferFoodIds),
                    activeFoodCondition
                )
            );
        for (const f of legacyFoods) {
            legacyFoodMap.set(f.id, f);
        }
    }

    return items.map((item) => {
        const itemBranchIds = parseJsonArray(item.branchIds);
        const itemBranches = itemBranchIds
            .map((id) => branchMap.get(id))
            .filter(Boolean)
            .map((b) => ({
                id: b!.id,
                name: getLocalizedName(b!, lang),
                nameAr: b!.nameAr,
                nameFr: b!.nameFr,
            }));

        let itemFoods = offerFoodsMap.get(item.id) || [];
        if (itemFoods.length === 0 && item.foodIds) {
            const legacyIds = parseJsonArray(item.foodIds);
            itemFoods = legacyIds
                .map((id) => legacyFoodMap.get(id))
                .filter(Boolean)
                .map((f) => ({
                    id: f.id,
                    foodId: f.id,
                    name: getLocalizedName(f, lang),
                    nameAr: f.nameAr,
                    nameFr: f.nameFr,
                    price: f.price,
                    image: f.image,
                    quantity: 1,
                    variations: [],
                    addons: [],
                    addonIds: [],
                }));
        }

        const localizedName = getLocalizedName(
            {
                name: item.name,
                nameAr: item.nameAr,
                nameFr: item.nameFr,
            },
            lang
        );

        return {
            ...item,
            module: parseJsonArray((item as any).module),
            name: localizedName,
            branchIds: itemBranchIds,
            branches: itemBranches,
            foods: itemFoods,
        };
    });
}

/**
 * Helper to consolidate foods and variations by foodId and variationId
 */
function consolidateFoodsAndVariations(
    foodsInput: any,
    foodIdsInput: any
): Array<{
    foodId: string;
    quantity: number;
    variations: Array<{ variationId?: string | null; options: string[] }>;
    addonIds: string[];
}> {
    let rawItems: any[] = [];
    if (Array.isArray(foodsInput) && foodsInput.length > 0) {
        rawItems = foodsInput;
    } else {
        const rawIds = parseJsonArray(foodIdsInput);
        rawItems = rawIds.map((fid) => ({ foodId: fid, quantity: 1, variations: [], addonIds: [] }));
    }

    const mergedFoodsMap = new Map<string, {
        foodId: string;
        quantity: number;
        variations: Array<{ variationId?: string | null; options: string[] }>;
        addonIds: string[];
    }>();

    for (const item of rawItems) {
        if (!item) continue;
        const fid = typeof item === "string" ? item : String(item.foodId || item.food_id || item.id || "");
        if (!fid) continue;

        const qty = item.quantity !== undefined ? Number(item.quantity) || 1 : 1;
        const vars = Array.isArray(item.variations) ? item.variations : [];
        const rawAddons = parseJsonArray(
            item.addonIds || item.addon_ids || item.addonsId || item.addonsIds || item.addons
        );
        let objectAddonIds: string[] = [];
        if (Array.isArray(item.addons)) {
            objectAddonIds = item.addons
                .map((a: any) => (typeof a === "object" && a !== null ? (a.id || a.addonId || a.addon_id) : a))
                .filter(Boolean)
                .map(String);
        }
        const itemAddonIds = Array.from(new Set([...rawAddons, ...objectAddonIds]));

        if (!mergedFoodsMap.has(fid)) {
            mergedFoodsMap.set(fid, {
                foodId: fid,
                quantity: qty,
                variations: [...vars],
                addonIds: itemAddonIds,
            });
        } else {
            const ex = mergedFoodsMap.get(fid)!;
            ex.quantity = Math.max(ex.quantity, qty);
            ex.variations.push(...vars);
            ex.addonIds = Array.from(new Set([...ex.addonIds, ...itemAddonIds]));
        }
    }

    return Array.from(mergedFoodsMap.values()).map((f) => {
        const vMap = new Map<string, { variationId?: string | null; options: string[] }>();
        for (const v of f.variations) {
            const vKey = v.variationId ? String(v.variationId) : `auto_${Math.random()}`;
            const vOpts = Array.isArray(v.options) ? v.options.map(String).filter(Boolean) : [];
            if (!vMap.has(vKey)) {
                vMap.set(vKey, { variationId: v.variationId || null, options: [...vOpts] });
            } else {
                const ex = vMap.get(vKey)!;
                ex.options = Array.from(new Set([...ex.options, ...vOpts]));
            }
        }
        return {
            foodId: f.foodId,
            quantity: f.quantity,
            variations: Array.from(vMap.values()),
            addonIds: f.addonIds,
        };
    });
}

/**
 * Addons linked to variation options: the addons picked for each bundle food must match its picked
 * options, and the required ones must be picked. Call it before any write.
 */
async function validateBundleOptionAddons(
    foods: Array<{ foodId: string; variations: Array<{ options: string[] }>; addonIds: string[] }>
): Promise<void> {
    const configs = await loadFoodOptionAddons(db, foods.map((f) => f.foodId));
    if (configs.size === 0) return;
    for (const f of foods) {
        const { error } = resolveOptionAddons({
            config: configs.get(f.foodId),
            selectedOptionIds: f.variations.flatMap((v) => v.options),
            addonIds: f.addonIds,
        });
        if (error) throw new BadRequest(error);
    }
}

// ==========================================
// 1. Create Offer
// ==========================================
export const createOffer = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const {
        name,
        nameAr,
        nameFr,
        image,
        startDate,
        endDate,
        price,
        foods,
        foodIds,
        food_ids,
        branchIds,
        branch_ids,
        module,
        modules,
        status,
    } = req.body;

    const finalBranchIds = parseJsonArray(branchIds !== undefined ? branchIds : branch_ids);

    const rawModule = module !== undefined ? module : modules;
    const parsedModule = parseJsonArray(rawModule);
    const validModules = ["pos", "web", "app"];
    const filteredModule = parsedModule.filter((m) => validModules.includes(m)) as ("pos" | "web" | "app")[];
    const finalModule: ("pos" | "web" | "app")[] = filteredModule.length > 0 ? filteredModule : ["pos"];

    const consolidatedFoods = consolidateFoodsAndVariations(
        foods,
        foodIds !== undefined ? foodIds : food_ids
    );
    const distinctFoodIds = consolidatedFoods.map((f) => f.foodId);

    if (distinctFoodIds.length === 0) {
        throw new BadRequest("At least one food item is required for the offer");
    }

    if (new Date(endDate) < new Date(startDate)) {
        throw new BadRequest("endDate must be greater than or equal to startDate");
    }

    // Verify all foods exist and belong to this restaurant
    const existingFoods = await db
        .select({ id: food.id })
        .from(food)
        .where(and(eq(food.restaurantid, restaurantId), inArray(food.id, distinctFoodIds), activeFoodCondition));

    if (existingFoods.length !== distinctFoodIds.length) {
        throw new BadRequest("One or more foods not found or do not belong to this restaurant");
    }

    // Verify all branches exist and belong to this restaurant (if specified)
    if (finalBranchIds.length > 0) {
        const existingBranches = await db
            .select({ id: branches.id })
            .from(branches)
            .where(and(eq(branches.restaurantId, restaurantId), inArray(branches.id, finalBranchIds)));

        if (existingBranches.length !== finalBranchIds.length) {
            throw new BadRequest("One or more branches not found or do not belong to this restaurant");
        }
    }

    await validateBundleOptionAddons(consolidatedFoods);

    let savedImageUrl: string | null = null;
    if (image) {
        if (typeof image === "string" && image.startsWith("http")) {
            savedImageUrl = image;
        } else {
            savedImageUrl = await saveBase64Image(image, req, "offers");
        }
    }

    const id = uuidv4();
    await db.insert(offers).values({
        id,
        restaurantId,
        name,
        nameAr: nameAr || null,
        nameFr: nameFr || null,
        image: savedImageUrl,
        startDate: new Date(startDate),
        endDate: new Date(endDate),
        price: String(price),
        foodIds: distinctFoodIds,
        branchIds: finalBranchIds,
        module: finalModule,
        status: status || "active",
    });

    if (consolidatedFoods.length > 0) {
        const rows = consolidatedFoods.map((f) => {
            const rawVars = Array.isArray(f.variations) ? f.variations : [];
            const flatOptions = Array.from(
                new Set(
                    rawVars.flatMap((v) =>
                        Array.isArray(v.options) ? v.options : []
                    ).map(String).filter(Boolean)
                )
            );
            const flatAddons = Array.from(
                new Set((Array.isArray(f.addonIds) ? f.addonIds : []).map(String).filter(Boolean))
            );
            return {
                id: uuidv4(),
                offerId: id,
                foodId: f.foodId,
                variations: rawVars,
                optionIds: flatOptions,
                addonIds: flatAddons,
                quantity: f.quantity || 1,
            };
        });
        await db.insert(offerFoods).values(rows);
    }

    const [createdOffer] = await db
        .select()
        .from(offers)
        .where(eq(offers.id, id))
        .limit(1);

    const [enriched] = await enrichOffersWithBranchesAndFoods([createdOffer], restaurantId, lang);

    return SuccessResponse(
        res,
        {
            message: "Bundle created successfully",
            data: enriched || createdOffer,
        },
        201
    );
};

// ==========================================
// 2. Get All Offers (Paginated & Restaurant Scoped)
// ==========================================
export const getAllOffers = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const params = { ...req.query, ...req.body };
    const { status, search, all, module, modules } = params;

    const page = Math.max(1, parseInt(params.page as string) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(params.limit as string) || 10));
    const offset = (page - 1) * limit;

    const conditions = [eq(offers.restaurantId, restaurantId)];
    if (status && (status === "active" || status === "inactive")) {
        conditions.push(eq(offers.status, status));
    }

    const rawFilterModule = module !== undefined ? module : modules;
    if (rawFilterModule && typeof rawFilterModule === "string" && ["pos", "web", "app"].includes(rawFilterModule.trim().toLowerCase())) {
        const target = rawFilterModule.trim().toLowerCase();
        conditions.push(sql`JSON_CONTAINS(${offers.module}, ${JSON.stringify(target)})` as any);
    } else if (Array.isArray(rawFilterModule) && rawFilterModule.length > 0) {
        const validTargets = rawFilterModule
            .map((m: any) => String(m).trim().toLowerCase())
            .filter((m: string) => ["pos", "web", "app"].includes(m));
        if (validTargets.length > 0) {
            const orConditions = validTargets.map(
                (target) => sql`JSON_CONTAINS(${offers.module}, ${JSON.stringify(target)})`
            );
            conditions.push(or(...orConditions) as any);
        }
    }

    if (search && typeof search === "string" && search.trim() !== "") {
        const term = `%${search.trim()}%`;
        conditions.push(
            or(
                like(offers.name, term),
                like(offers.nameAr, term),
                like(offers.nameFr, term)
            ) as any
        );
    }

    const isAll = all === "true";

    const [totalCountResult, rawOffers] = await Promise.all([
        db
            .select({ count: count() })
            .from(offers)
            .where(and(...conditions)),
        isAll
            ? db
                .select()
                .from(offers)
                .where(and(...conditions))
                .orderBy(desc(offers.createdAt))
            : db
                .select()
                .from(offers)
                .where(and(...conditions))
                .orderBy(desc(offers.createdAt))
                .limit(limit)
                .offset(offset),
    ]);

    const totalItems = Number(totalCountResult[0]?.count || 0);
    const totalPages = isAll ? 1 : Math.ceil(totalItems / limit);

    const formattedOffers = rawOffers.map((item) => ({
        id: item.id,
        image: item.image,
        startDate: item.startDate,
        endDate: item.endDate,
        price: item.price,
        module: parseJsonArray(item.module),
        status: item.status,
        name: getLocalizedName(
            {
                name: item.name,
                nameAr: item.nameAr,
                nameFr: item.nameFr,
            },
            lang
        ),
    }));

    return SuccessResponse(res, {
        message: "Bundles fetched successfully",
        data: formattedOffers,
        pagination: {
            page: isAll ? 1 : page,
            limit: isAll ? totalItems : limit,
            totalItems,
            totalPages,
        },
    });
};

// ==========================================
// 3. Get Offer By ID
// ==========================================
export const getOfferById = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const { id } = req.params;

    const [offer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    if (!offer) {
        throw new NotFound("Bundle not found");
    }

    const [enriched] = await enrichOffersWithBranchesAndFoods([offer], restaurantId, lang);

    return SuccessResponse(res, {
        message: "Bundle fetched successfully",
        data: enriched || offer,
    });
};

// ==========================================
// 4. Update Offer
// ==========================================
export const updateOffer = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const { id } = req.params;

    const [existingOffer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    if (!existingOffer) {
        throw new NotFound("Bundle not found");
    }

    const {
        name,
        nameAr,
        nameFr,
        image,
        startDate,
        endDate,
        price,
        foods,
        foodIds,
        food_ids,
        branchIds,
        branch_ids,
        module,
        modules,
        status,
    } = req.body;

    // Validate dates
    const effectiveStartDate = startDate !== undefined ? new Date(startDate) : new Date(existingOffer.startDate);
    const effectiveEndDate = endDate !== undefined ? new Date(endDate) : new Date(existingOffer.endDate);
    if (effectiveEndDate < effectiveStartDate) {
        throw new BadRequest("endDate must be greater than or equal to startDate");
    }

    const updateData: Partial<typeof offers.$inferInsert> = {};
    if (name !== undefined) updateData.name = name;
    if (nameAr !== undefined) updateData.nameAr = nameAr;
    if (nameFr !== undefined) updateData.nameFr = nameFr;
    if (startDate !== undefined) updateData.startDate = new Date(startDate);
    if (endDate !== undefined) updateData.endDate = new Date(endDate);
    if (price !== undefined) updateData.price = String(price);

    const rawModule = module !== undefined ? module : modules;
    if (rawModule !== undefined) {
        const parsedModule = parseJsonArray(rawModule);
        const validModules = ["pos", "web", "app"];
        const filteredModule = parsedModule.filter((m) => validModules.includes(m)) as ("pos" | "web" | "app")[];
        if (filteredModule.length > 0) {
            updateData.module = filteredModule;
        }
    }

    const rawFoods = foods !== undefined ? foods : (foodIds !== undefined ? foodIds : food_ids);
    if (rawFoods !== undefined) {
        const consolidatedFoods = consolidateFoodsAndVariations(
            Array.isArray(foods) ? foods : (Array.isArray(rawFoods) && typeof rawFoods[0] === "object" ? rawFoods : []),
            rawFoods
        );
        const distinctFoodIds = consolidatedFoods.map((f) => f.foodId);

        if (distinctFoodIds.length === 0) {
            throw new BadRequest("At least one food item is required when updating foods");
        }

        // Verify all foods exist and belong to this restaurant
        const existingFoods = await db
            .select({ id: food.id })
            .from(food)
            .where(and(eq(food.restaurantid, restaurantId), inArray(food.id, distinctFoodIds), activeFoodCondition));

        if (existingFoods.length !== distinctFoodIds.length) {
            throw new BadRequest("One or more foods not found or do not belong to this restaurant");
        }

        await validateBundleOptionAddons(consolidatedFoods);

        updateData.foodIds = distinctFoodIds;

        // Delete existing offer_foods and insert updated rows
        await db.delete(offerFoods).where(eq(offerFoods.offerId, id));

        if (consolidatedFoods.length > 0) {
            const rows = consolidatedFoods.map((f) => {
                const rawVars = Array.isArray(f.variations) ? f.variations : [];
                const flatOptions = Array.from(
                    new Set(
                        rawVars.flatMap((v) =>
                            Array.isArray(v.options) ? v.options : []
                        ).map(String).filter(Boolean)
                    )
                );
                const flatAddons = Array.from(
                    new Set((Array.isArray(f.addonIds) ? f.addonIds : []).map(String).filter(Boolean))
                );
                return {
                    id: uuidv4(),
                    offerId: id,
                    foodId: f.foodId,
                    variations: rawVars,
                    optionIds: flatOptions,
                    addonIds: flatAddons,
                    quantity: f.quantity || 1,
                };
            });
            await db.insert(offerFoods).values(rows);
        }
    }

    const rawBranchIds = branchIds !== undefined ? branchIds : branch_ids;
    if (rawBranchIds !== undefined) {
        const parsedBranchIds = parseJsonArray(rawBranchIds);
        if (parsedBranchIds.length > 0) {
            const existingBranches = await db
                .select({ id: branches.id })
                .from(branches)
                .where(and(eq(branches.restaurantId, restaurantId), inArray(branches.id, parsedBranchIds)));

            if (existingBranches.length !== parsedBranchIds.length) {
                throw new BadRequest("One or more branches not found or do not belong to this restaurant");
            }
        }
        updateData.branchIds = parsedBranchIds;
    }

    if (status !== undefined) updateData.status = status;

    if (image !== undefined) {
        const updatedImage = await handleImageUpdate(req, existingOffer.image, image, "offers");
        updateData.image = updatedImage;
    }

    if (Object.keys(updateData).length > 0) {
        await db
            .update(offers)
            .set(updateData)
            .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)));
    }

    const [updatedOffer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    const [enriched] = await enrichOffersWithBranchesAndFoods([updatedOffer], restaurantId, lang);

    return SuccessResponse(res, {
        message: "Bundle updated successfully",
        data: enriched || updatedOffer,
    });
};

// ==========================================
// 5. Delete Offer (Deletes image file first)
// ==========================================
export const deleteOffer = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const { id } = req.params;

    const [existingOffer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    if (!existingOffer) {
        throw new NotFound("Bundle not found");
    }

    // Delete image file first before removing database record
    if (existingOffer.image) {
        await deleteImage(existingOffer.image);
    }

    await db
        .delete(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)));

    return SuccessResponse(res, {
        message: "Bundle deleted successfully",
    });
};

// ==========================================
// 6. Toggle Offer Status (Active / Inactive)
// ==========================================
export const toggleOfferStatus = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const { id } = req.params;

    const [existingOffer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    if (!existingOffer) {
        throw new NotFound("Bundle not found");
    }

    const newStatus = existingOffer.status === "active" ? "inactive" : "active";

    await db
        .update(offers)
        .set({ status: newStatus })
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)));

    return SuccessResponse(res, {
        message: `Bundle status changed to ${newStatus}`,
        data: { id, status: newStatus },
    });
};

// ==========================================
// 7. Get Branches of a Specific Offer
// ==========================================
export const getOfferBranches = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const { id } = req.params;

    const [offer] = await db
        .select({ branchIds: offers.branchIds })
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    if (!offer) {
        throw new NotFound("Bundle not found");
    }

    const branchIds = parseJsonArray(offer.branchIds);
    if (branchIds.length === 0) {
        return SuccessResponse(res, {
            message: "Bundle branches fetched successfully",
            data: [],
        });
    }

    const offerBranches = await db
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
                inArray(branches.id, branchIds)
            )
        );

    const formatted = offerBranches.map((b) => ({
        id: b.id,
        name: getLocalizedName(b, lang),
    }));

    return SuccessResponse(res, {
        message: "Bundle branches fetched successfully",
        data: formatted,
    });
};

// ==========================================
// 8. Get Foods of a Specific Offer
// ==========================================
export const getOfferFoods = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const { id } = req.params;

    const [offer] = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, id), eq(offers.restaurantId, restaurantId)))
        .limit(1);

    if (!offer) {
        throw new NotFound("Bundle not found");
    }

    const foodsMap = await fetchAndEnrichOfferFoods([id], lang);
    let result = foodsMap.get(id) || [];

    if (result.length === 0 && offer.foodIds) {
        const legacyFoodIds = parseJsonArray(offer.foodIds);
        if (legacyFoodIds.length > 0) {
            const legacyFoods = await db
                .select({
                    id: food.id,
                    name: food.name,
                    nameAr: food.nameAr,
                    nameFr: food.nameFr,
                    price: food.price,
                    image: food.image,
                })
                .from(food)
                .where(
                    and(
                        eq(food.restaurantid, restaurantId),
                        inArray(food.id, legacyFoodIds),
                        activeFoodCondition
                    )
                );

            result = legacyFoods.map((f) => ({
                id: f.id,
                foodId: f.id,
                name: getLocalizedName(f, lang),
                nameAr: f.nameAr,
                nameFr: f.nameFr,
                price: f.price,
                image: f.image,
                quantity: 1,
                variations: [],
                addons: [],
                addonIds: [],
            }));
        }
    }

    return SuccessResponse(res, {
        message: "Bundle foods fetched successfully",
        data: result,
    });
};

// ==========================================
// 9. Get All Active Branches for Selection
// ==========================================
export const getBranches = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);

    const myBranches = await db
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
        );

    const formatted = myBranches.map((b) => ({
        id: b.id,
        name: getLocalizedName(b, lang),
    }));

    return SuccessResponse(res, {
        message: "Branches fetched successfully",
        data: formatted,
    });
};

// ==========================================
// 10. Get All Foods for Selection
// ==========================================
export const getFoods = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const lang = extractLang(req);
    const params = { ...req.query, ...req.body };
    const { subcategory_id, search, name, nameAr, nameFr, status, all = "true" } = params;

    const page = Math.max(1, parseInt(params.page as string) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(params.limit as string) || 10));
    const offset = (page - 1) * limit;

    const conditions: any[] = [
        eq(food.restaurantid, restaurantId),
        isNull(food.deletedAt),
    ];

    if (subcategory_id && typeof subcategory_id === "string") {
        conditions.push(eq(food.subcategoryid, subcategory_id));
    }

    if (status && (status === "active" || status === "inactive")) {
        conditions.push(eq(food.status, status));
    }

    // General search across name, nameAr, nameFr
    if (search && typeof search === "string" && search.trim() !== "") {
        const term = `%${search.trim()}%`;
        conditions.push(
            or(
                like(food.name, term),
                like(food.nameAr, term),
                like(food.nameFr, term)
            ) as any
        );
    }

    // Specific field searches
    if (name && typeof name === "string" && name.trim() !== "") {
        conditions.push(like(food.name, `%${name.trim()}%`));
    }
    if (nameAr && typeof nameAr === "string" && nameAr.trim() !== "") {
        conditions.push(like(food.nameAr, `%${nameAr.trim()}%`));
    }
    if (nameFr && typeof nameFr === "string" && nameFr.trim() !== "") {
        conditions.push(like(food.nameFr, `%${nameFr.trim()}%`));
    }

    const isAll = all === "true" || all === true;

    const [totalCountResult, foodList] = await Promise.all([
        db
            .select({ count: count() })
            .from(food)
            .where(and(...conditions)),
        isAll
            ? db
                .select({
                    id: food.id,
                    name: food.name,
                    nameAr: food.nameAr,
                    nameFr: food.nameFr,
                    price: food.price,
                    image: food.image,
                    addonsId: food.addonsId,
                })
                .from(food)
                .where(and(...conditions))
                .orderBy(desc(food.createdAt))
            : db
                .select({
                    id: food.id,
                    name: food.name,
                    nameAr: food.nameAr,
                    nameFr: food.nameFr,
                    price: food.price,
                    image: food.image,
                    addonsId: food.addonsId,
                })
                .from(food)
                .where(and(...conditions))
                .orderBy(desc(food.createdAt))
                .limit(limit)
                .offset(offset),
    ]);

    const totalItems = Number(totalCountResult[0]?.count || 0);
    const totalPages = isAll ? 1 : Math.ceil(totalItems / limit);

    const foodIds = foodList.map((f) => f.id);
    const variationsList = foodIds.length > 0
        ? await db.select().from(foodVariations).where(inArray(foodVariations.foodId, foodIds))
        : [];

    const varIds = variationsList.map((v) => v.id);
    const optionsList = varIds.length > 0
        ? await db.select().from(variationOptions).where(inArray(variationOptions.variationId, varIds))
        : [];

    const addonLinksByOption = new Map<string, any[]>();
    for (const link of await loadOptionAddonLinks(db, optionsList.map((o) => o.id))) {
        if (link.status === "inactive") continue;
        const list = addonLinksByOption.get(link.optionId) ?? [];
        list.push({
            id: link.addonId,
            name: getLocalizedName(link, lang),
            nameAr: link.nameAr,
            nameFr: link.nameFr,
            price: effectiveLinkPrice(link).toFixed(2),
            isRequired: link.isRequired,
        });
        addonLinksByOption.set(link.optionId, list);
    }

    const optionsByVarId = new Map<string, typeof optionsList>();
    for (const opt of optionsList) {
        if (!optionsByVarId.has(opt.variationId)) {
            optionsByVarId.set(opt.variationId, []);
        }
        optionsByVarId.get(opt.variationId)!.push(opt);
    }

    const allAddonIds = Array.from(
        new Set(
            foodList.flatMap((f) => parseJsonArray(f.addonsId)).filter(Boolean)
        )
    );

    const addonsList = allAddonIds.length > 0
        ? await db
            .select({
                id: addons.id,
                name: addons.name,
                nameAr: addons.nameAr,
                nameFr: addons.nameFr,
                price: addons.price,
                status: addons.status,
                stock_type: addons.stock_type,
            })
            .from(addons)
            .where(inArray(addons.id, allAddonIds))
        : [];

    const addonsMap = new Map<string, any>();
    for (const a of addonsList) {
        addonsMap.set(a.id, {
            id: a.id,
            name: getLocalizedName(a, lang),
            nameAr: a.nameAr,
            nameFr: a.nameFr,
            price: a.price,
            status: a.status,
            stock_type: a.stock_type,
        });
    }

    const variationsByFoodId = new Map<string, any[]>();
    for (const v of variationsList) {
        if (!variationsByFoodId.has(v.foodId)) {
            variationsByFoodId.set(v.foodId, []);
        }
        const opts = (optionsByVarId.get(v.id) || []).map((o) => ({
            id: o.id,
            optionName: o.optionName,
            name: getLocalizedName(
                { name: o.optionName, nameAr: o.optionNameAr, nameFr: o.optionNameFr },
                lang
            ),
            additionalPrice: o.additionalPrice,
            isDefault: o.isDefault,
            status: o.status,
            addons: addonLinksByOption.get(o.id) || [],
        }));

        variationsByFoodId.get(v.foodId)!.push({
            id: v.id,
            name: getLocalizedName(v, lang),
            selectionType: v.selectionType,
            isRequired: v.isRequired,
            min: v.min,
            max: v.max,
            options: opts,
        });
    }

    const formatted = foodList.map((f) => {
        const foodAddonIds = parseJsonArray(f.addonsId);
        const foodAddons = foodAddonIds
            .map((aid) => addonsMap.get(aid))
            .filter(Boolean);

        return {
            id: f.id,
            name: getLocalizedName(f, lang),
            nameAr: f.nameAr,
            nameFr: f.nameFr,
            price: f.price,
            image: f.image,
            variations: variationsByFoodId.get(f.id) || [],
            addons: foodAddons,
        };
    });

    return SuccessResponse(res, {
        message: "Foods fetched successfully",
        data: formatted,
        pagination: {
            page: isAll ? 1 : page,
            limit: isAll ? totalItems : limit,
            totalItems,
            totalPages,
        },
    });
};
