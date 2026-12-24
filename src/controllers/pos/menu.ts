import { createHash } from "crypto";
import { Request, Response } from "express";
import { SuccessResponse } from "../../utils/response";
import { extractLang, getLocalizedName, type Language } from "../../helpers/localization.helper";
import { fromCents } from "../../helpers/money.helper";
import { effectiveLinkPrice } from "../../helpers/optionAddons.helper";
import { cachedPosMenu, secondsToNextPriceChange } from "../../helpers/posMenuCache.helper";
import { getPosDiscounts, loadPosCatalog, loadPosModule, priceToCents } from "../../helpers/posCatalog.helper";
import type { GroupModule } from "../../models/schema";
import type { ServiceModule } from "../../helpers/pricing.overrides";
import { applyPriorityDiscount } from "../../utils/discount";
import { getCashier } from "../../middlewares/cashierAuth";

type MenuParams = { restaurantId: string; branchId: string; orderType: ServiceModule; platform: GroupModule | null; lang: Language };

const buildMenu = async ({ restaurantId, branchId, orderType, platform, lang }: MenuParams) => {
    const [{ foods, categories }, discounts] = await Promise.all([
        loadPosCatalog({ restaurantId, branchId, orderType, platform }),
        getPosDiscounts(restaurantId),
    ]);

    const data = {
        categories: categories.map((c, i) => ({ id: c.id, name: getLocalizedName(c, lang), image: c.Image, sort: i + 1 })),
        foods: [...foods.values()].map((f) => {
            // الخصومات التي لها حد أدنى للطلب تظهر في السلة فقط
            const finalPrice = f.offerCents ?? Math.round(applyPriorityDiscount(
                { id: f.id, discountType: f.row.discount_type, discountValue: f.row.discount_value }, f.cents / 100, 0, discounts,
                { remainingMaxDiscounts: new Map(), appliedDiscounts: new Set() }, true
            ).price * 100);
            return {
                id: f.id,
                categoryId: f.row.categoryid,
                subcategoryId: f.row.subcategoryid,
                name: getLocalizedName(f, lang),
                image: f.row.image,
                price: fromCents(f.cents),
                finalPrice: fromCents(finalPrice),
                soldBy: f.row.sold_by,
                weightUnit: f.row.sold_by === "weight" ? f.row.weight_unit ?? "kg" : null,
                allowCustomWeight: f.row.allow_custom_weight,
                maxQuantity: f.row.Maximum_Purchase || null,
                available: f.available,
                variations: f.variations.map((v) => ({
                    id: v.id, name: getLocalizedName(v, lang), required: v.required, multi: v.multi, min: v.min, max: v.max,
                    options: v.options.map((o) => ({
                        id: o.id, name: getLocalizedName(o, lang), price: fromCents(o.cents), priceMode: o.priceMode,
                        weightValue: o.weightValue, isDefault: o.isDefault,
                        // تظهر فقط عند اختيار هذا الاختيار
                        addons: (f.optionAddons?.links ?? []).filter((l) => l.optionId === o.id && l.status !== "inactive").map((l) => ({
                            id: l.addonId, name: getLocalizedName(l, lang),
                            price: fromCents(priceToCents(effectiveLinkPrice(l))), required: !!l.isRequired,
                        })),
                    })),
                })),
                addons: f.directAddonIds.flatMap((id) => {
                    const a = f.addons.get(id);
                    return a ? [{ id, name: getLocalizedName(a, lang), price: fromCents(a.cents) }] : [];
                }),
                noteGroupIds: f.row.group_note_id ? [f.row.group_note_id] : [],
                noteItems: f.noteItems.map((n) => ({ id: n.id, name: getLocalizedName(n, lang) })),
                offer: f.offerCents === null ? null : { price: fromCents(f.offerCents), startTime: f.row.offer_start, endTime: f.row.offer_end },
            };
        }),
    };
    // يتغير فقط عندما يتغير محتوى المنيو
    const version = createHash("sha1").update(JSON.stringify(data)).digest("hex").slice(0, 16);
    return { menu: { version, ...data }, seconds: await secondsToNextPriceChange(foods.values()) };
};

// GET /menu?orderType=&groupModuleId=&lang= — السعر قد يختلف حسب نوع الطلب
export const getMenu = async (req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const lang = extractLang(req);
    const groupModuleId = (req.query.groupModuleId as string | undefined) || null;
    const orderType = groupModuleId ? "takeaway" : (req.query.orderType as ServiceModule | undefined) ?? "takeaway";

    const platform = groupModuleId ? await loadPosModule(restaurantId, branchId, "takeaway", groupModuleId) : null;
    const menu = await cachedPosMenu(restaurantId, [branchId, orderType, groupModuleId, lang],
        () => buildMenu({ restaurantId, branchId, orderType, platform, lang }));
    return SuccessResponse(res, { message: "Menu fetched successfully", data: menu });
};
