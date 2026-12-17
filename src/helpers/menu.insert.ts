// =============================================================================
// Shared insert logic for subcategories and foods.
//
// createSubcategory / createFood and the bulk Excel import all write through
// these helpers, so defaults and child rows (variations, options, branch menu
// items) are created the same way everywhere.
//
// The helpers only write. Validation that needs the request (image upload,
// "is the image required?") or that reports errors differently (HTTP 400 vs.
// per-row import errors) stays with the caller; the shared rules live in
// ./menu.rules.ts.
// =============================================================================
import { eq } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import { BadRequest } from "../Errors/BadRequest";
import {
    subcategories,
    food,
    foodVariations,
    variationOptions,
    branches,
    branchMenuItems,
} from "../models/schema";
import { upsertFoodPricingOverride } from "./pricing.overrides";
import { saveOptionAddons, validateVariationOptionAddons } from "./optionAddons.helper";
import {
    FIXED_DISCOUNT_ON_GRAM_MESSAGE,
    isFixedDiscountOnGramFood,
    validateWeightGroupConfig,
} from "./weightPricing.helper";
import {
    FOOD_DEFAULTS,
    SUBCATEGORY_DEFAULTS,
    VARIATION_DEFAULTS,
    DiscountType,
    FoodStatus,
    FoodType,
    SelectionType,
    StockType,
    SubcategoryPriority,
    SubcategoryStatus,
} from "./menu.rules";

/** The `tx` object handed to a `db.transaction()` callback. */
export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Either the pool-backed `db` or an open transaction. */
export type DbExecutor = typeof db | DbTransaction;

// ----------------------------------------------------------------------------
// Subcategory
// ----------------------------------------------------------------------------
export interface SubcategoryInsertData {
    /** Optional pre-generated id; a uuid v4 is generated when omitted. */
    id?: string;
    name: string;
    categoryId: string;
    nameAr?: string | null;
    nameFr?: string | null;
    image?: string | null;
    addonsIds?: string[] | null;
    priority?: SubcategoryPriority | null;
    status?: SubcategoryStatus | null;
    /** `undefined` falls back to the default (0); `null` is stored as-is. */
    orderLevel?: number | null;
    hiddenprice?: boolean | null;
}

/** Inserts one subcategory for the restaurant and returns its id. */
export async function insertSubcategory(
    executor: DbExecutor,
    restaurantId: string,
    data: SubcategoryInsertData
): Promise<string> {
    const id = data.id ?? uuidv4();

    await executor.insert(subcategories).values({
        id,
        name: data.name,
        nameAr: data.nameAr,
        nameFr: data.nameFr,
        image: data.image,
        categoryId: data.categoryId,
        restaurantId,
        addonsIds: data.addonsIds || [],
        priority: data.priority || SUBCATEGORY_DEFAULTS.priority,
        order_Level: data.orderLevel !== undefined ? data.orderLevel : SUBCATEGORY_DEFAULTS.orderLevel,
        hiddenprice: data.hiddenprice ?? SUBCATEGORY_DEFAULTS.hiddenprice,
        status: data.status || SUBCATEGORY_DEFAULTS.status,
    });

    return id;
}

// ----------------------------------------------------------------------------
// Food
// ----------------------------------------------------------------------------
export interface FoodVariationOptionInput {
    optionName: string;
    optionNameAr?: string;
    optionNameFr?: string;
    additionalPrice?: string | number | null;
    priceMode?: "fixed" | "per_weight" | null;
    /** Weight-group options only: the weight in the food's weight_unit (e.g. "0.500"). */
    weightValue?: string | number | null;
    /** Addons offered only with this option; price null = the addon's main price. */
    addons?: Array<{ addonId: string; price?: string | number | null; isRequired?: boolean }> | null;
}

export interface FoodVariationInput {
    name: string;
    nameAr?: string;
    nameFr?: string;
    isRequired?: boolean | null;
    selectionType?: SelectionType | null;
    min?: number | null;
    max?: number | null;
    /** The weight choices of a weighted food (at most one, single-select). */
    isWeightGroup?: boolean | null;
    options?: FoodVariationOptionInput[];
}

export interface FoodBranchInput {
    branchId?: string;
    status?: string;
    price?: string | number | null;
}

export interface FoodInsertData {
    /** Optional pre-generated id; a uuid v4 is generated when omitted. */
    id?: string;
    name: string;
    nameAr?: string;
    nameFr?: string;
    description: string;
    descriptionAr?: string;
    descriptionFr?: string;
    /** `food.image` is NOT NULL: pass "" when there is no image. */
    image: string;
    categoryid: string;
    subcategoryid?: string | null;
    foodtype?: FoodType | null;
    Nutrition?: string | null;
    allergen_ingredients?: string | null;
    is_Halal?: boolean | null;
    /** Already validated addon ids that belong to the restaurant. */
    addonsIds: string[];
    startTime?: string | null;
    endTime?: string | null;
    search_tags?: string | null;
    /** Decimal as a string, e.g. "12.50". */
    price: string;
    discount_type?: DiscountType | null;
    discount_value?: string | null;
    Maximum_Purchase?: number | null;
    stock_type?: StockType | null;
    status?: FoodStatus | null;
    isOutOfStock?: boolean | null;
    points?: number | null;
    order_level?: number | null;
    hiddenprice?: boolean | null;
    sold_by?: "unit" | "weight" | null;
    weight_unit?: "kg" | "gm" | null;
    /** Weighted foods only; default true. false requires a weight group. */
    allow_custom_weight?: boolean | null;
    channel?: "all" | "online" | "pos" | null;
    variations?: FoodVariationInput[];
    /** Branch availability rows (branchMenuItems), optionally with a branch price. */
    branches?: FoodBranchInput[];
}

/**
 * Inserts one food with its variations, variation options and branch menu
 * items, and returns the food id. Call it with a transaction so a failure in a
 * child row rolls back the food as well.
 */
export async function insertFood(
    executor: DbExecutor,
    restaurantId: string,
    data: FoodInsertData
): Promise<string> {
    const foodId = data.id ?? uuidv4();

    // Weight-group rules and the fixed-discount rule (same for manual create and the bulk import).
    if (isFixedDiscountOnGramFood({
        soldBy: data.sold_by, weightUnit: data.weight_unit, discountType: data.discount_type, discountValue: data.discount_value,
    })) {
        throw new BadRequest(FIXED_DISCOUNT_ON_GRAM_MESSAGE);
    }
    const weightConfig = validateWeightGroupConfig({
        soldBy: data.sold_by || "unit",
        weightUnit: data.weight_unit,
        allowCustomWeight: data.allow_custom_weight,
        variations: data.variations || [],
    });
    const optionAddons = await validateVariationOptionAddons(executor, restaurantId, data.variations);

    await executor.insert(food).values({
        id: foodId,
        name: data.name,
        nameAr: data.nameAr,
        nameFr: data.nameFr,
        description: data.description,
        descriptionAr: data.descriptionAr,
        descriptionFr: data.descriptionFr,
        image: data.image,
        restaurantid: restaurantId,
        categoryid: data.categoryid,
        subcategoryid: data.subcategoryid || null,
        foodtype: data.foodtype || FOOD_DEFAULTS.foodtype,
        Nutrition: data.Nutrition || null,
        allergen_ingredients: data.allergen_ingredients || null,
        is_Halal: data.is_Halal ?? FOOD_DEFAULTS.isHalal,
        addonsId: data.addonsIds,
        startTime: data.startTime || null,
        endTime: data.endTime || null,
        search_tags: data.search_tags || null,
        price: data.price,
        discount_type: data.discount_type || FOOD_DEFAULTS.discountType,
        discount_value: data.discount_value || null,
        Maximum_Purchase: data.Maximum_Purchase || null,
        stock_type: data.stock_type || FOOD_DEFAULTS.stockType,
        status: data.status || FOOD_DEFAULTS.status,
        isOutOfStock: data.isOutOfStock ?? FOOD_DEFAULTS.isOutOfStock,
        points: data.points ?? FOOD_DEFAULTS.points,
        order_level: data.order_level ?? 0,
        hiddenprice: data.hiddenprice ?? FOOD_DEFAULTS.hiddenprice,
        sold_by: data.sold_by || "unit",
        weight_unit: data.sold_by === "weight" ? (data.weight_unit || null) : null,
        allow_custom_weight: weightConfig.allowCustomWeight,
        channel: (data.channel && ["all", "online", "pos"].includes(data.channel)) ? data.channel : "all",
    });

    // Variations and their options
    const variations = data.variations;
    if (variations && Array.isArray(variations) && variations.length > 0) {
        for (const [variationIndex, variation] of variations.entries()) {
            const variationId = uuidv4();
            const weightGroup = weightConfig.weightGroups.get(variationIndex);

            await executor.insert(foodVariations).values({
                id: variationId,
                foodId,
                name: variation.name,
                nameAr: variation.nameAr,
                nameFr: variation.nameFr,
                isRequired: weightGroup ? weightGroup.isRequired : (variation.isRequired ?? VARIATION_DEFAULTS.isRequired),
                selectionType: weightGroup ? weightGroup.selectionType : (variation.selectionType || VARIATION_DEFAULTS.selectionType),
                min: weightGroup ? null : (variation.min || null),
                max: weightGroup ? null : (variation.max || null),
                isWeightGroup: Boolean(weightGroup),
            });

            if (variation.options && Array.isArray(variation.options)) {
                const optionsToInsert = variation.options.map((option, optionIndex) => {
                    const mode = option.priceMode || "fixed";
                    if (mode === "per_weight" && data.sold_by !== "weight") {
                        throw new BadRequest("per_weight price_mode is only allowed on weight-based products");
                    }
                    const addPrice = option.additionalPrice?.toString() || "0";
                    const p = parseFloat(addPrice);
                    if (isNaN(p) || p < 0) {
                        throw new BadRequest("Option additional price must be greater than or equal to 0");
                    }
                    return {
                        id: uuidv4(),
                        variationId,
                        optionName: option.optionName,
                        optionNameAr: option.optionNameAr,
                        optionNameFr: option.optionNameFr,
                        additionalPrice: addPrice,
                        priceMode: mode,
                        weightValue: weightConfig.weightValues.get(`${variationIndex}:${optionIndex}`) ?? null,
                    };
                });

                if (optionsToInsert.length > 0) {
                    await executor.insert(variationOptions).values(optionsToInsert);
                    for (const [optionIndex, option] of optionsToInsert.entries()) {
                        const links = optionAddons.get(`${variationIndex}:${optionIndex}`);
                        if (links?.length) await saveOptionAddons(executor, option.id, links);
                    }
                }
            }
        }
    }

    // Branch menu items (only for branches that belong to this restaurant)
    const incomingBranches = data.branches;
    if (Array.isArray(incomingBranches) && incomingBranches.length > 0) {
        const restaurantBranches = await executor
            .select({ id: branches.id })
            .from(branches)
            .where(eq(branches.restaurantId, restaurantId));
        const restaurantBranchIds = new Set(restaurantBranches.map((b) => b.id));

        for (const b of incomingBranches) {
            if (!b.branchId || !restaurantBranchIds.has(b.branchId)) continue;
            await executor.insert(branchMenuItems).values({
                id: uuidv4(),
                branchId: b.branchId,
                foodId,
                status: b.status === "inactive" ? "inactive" : "active",
            });
            if (b.price !== undefined && b.price !== null && b.price !== "") {
                await upsertFoodPricingOverride(executor, {
                    foodId,
                    branchId: b.branchId,
                    serviceModule: null,
                    price: String(b.price),
                });
            }
        }
    }

    return foodId;
}
