import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { and, asc, eq, inArray, ne, or } from "drizzle-orm";
import { db } from "../models/connection";
import {
    addons, branches, branchMenuItems, categories, discountGroups, discounts, food, foodPricingOverrides, foodVariations, groupModules,
    noteItems, subcategories, variantPricingOverrides, variationOptions, type GroupModule,
} from "../models/schema";
import { AppError, ConflictError } from "../Errors";
import { getAvailableDiscounts } from "../utils/discount";
import { isOfferActiveNow } from "../controllers/pos/offer";
import { formatBranchModules } from "./branchModules.helper";
import { activeFoodCondition } from "./foodConditions";
import { parseJsonArray } from "./localization.helper";
import { effectiveLinkPrice, loadFoodOptionAddons, type FoodOptionAddons } from "./optionAddons.helper";
import { cascadeOverrideCondition, parsePrice, pickBestOverride, type ServiceModule } from "./pricing.overrides";

dayjs.extend(utc);
dayjs.extend(timezone);

export interface LocalNames { name: string; nameAr: string | null; nameFr: string | null }

export interface PosOption extends LocalNames {
    id: string;
    cents: number;
    priceMode: "fixed" | "per_weight";
    weightValue: string | null;
    isDefault: boolean;
}

export interface PosVariation extends LocalNames {
    id: string;
    required: boolean;
    multi: boolean;
    min: number | null;
    max: number | null;
    isWeightGroup: boolean;
    options: PosOption[];
}

export interface PosAddon extends LocalNames { id: string; cents: number }

export interface PosFood extends LocalNames {
    row: typeof food.$inferSelect;
    id: string;
    available: boolean;
    /** Menu price of this branch / order type / platform, before any discount. */
    cents: number;
    /** Price of the offer running now. */
    offerCents: number | null;
    variations: PosVariation[];
    /** Every active add-on this food can have, directly or through an option. */
    addons: Map<string, PosAddon>;
    directAddonIds: string[];
    optionAddons: FoodOptionAddons | undefined;
    noteItems: (LocalNames & { id: string })[];
}

const names = (r: { name: string; nameAr: string | null; nameFr: string | null }): LocalNames => ({
    name: r.name, nameAr: r.nameAr || null, nameFr: r.nameFr || null,
});

export const priceToCents = (value: string | number | null | undefined) => Math.round(parsePrice(value) * 100);

/** Product and variation prices of a platform. Add-ons keep their price. */
export const applyPlatform = (cents: number, platform: Pick<GroupModule, "percentageType" | "percentage"> | null) => {
    if (!platform) return cents;
    const change = Math.round((cents * Number(platform.percentage)) / 100);
    return Math.max(0, platform.percentageType === "increase" ? cents + change : cents - change);
};

/** The order type must be on in the branch, and the platform active. */
export const loadPosModule = async (
    restaurantId: string, branchId: string, orderType: ServiceModule, groupModuleId?: string | null
): Promise<GroupModule | null> => {
    const inactive = (message: string) => new ConflictError(message, { reason: "MODULE_INACTIVE" });
    const [branch] = await db.select({ modules: branches.modules }).from(branches).where(eq(branches.id, branchId)).limit(1);
    if (!branch || !formatBranchModules(branch.modules).includes(orderType)) {
        throw inactive(`${orderType} is switched off in this branch`);
    }
    if (!groupModuleId) return null;
    if (orderType !== "takeaway") throw new AppError("A platform order must be takeaway", 422, { reason: "PLATFORM_TAKEAWAY_ONLY" });
    const [platform] = await db.select().from(groupModules)
        .where(and(eq(groupModules.id, groupModuleId), eq(groupModules.restaurantId, restaurantId))).limit(1);
    if (!platform || platform.status !== "active") throw inactive("This platform is switched off");
    return platform;
};

/** The online helper doesn't look at the channel, so online-only discounts are removed here. */
export const getPosDiscounts = async (restaurantId: string) => {
    const [all, online] = await Promise.all([
        getAvailableDiscounts(restaurantId),
        db.select({ id: discountGroups.id }).from(discountGroups).innerJoin(discounts, eq(discounts.id, discountGroups.discountId))
            .where(or(eq(discounts.channel, "online"), eq(discountGroups.channel, "online"))),
    ]);
    const hidden = new Set(online.map((d) => d.id));
    return all.filter((d) => !hidden.has(d.discount.id));
};

/** A Date whose local hours and day are Cairo's, for isOfferActiveNow. */
export const cairoClock = (date: Date = new Date()) =>
    new Date(dayjs(date).tz("Africa/Cairo").format("YYYY-MM-DDTHH:mm:ss"));

/** One query per table, whatever the number of foods. The menu and the cart both price from here. */
export const loadPosCatalog = async (params: {
    restaurantId: string;
    branchId: string;
    orderType: ServiceModule;
    platform: GroupModule | null;
    /** undefined = the whole menu */
    foodIds?: string[];
}): Promise<{ foods: Map<string, PosFood>; categories: (typeof categories.$inferSelect)[] }> => {
    const { restaurantId, branchId, orderType, platform } = params;
    if (params.foodIds && params.foodIds.length === 0) return { foods: new Map(), categories: [] };

    const rows = await db.select({ food, category: categories, subStatus: subcategories.status, subDeleted: subcategories.isDeleted })
        .from(food)
        .innerJoin(categories, eq(food.categoryid, categories.id))
        .leftJoin(subcategories, eq(food.subcategoryid, subcategories.id))
        .where(and(
            eq(food.restaurantid, restaurantId), activeFoodCondition, eq(food.status, "active"), ne(food.channel, "online"),
            eq(categories.status, "active"), eq(categories.isDeleted, false),
            params.foodIds ? inArray(food.id, params.foodIds) : undefined,
        ))
        .orderBy(asc(food.order_level), asc(food.name));
    const list = rows.filter((r) => r.subStatus !== "inactive" && !r.subDeleted);
    const ids = list.map((r) => r.food.id);
    if (!ids.length) return { foods: new Map(), categories: [] };

    const [stock, foodPrices, variations, options, optionLinks] = await Promise.all([
        db.select().from(branchMenuItems).where(and(eq(branchMenuItems.branchId, branchId), inArray(branchMenuItems.foodId, ids))),
        db.select().from(foodPricingOverrides).where(and(
            inArray(foodPricingOverrides.foodId, ids), eq(foodPricingOverrides.status, "active"),
            ne(foodPricingOverrides.channel, "online"), cascadeOverrideCondition(foodPricingOverrides, branchId, orderType),
        )),
        db.select().from(foodVariations).where(and(inArray(foodVariations.foodId, ids), ne(foodVariations.channel, "online")))
            .orderBy(asc(foodVariations.createdAt), asc(foodVariations.id)),
        db.select({ option: variationOptions }).from(variationOptions)
            .innerJoin(foodVariations, eq(foodVariations.id, variationOptions.variationId))
            .where(and(inArray(foodVariations.foodId, ids), ne(variationOptions.channel, "online")))
            .orderBy(asc(variationOptions.createdAt), asc(variationOptions.id)),
        loadFoodOptionAddons(db, ids),
    ]);

    const optionIds = options.map((o) => o.option.id);
    const addonIds = [...new Set(list.flatMap((r) => parseJsonArray(r.food.addonsId)))];
    const noteGroupIds = [...new Set(list.map((r) => r.food.group_note_id).filter((x): x is string => !!x))];
    const [optionPrices, addonRows, noteRows] = await Promise.all([
        optionIds.length
            ? db.select().from(variantPricingOverrides).where(and(
                inArray(variantPricingOverrides.variantId, optionIds), eq(variantPricingOverrides.status, "active"),
                ne(variantPricingOverrides.channel, "online"), cascadeOverrideCondition(variantPricingOverrides, branchId, orderType),
            ))
            : [],
        addonIds.length
            ? db.select().from(addons).where(and(inArray(addons.id, addonIds), eq(addons.restaurantid, restaurantId)))
            : [],
        noteGroupIds.length
            ? db.select().from(noteItems).where(and(inArray(noteItems.group_note_id, noteGroupIds), eq(noteItems.status, "active")))
            : [],
    ]);

    const group = <T>(items: T[], key: (item: T) => string) => {
        const map = new Map<string, T[]>();
        for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
        return map;
    };
    const stockByFood = new Map(stock.map((s) => [s.foodId, s]));
    const pricesByFood = group(foodPrices, (p) => p.foodId);
    const pricesByOption = group(optionPrices, (p) => p.variantId);
    const variationsByFood = group(variations, (v) => v.foodId);
    const optionsByVariation = group(options.map((o) => o.option), (o) => o.variationId);
    const addonById = new Map(addonRows.map((a) => [a.id, a]));
    const notesByGroup = group(noteRows, (n) => n.group_note_id);

    // العروض تُحسب بتوقيت القاهرة مهما كان توقيت السيرفر
    const cairoNow = cairoClock();
    const foods = new Map<string, PosFood>();
    for (const { food: f } of list) {
        const branchRow = stockByFood.get(f.id);
        const directAddonIds = parseJsonArray(f.addonsId);
        const optionAddons = optionLinks.get(f.id);
        const foodAddons = new Map<string, PosAddon>();
        for (const id of directAddonIds) {
            const a = addonById.get(id);
            if (a && a.status !== "inactive") foodAddons.set(id, { id, ...names(a), cents: priceToCents(a.price) });
        }
        for (const link of optionAddons?.links ?? []) {
            if (link.status !== "inactive" && !foodAddons.has(link.addonId)) {
                foodAddons.set(link.addonId, {
                    id: link.addonId, ...names({ name: link.name, nameAr: link.nameAr, nameFr: link.nameFr }),
                    cents: priceToCents(effectiveLinkPrice(link)),
                });
            }
        }
        const best = pickBestOverride(pricesByFood.get(f.id) ?? []);
        const offerOn = f.offer_price !== null && isOfferActiveNow(f.offer_days, f.offer_start, f.offer_end, cairoNow);
        foods.set(f.id, {
            row: f, id: f.id, ...names(f),
            available: !f.isOutOfStock && branchRow?.status !== "inactive"
                && !(branchRow?.stockType === "limited" && (branchRow.stockQty ?? 0) <= 0),
            cents: applyPlatform(priceToCents(best ? best.price : f.price), platform),
            offerCents: offerOn ? applyPlatform(priceToCents(f.offer_price), platform) : null,
            variations: (variationsByFood.get(f.id) ?? []).filter((v) => v.status !== false).map((v) => ({
                id: v.id, ...names(v), required: !!v.isRequired, multi: v.selectionType === "multiple",
                min: v.min, max: v.max, isWeightGroup: v.isWeightGroup,
                options: (optionsByVariation.get(v.id) ?? []).filter((o) => o.status !== false).map((o) => {
                    const override = pickBestOverride(pricesByOption.get(o.id) ?? []);
                    return {
                        id: o.id, name: o.optionName, nameAr: o.optionNameAr || null, nameFr: o.optionNameFr || null,
                        cents: applyPlatform(priceToCents(override ? override.price : o.additionalPrice), platform),
                        priceMode: o.priceMode, weightValue: o.weightValue, isDefault: !!o.isDefault,
                    };
                }),
            })),
            addons: foodAddons, directAddonIds, optionAddons,
            noteItems: (f.group_note_id ? notesByGroup.get(f.group_note_id) ?? [] : []).map((n) => ({ id: n.id, ...names(n) })),
        });
    }

    const used = new Map(list.map((r) => [r.category.id, r.category]));
    const rank = { high: 0, medium: 1, low: 2 } as const;
    const sorted = [...used.values()].sort((a, b) =>
        rank[a.priority ?? "low"] - rank[b.priority ?? "low"] || a.name.localeCompare(b.name));
    return { foods, categories: sorted };
};

