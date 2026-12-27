// Restaurant admin edits the items of a customer's order. Rules: docs/order-edit.md
import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../models/connection";
import {
    addons,
    branchSubcategories,
    coupons,
    couponUsages,
    discountGroups,
    firstOrderDiscounts,
    firstOrderDiscountUsages,
    food,
    foodPricingOverrides,
    foodVariations,
    freeDeliveryOffers,
    orderItems,
    orders,
    paymentMethods,
    restaurantBusinessPlans,
    restaurantSettings,
    restaurantZoneDeliveryFees,
    shippingZones,
    userWallets,
    userWalletTransactions,
    variantPricingOverrides,
    variationOptions,
} from "../models/schema";
import { AppError, BadRequest, ConflictError, ForbiddenError, NotFound } from "../Errors";
import { expandAndNormalizeVariationInputs, validateFoodVariationsSelection } from "../helpers/cartVariationValidation.helper";
import { getUnavailableBranchesForFoods } from "../helpers/food.helper";
import { activeFoodCondition } from "../helpers/foodConditions";
import { parseJsonArray } from "../helpers/localization.helper";
import { getAddonIds, loadFoodOptionAddons, resolveOptionAddons } from "../helpers/optionAddons.helper";
import {
    applyCoupon,
    changeQuantity,
    discountWithoutManual,
    EDITABLE_ORDER_STATUSES,
    firstOrderAmount,
    getOptionIds,
    manualDiscountAmount,
    orderTotal,
    priceLine,
    resolveDeliveryFee,
    roundMoney,
    sameIds,
    toNumber,
    type ManualDiscount,
} from "../helpers/orderEdit.rules";
import { isPosOrder } from "../helpers/posOrderDetails.helper";
import { parsePrice, pickBestOverride } from "../helpers/pricing.overrides";
import { resolveOrderTaxes } from "../helpers/tax.helper";
import { validateWeightInput } from "../helpers/weightPricing.helper";
import type { EditOrderInput } from "../validation/admin/order";
import { formatProductsWithDiscounts, type ResolvedProduct } from "./discount.service";
import { mapOrderSourceToPlatformType } from "./restaurantWalletService";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type OrderRow = typeof orders.$inferSelect;
type ItemRow = typeof orderItems.$inferSelect;
type ItemInput = EditOrderInput["items"][number];

export interface OrderEditor {
    restaurantId: string;
    /** Set when the admin works in one branch only. */
    branchId?: string | null;
}

const unprocessable = (message: string, reason: string, extra: object = {}) => new AppError(message, 422, { reason, ...extra });

// ─── Loading and guards ──────────────────────────────────────────────────

const loadEditableOrder = async (orderId: string, editor: OrderEditor) => {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order || order.restaurantId !== editor.restaurantId) throw new NotFound("Order not found");
    if (editor.branchId && order.branchId !== editor.branchId) {
        throw new ForbiddenError("You can only edit orders of your branch");
    }

    const [settings] = await db
        .select({ canEditOrder: restaurantSettings.canEditOrder })
        .from(restaurantSettings)
        .where(eq(restaurantSettings.restaurantId, order.restaurantId))
        .limit(1);
    if (!settings?.canEditOrder) throw new BadRequest("Order editing is disabled for this restaurant");

    if (await isPosOrder(db, order.id)) {
        throw new ConflictError("This is a POS order. Change it from the POS", { reason: "POS_ORDER" });
    }
    if (!EDITABLE_ORDER_STATUSES.includes(order.status as string) || ["picked_up", "delivered"].includes(order.shippingStatus as string)) {
        throw new ConflictError(`An order that is ${order.status} can't be edited. Only pending and accepted orders can`, {
            reason: "ORDER_NOT_EDITABLE",
            status: order.status,
        });
    }
    if (order.paymentStatus && order.paymentStatus !== "paid") {
        throw new ConflictError("This order is still waiting for its online payment", { reason: "PAYMENT_PENDING" });
    }
    if (order.isPointsRedeemed || order.redeemCode?.trim()) {
        throw new ConflictError("An order paid with points can't be edited", { reason: "POINTS_ORDER" });
    }
    // The items of a bundle are not marked on the order, so its price can't be split safely
    if (order.isBundle || order.offerId) {
        throw new ConflictError("An order with a bundle offer can't be edited", { reason: "BUNDLE_ORDER" });
    }

    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
    return { order, items };
};

/** How the order was paid. "online" = visa / gateway money already taken, so the order can't be edited. */
const resolvePayment = async (order: OrderRow): Promise<"cash" | "wallet" | "online"> => {
    const [walletTx] = await db
        .select({ id: userWalletTransactions.id })
        .from(userWalletTransactions)
        .where(and(
            eq(userWalletTransactions.reference, order.orderNumber),
            eq(userWalletTransactions.transactionType, "order_payment")
        ))
        .limit(1);
    if (walletTx) return "wallet";
    if (order.paymentGateway) return "online";
    if (!order.paymentMethod) return "cash";

    const [method] = await db.select().from(paymentMethods).where(eq(paymentMethods.id, order.paymentMethod)).limit(1);
    const name = (method?.name ?? order.paymentMethod).toLowerCase();
    return name === "cash" || name === "cash_on_delivery" || method?.nameAr === "الدفع عند الاستلام" ? "cash" : "online";
};

// ─── Items ───────────────────────────────────────────────────────────────

/** A line that needs the live menu: new, or an ordered line whose options / addons / weight changed. */
interface LiveRequest {
    index: number;
    item?: ItemRow;
    foodId: string;
    quantity: number;
    weight: number | string | null;
    /** The weight comes from the saved line, so a newly chosen weight option replaces it. */
    weightIsSaved: boolean;
    variations: any[];
    addons: any[];
    note: string | null;
}

interface PlannedLine {
    /** null = insert, otherwise the order item to update. */
    id: string | null;
    /** false = nothing changes on this order item. */
    changed: boolean;
    values: Omit<typeof orderItems.$inferInsert, "id" | "orderId">;
    /** What discount groups took off this line (first-order discounts are compared with it). */
    groupSaving: number;
    product?: ResolvedProduct;
}

/** Validates and prices lines on the live menu, with the same rules as the customer's cart and checkout. */
const priceLiveLines = async (requests: LiveRequest[], order: OrderRow): Promise<Map<number, PlannedLine>> => {
    const result = new Map<number, PlannedLine>();
    if (requests.length === 0) return result;

    const { restaurantId, branchId } = order;
    const serviceModule = order.orderType ?? "delivery";
    const foodIds = [...new Set(requests.map((r) => r.foodId))];
    const addonIds = [...new Set(requests.flatMap((r) => getAddonIds(r.addons)))];

    const [foods, variations, optionAddons, addonRows, foodOverrides, blockedBranches] = await Promise.all([
        db.select().from(food).where(and(inArray(food.id, foodIds), eq(food.restaurantid, restaurantId), activeFoodCondition)),
        db.select().from(foodVariations).where(inArray(foodVariations.foodId, foodIds)),
        loadFoodOptionAddons(db, foodIds),
        addonIds.length ? db.select().from(addons).where(inArray(addons.id, addonIds)) : [],
        db.select().from(foodPricingOverrides)
            .where(and(inArray(foodPricingOverrides.foodId, foodIds), eq(foodPricingOverrides.status, "active"))),
        getUnavailableBranchesForFoods(foodIds),
    ]);

    const variationIds = variations.map((v) => v.id);
    const options = variationIds.length
        ? await db.select().from(variationOptions).where(inArray(variationOptions.variationId, variationIds))
        : [];
    const optionIds = options.map((o) => o.id);
    const subcategoryIds = [...new Set(foods.map((f) => f.subcategoryid).filter((id): id is string => Boolean(id)))];
    const [optionOverrides, closedSubcategories] = await Promise.all([
        optionIds.length
            ? db.select().from(variantPricingOverrides)
                .where(and(inArray(variantPricingOverrides.variantId, optionIds), eq(variantPricingOverrides.status, "active")))
            : [],
        branchId && subcategoryIds.length
            ? db.select({ id: branchSubcategories.subcategoryId }).from(branchSubcategories).where(and(
                eq(branchSubcategories.branchId, branchId),
                inArray(branchSubcategories.subcategoryId, subcategoryIds),
                eq(branchSubcategories.status, "inactive")
            ))
            : [],
    ]);

    // Same cascade as the customer's app: (branch, module) → (branch) → (module) → general → the menu price
    const livePrice = <T extends { branchId: string | null; serviceModule: string | null; status: any; price: any }>(rows: T[], menuPrice: unknown) => {
        const best = pickBestOverride(rows.filter((r) =>
            (!r.branchId || r.branchId === branchId) && (!r.serviceModule || r.serviceModule === serviceModule)
        ));
        return parsePrice(best ? best.price : (menuPrice as string));
    };

    const foodMap = new Map(foods.map((f) => [f.id, f]));
    const variationMap = new Map(variations.map((v) => [v.id, v]));
    const optionMap = new Map(options.map((o) => [o.id, o]));
    const addonMap = new Map(addonRows.map((a) => [a.id, a]));
    const closed = new Set(closedSubcategories.map((s) => s.id));

    const resolveOne = (request: LiveRequest) => {
        const row = foodMap.get(request.foodId);
        if (!row) throw new BadRequest("This product was not found in your restaurant");
        if (row.status === "inactive" || row.isOutOfStock) throw new BadRequest(`"${row.name}" is currently out of stock`);
        if (branchId && blockedBranches.get(row.id)?.some((b) => b.id === branchId)) {
            throw new BadRequest(`"${row.name}" is currently unavailable in the order's branch`);
        }
        if (row.subcategoryid && closed.has(row.subcategoryid)) {
            throw new BadRequest(`The category of "${row.name}" is not available in the order's branch`);
        }

        const foodVars = variations.filter((v) => v.foodId === row.id);
        const { normalizedSelections, selectedWeightOptions } = validateFoodVariationsSelection({
            dbVariations: foodVars,
            dbOptions: options.filter((o) => variationMap.get(o.variationId)?.foodId === row.id),
            selectedVariations: expandAndNormalizeVariationInputs(request.variations),
        });
        const pickedWeight = selectedWeightOptions.some((o) => o.isWeightGroup);
        const weight = validateWeightInput(
            row,
            request.weightIsSaved && pickedWeight ? null : request.weight,
            selectedWeightOptions
        );

        const lineVariations = normalizedSelections.map((s) => {
            const option = optionMap.get(s.optionId)!;
            const variation = variationMap.get(option.variationId)!;
            const price = livePrice(optionOverrides.filter((o) => o.variantId === option.id), option.additionalPrice).toFixed(2);
            return {
                variationId: variation.id,
                variationName: variation.name,
                variationNameAr: variation.nameAr,
                variationNameFr: variation.nameFr,
                optionId: option.id,
                optionName: option.optionName,
                optionNameAr: option.optionNameAr,
                optionNameFr: option.optionNameFr,
                price,
                additionalPrice: price,
                priceMode: option.priceMode ?? "fixed",
            };
        });

        const chosenAddonIds = getAddonIds(request.addons);
        if (chosenAddonIds.length !== request.addons.length) throw new BadRequest("Each addon must have a valid addonId");
        const linked = resolveOptionAddons({
            config: optionAddons.get(row.id),
            selectedOptionIds: lineVariations.map((v) => v.optionId),
            addonIds: chosenAddonIds,
        });
        if (linked.error) throw new BadRequest(linked.error);
        const allowed = parseJsonArray(row.addonsId).map(String);
        const lineAddons = chosenAddonIds.map((id) => {
            const addon = addonMap.get(id);
            if (!addon || addon.restaurantid !== restaurantId) throw new BadRequest("An addon was not found in your restaurant");
            if (allowed.length && !allowed.includes(id) && !linked.prices.has(id)) {
                throw new BadRequest(`Addon "${addon.name}" is not available for "${row.name}"`);
            }
            if (addon.status === "inactive") throw new BadRequest(`Addon "${addon.name}" is currently unavailable`);
            return {
                addonId: addon.id,
                name: addon.name,
                nameAr: addon.nameAr,
                nameFr: addon.nameFr,
                price: (linked.prices.get(id) ?? toNumber(addon.price)).toFixed(2),
            };
        });

        return {
            request, row, weight, lineVariations, lineAddons,
            menuPrice: livePrice(foodOverrides.filter((o) => o.foodId === row.id), row.price),
        };
    };

    // Report every wrong line at once
    const resolved: ReturnType<typeof resolveOne>[] = [];
    const errors: { index: number; orderItemId: string | null; foodId: string; message: string }[] = [];
    for (const request of requests) {
        try {
            resolved.push(resolveOne(request));
        } catch (err) {
            if (!(err instanceof AppError)) throw err;
            errors.push({ index: request.index, orderItemId: request.item?.id ?? null, foodId: request.foodId, message: err.message });
        }
    }
    if (errors.length) throw unprocessable(errors[0].message, "INVALID_ITEMS", { items: errors });

    const products = await formatProductsWithDiscounts(
        resolved.map(({ row, menuPrice }) => ({
            id: row.id, price: menuPrice, discountId: row.discountId,
            discountType: row.discount_type, discountValue: row.discount_value,
        })),
        restaurantId
    );

    resolved.forEach(({ request, row, weight, lineVariations, lineAddons }, i) => {
        const product: ResolvedProduct = products[i];
        const line = { weight, quantity: request.quantity, variations: lineVariations, addons: lineAddons };
        const priced = priceLine({ ...line, base: product.finalPrice });
        const groupSaving = product.appliedDiscountId
            ? roundMoney(priceLine({ ...line, base: product.originalPrice }).totalPrice - priced.totalPrice)
            : 0;
        result.set(request.index, {
            id: request.item?.id ?? null,
            changed: true,
            groupSaving,
            product,
            values: {
                foodId: row.id,
                quantity: request.quantity,
                basePrice: product.finalPrice.toFixed(2),
                variationsPrice: priced.variationsPrice.toFixed(2),
                addonsPrice: priced.addonsPrice.toFixed(2),
                totalPrice: priced.totalPrice.toFixed(2),
                variations: lineVariations,
                addons: lineAddons,
                note: request.note,
                orderedWeight: weight === null ? null : weight.toFixed(3),
                finalWeight: null,
                weightUnit: weight === null ? null : row.weight_unit,
            },
        });
    });
    return result;
};

/** More of a product that is already ordered still needs the product to be available. */
const assertCanAddMore = async (lines: { index: number; item: ItemRow }[], order: OrderRow) => {
    if (lines.length === 0) return;
    const foodIds = [...new Set(lines.map((l) => l.item.foodId))];
    const [foods, blocked] = await Promise.all([
        db.select({ id: food.id, name: food.name, status: food.status, isOutOfStock: food.isOutOfStock, isDeleted: food.isDeleted })
            .from(food).where(inArray(food.id, foodIds)),
        getUnavailableBranchesForFoods(foodIds),
    ]);
    const errors = lines.flatMap(({ index, item }) => {
        const row = foods.find((f) => f.id === item.foodId);
        const available = row && !row.isDeleted && row.status !== "inactive" && !row.isOutOfStock
            && !blocked.get(row.id)?.some((b) => b.id === order.branchId);
        return available ? [] : [{
            index, orderItemId: item.id, foodId: item.foodId,
            message: `"${row?.name ?? "This product"}" is currently unavailable, so its quantity can't be increased`,
        }];
    });
    if (errors.length) throw unprocessable(errors[0].message, "INVALID_ITEMS", { items: errors });
};

const planLines = async (input: ItemInput[], items: ItemRow[], order: OrderRow): Promise<PlannedLine[]> => {
    const itemMap = new Map(items.map((i) => [i.id, i]));
    const planned = new Map<number, PlannedLine>();
    const live: LiveRequest[] = [];
    const increased: { index: number; item: ItemRow }[] = [];

    input.forEach((line, index) => {
        if (!line.orderItemId) {
            live.push({
                index, foodId: line.foodId!, quantity: line.quantity, weight: line.weight ?? null, weightIsSaved: false,
                variations: line.variations ?? [], addons: line.addons ?? [], note: line.note || null,
            });
            return;
        }

        const item = itemMap.get(line.orderItemId);
        if (!item) throw new BadRequest(`Item ${line.orderItemId} is not on this order. Please refresh the order`);
        if (line.foodId && line.foodId !== item.foodId) {
            throw new BadRequest("The product of an order item can't be changed. Remove the item and add the new product");
        }

        const savedVariations = parseJsonArray(item.variations);
        const savedAddons = parseJsonArray(item.addons);
        const savedWeight = item.finalWeight ?? item.orderedWeight;
        const note = line.note === undefined ? item.note : line.note || null;
        const newOptions = line.variations !== undefined
            && !sameIds(getOptionIds(expandAndNormalizeVariationInputs(line.variations)), getOptionIds(savedVariations));
        const newAddons = line.addons !== undefined && !sameIds(getAddonIds(line.addons), getAddonIds(savedAddons));
        const newWeight = line.weight != null
            && ![item.finalWeight, item.orderedWeight].some((w) => w !== null && Number(w) === line.weight);

        // The customer approved this exact weight and price
        if (item.finalWeight !== null && (newOptions || newAddons || newWeight || line.quantity !== item.quantity)) {
            throw new ConflictError("An item the customer approved after weighing can only be kept or removed", {
                reason: "WEIGHED_ITEM_LOCKED", orderItemId: item.id,
            });
        }

        if (newOptions || newAddons || newWeight) {
            live.push({
                index, item, foodId: item.foodId, quantity: line.quantity,
                weight: newWeight ? line.weight! : savedWeight, weightIsSaved: !newWeight,
                variations: line.variations ?? savedVariations, addons: line.addons ?? savedAddons, note,
            });
            return;
        }

        if (line.quantity > item.quantity) increased.push({ index, item });
        const priced = changeQuantity(item, line.quantity);
        planned.set(index, {
            id: item.id,
            changed: line.quantity !== item.quantity || note !== item.note,
            groupSaving: 0,
            values: {
                foodId: item.foodId,
                quantity: line.quantity,
                basePrice: item.basePrice,
                variationsPrice: priced.variationsPrice.toFixed(2),
                addonsPrice: priced.addonsPrice.toFixed(2),
                totalPrice: priced.totalPrice.toFixed(2),
                variations: savedVariations,
                addons: savedAddons,
                note,
                orderedWeight: item.orderedWeight,
                finalWeight: item.finalWeight,
                weightUnit: item.weightUnit,
            },
        });
    });

    await assertCanAddMore(increased, order);
    for (const [index, line] of await priceLiveLines(live, order)) planned.set(index, line);
    return input.map((_, index) => planned.get(index)!);
};

// ─── Discounts, delivery, commission ─────────────────────────────────────

type DiscountFields = Pick<OrderRow, "discountId" | "discountType" | "discountValue" | "discountSource">;
const NO_DISCOUNT: DiscountFields = { discountId: null, discountType: null, discountValue: null, discountSource: null };

const planDiscounts = async (params: {
    order: OrderRow; items: ItemRow[]; lines: PlannedLine[]; subtotal: number; removeCoupon: boolean;
    oldManual: ManualDiscount | null; manual: ManualDiscount | null; manualChanged: boolean;
}) => {
    const { order, items, lines, subtotal, removeCoupon, oldManual, manual } = params;
    const oldSubtotal = toNumber(order.subtotal);
    // Without the manual discount, which is calculated on its own below. null = can't be told
    const oldDiscount = oldManual
        ? discountWithoutManual(oldManual, toNumber(order.discountAmount), oldSubtotal)
        : toNumber(order.discountAmount);
    const lineTotals = (rows: { foodId: string; totalPrice: string }[]) =>
        rows.map((r) => ({ foodId: r.foodId, totalPrice: Number(r.totalPrice) }));

    const [[coupon], [couponUse], [firstOrder], [firstOrderUse]] = await Promise.all([
        order.couponId ? db.select().from(coupons).where(eq(coupons.id, order.couponId)).limit(1) : [],
        order.couponId
            ? db.select().from(couponUsages).where(and(eq(couponUsages.orderId, order.id), eq(couponUsages.couponId, order.couponId))).limit(1)
            : [],
        order.firstOrderDiscountId
            ? db.select().from(firstOrderDiscounts).where(eq(firstOrderDiscounts.id, order.firstOrderDiscountId)).limit(1)
            : [],
        order.firstOrderDiscountId
            ? db.select().from(firstOrderDiscountUsages).where(and(
                eq(firstOrderDiscountUsages.orderId, order.id),
                eq(firstOrderDiscountUsages.firstOrderDiscountId, order.firstOrderDiscountId)
            )).limit(1)
            : [],
    ]);
    if ((order.couponCode && !coupon) || (order.firstOrderDiscountId && !firstOrder)) {
        throw new ConflictError("The discount used on this order was deleted, so its price can't be calculated again", { reason: "DISCOUNT_DELETED" });
    }

    // Coupon
    const oldCoupon = coupon ? applyCoupon(coupon, lineTotals(items), oldSubtotal) : null;
    const keepCoupon = Boolean(coupon) && !removeCoupon;
    const newCoupon = coupon && keepCoupon ? applyCoupon(coupon, lineTotals(lines.map((l) => l.values)), subtotal) : null;
    if (newCoupon?.error) {
        throw unprocessable(`${newCoupon.error}. Send removeCoupon: true to continue without it`, "COUPON_NOT_APPLICABLE", { couponCode: order.couponCode });
    }

    // First-order discount: only what it gives above the product discounts, like checkout.
    // What product discounts saved on the ordered lines is not stored per line, so it is shared by their value.
    let firstOrderFull = 0;
    let firstOrderExtra = 0;
    if (firstOrder) {
        const oldExtra = Math.max(0, (oldDiscount ?? 0) - (oldCoupon?.amount ?? 0));
        const oldSaving = firstOrderUse && oldDiscount !== null ? Math.max(0, toNumber(firstOrderUse.discountAmount) - oldExtra) : 0;
        const keptTotal = lines.filter((l) => !l.product).reduce((s, l) => s + Number(l.values.totalPrice), 0);
        const keptSaving = oldSubtotal > 0 ? oldSaving * (keptTotal / oldSubtotal) : 0;
        const saving = roundMoney(keptSaving + lines.reduce((s, l) => s + l.groupSaving, 0));
        firstOrderFull = firstOrderAmount(firstOrder, roundMoney(subtotal + saving));
        firstOrderExtra = Math.max(0, roundMoney(firstOrderFull - saving));
    }

    // A discount with no known source stays as it is
    const other = !coupon && !firstOrder ? oldDiscount ?? 0 : 0;
    const ownDiscount = roundMoney(Math.min(firstOrderExtra + (newCoupon?.amount ?? 0) + other, subtotal));

    const manualBase = roundMoney(subtotal - ownDiscount);
    if (manual && params.manualChanged && manual.type === "fixed_amount" && manual.value > manualBase) {
        throw unprocessable(`The discount can't be more than the items' price after other discounts (${manualBase.toFixed(2)})`,
            "DISCOUNT_TOO_HIGH", { maxDiscount: manualBase });
    }
    const discountAmount = roundMoney(ownDiscount + (manual ? manualDiscountAmount(manual, manualBase) : 0));

    // Which discount the order shows. A manual one comes first: it is stored nowhere else,
    // while a coupon or a first-order discount keeps its own id on the order
    const productSources = ["food_level", "restaurant_discount", "global_discount"];
    const saved: DiscountFields = {
        discountId: order.discountId, discountType: order.discountType,
        discountValue: order.discountValue, discountSource: order.discountSource,
    };
    if (oldManual) {
        Object.assign(saved, NO_DISCOUNT, firstOrder && {
            discountType: firstOrder.discountType === "percentage" ? "percentage" : "fixed_amount",
            discountValue: firstOrder.discountValue,
            discountSource: "first_order_discount",
        });
    }
    let shown = NO_DISCOUNT;
    const discounted = lines.find((l) => (l.product?.discountAmount ?? 0) > 0)?.product;
    if (manual) {
        shown = { discountId: null, discountType: manual.type, discountValue: manual.value.toFixed(2), discountSource: "manual" };
    } else if (firstOrderExtra > 0 || other > 0) {
        shown = saved;
    } else if (productSources.includes(order.discountSource ?? "") && lines.some((l) => !l.product)) {
        shown = saved;
    } else if (discounted?.discountDetails) {
        // food.discount_id points to a discount group; the order points to the discount itself
        const [group] = discounted.appliedDiscountId
            ? await db.select({ id: discountGroups.discountId }).from(discountGroups)
                .where(eq(discountGroups.id, discounted.appliedDiscountId)).limit(1)
            : [];
        shown = {
            discountId: group?.id ?? null,
            discountType: discounted.discountDetails.type === "percentage" ? "percentage" : "fixed_amount",
            discountValue: discounted.discountDetails.value.toFixed(2),
            discountSource: discounted.discountSource === "product" ? "food_level"
                : discounted.discountSource === "global" ? "global_discount" : "restaurant_discount",
        };
    } else if (coupon && keepCoupon) {
        shown = {
            discountId: null,
            discountType: coupon.discountType === "percentage" ? "percentage" : "fixed_amount",
            discountValue: coupon.discountValue,
            discountSource: "coupon",
        };
    }

    return {
        discountAmount, ownDiscount, shown, coupon, couponUse, keepCoupon,
        hadFreeCoupon: coupon?.discountType === "free_delivery",
        hasFreeCoupon: Boolean(newCoupon?.freeDelivery),
        firstOrder, firstOrderFull, keepFirstOrder: firstOrderExtra > 0,
    };
};

const planDelivery = async (order: OrderRow, subtotal: number, discounts: Awaited<ReturnType<typeof planDiscounts>>) => {
    const currentFee = toNumber(order.deliveryFee);
    if (order.orderType !== "delivery") return { deliveryFee: currentFee, fullFee: currentFee };

    // The zone fee is on the order, unless delivery was free
    let fullFee = currentFee;
    if (fullFee === 0 && discounts.hadFreeCoupon) fullFee = toNumber(discounts.couponUse?.discountAmount);
    if (fullFee === 0 && order.zoneId) {
        const [[own], [company]] = await Promise.all([
            db.select({ fee: restaurantZoneDeliveryFees.deliveryFee }).from(restaurantZoneDeliveryFees)
                .where(eq(restaurantZoneDeliveryFees.id, order.zoneId)).limit(1),
            db.select({ fee: shippingZones.deliveryFee }).from(shippingZones).where(eq(shippingZones.id, order.zoneId)).limit(1),
        ]);
        fullFee = toNumber(own?.fee ?? company?.fee);
    }

    const [offer] = await db.select().from(freeDeliveryOffers)
        .where(and(eq(freeDeliveryOffers.restaurantId, order.restaurantId), eq(freeDeliveryOffers.status, "active"))).limit(1);
    const now = new Date();
    let running = Boolean(offer) && (!offer.startDate || offer.startDate <= now) && (!offer.endDate || offer.endDate >= now);
    if (running) {
        const only = parseJsonArray(offer.branchIds).map(String);
        if (only.length && !only.includes(order.branchId ?? "")) running = false;
    }
    if (running && offer.maxOrdersPerUser && order.userId) {
        const [{ n }] = await db.select({ n: count() }).from(orders).where(and(
            eq(orders.userId, order.userId), eq(orders.restaurantId, order.restaurantId),
            ne(orders.id, order.id), sql`${orders.status} NOT IN ('cancelled', 'failed')`
        ));
        if (n >= offer.maxOrdersPerUser) running = false;
    }

    const deliveryFee = resolveDeliveryFee({
        currentFee, fullFee, hadFreeCoupon: discounts.hadFreeCoupon, hasFreeCoupon: discounts.hasFreeCoupon,
        oldSubtotal: toNumber(order.subtotal), newSubtotal: subtotal,
        offerMinimum: running ? toNumber(offer.minOrderAmount) : null,
    });
    return { deliveryFee, fullFee };
};

const planCommission = async (order: OrderRow, subtotal: number): Promise<number> => {
    const [plan] = await db.select({ rate: restaurantBusinessPlans.commissionRate }).from(restaurantBusinessPlans).where(and(
        eq(restaurantBusinessPlans.restaurantId, order.restaurantId),
        eq(restaurantBusinessPlans.platformType, mapOrderSourceToPlatformType(order.orderSource))
    )).limit(1);
    const oldSubtotal = toNumber(order.subtotal);
    const rate = plan ? toNumber(plan.rate) / 100 : oldSubtotal > 0 ? toNumber(order.appCommission) / oldSubtotal : 0;
    return roundMoney(subtotal * rate);
};

// ─── Plan ────────────────────────────────────────────────────────────────

const getManualDiscount = (order: OrderRow): ManualDiscount | null =>
    order.discountSource === "manual" && order.discountType && order.discountValue
        ? { type: order.discountType, value: Number(order.discountValue) }
        : null;

/** Everything the price was calculated from. A different value at save time means someone changed the order. */
const fingerprint = (order: OrderRow, items: ItemRow[]) => JSON.stringify([
    order.status, order.paymentStatus, order.branchId, order.subtotal, order.totalAmount, order.discountAmount, order.discountSource, order.discountValue, order.shippingStatus,
    items.map((i) => [i.id, i.quantity, i.totalPrice, i.note]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
]);

const summary = (o: Pick<OrderRow, "subtotal" | "deliveryFee" | "serviceFee" | "discountAmount" | "taxAmount" | "includedTaxAmount" | "totalAmount" | "couponCode">) => ({
    subtotal: toNumber(o.subtotal),
    deliveryFee: toNumber(o.deliveryFee),
    serviceFee: toNumber(o.serviceFee),
    discountAmount: toNumber(o.discountAmount),
    taxAmount: toNumber(o.taxAmount),
    includedTaxAmount: toNumber(o.includedTaxAmount),
    totalAmount: toNumber(o.totalAmount),
    couponCode: o.couponCode ?? null,
});

const buildPlan = async (orderId: string, input: EditOrderInput, editor: OrderEditor) => {
    const { order, items } = await loadEditableOrder(orderId, editor);
    const payment = await resolvePayment(order);
    if (payment === "online") {
        throw new ConflictError("This order was paid by visa / online, so it can't be edited", { reason: "ONLINE_PAID_ORDER" });
    }
    const lines = await planLines(input.items, items, order);

    const keptIds = new Set(lines.map((l) => l.id).filter(Boolean));
    const removed = items.filter((i) => !keptIds.has(i.id));
    const note = input.note === undefined ? order.note : input.note || null;
    const removeCoupon = input.removeCoupon && Boolean(order.couponId);

    const oldManual = getManualDiscount(order);
    const manual = input.discount === undefined ? oldManual : input.discount;
    const manualChanged = manual?.type !== oldManual?.type || manual?.value !== oldManual?.value;

    if (!removed.length && !lines.some((l) => l.changed) && note === order.note && !removeCoupon && !manualChanged) {
        throw new BadRequest("Nothing was changed on this order");
    }

    // A change of notes only never moves the money
    const billChanged = removed.length > 0 || removeCoupon || manualChanged || lines.some((l) => {
        const item = items.find((i) => i.id === l.id);
        return !item || Boolean(l.product) || item.quantity !== l.values.quantity;
    });

    let discounts: Awaited<ReturnType<typeof planDiscounts>> | null = null;
    let fullFee = 0;
    let changes: Partial<typeof orders.$inferInsert> = {};
    if (billChanged) {
        const subtotal = roundMoney(lines.reduce((s, l) => s + Number(l.values.totalPrice), 0));
        discounts = await planDiscounts({ order, items, lines, subtotal, removeCoupon, oldManual, manual, manualChanged });
        const [delivery, appCommission, taxes] = await Promise.all([
            planDelivery(order, subtotal, discounts),
            planCommission(order, subtotal),
            resolveOrderTaxes({
                restaurantId: order.restaurantId, branchId: order.branchId, orderSource: order.orderSource,
                items: lines.map((l) => ({ foodId: l.values.foodId, totalPrice: l.values.totalPrice })),
            }),
        ]);
        fullFee = delivery.fullFee;
        const totalAmount = orderTotal({
            subtotal, deliveryFee: delivery.deliveryFee, serviceFee: toNumber(order.serviceFee),
            tax: taxes.taxAmount, discount: discounts.discountAmount,
        });
        changes = {
            subtotal: subtotal.toFixed(2),
            deliveryFee: delivery.deliveryFee.toFixed(2),
            appCommission: appCommission.toFixed(2),
            ...discounts.shown,
            discountAmount: discounts.discountAmount.toFixed(2),
            couponId: discounts.keepCoupon ? order.couponId : null,
            couponCode: discounts.keepCoupon ? order.couponCode : null,
            firstOrderDiscountId: discounts.keepFirstOrder ? order.firstOrderDiscountId : null,
            taxAmount: taxes.taxAmount.toFixed(2),
            includedTaxAmount: taxes.includedTaxAmount.toFixed(2),
            taxDetails: taxes.taxes,
            totalAmount: totalAmount.toFixed(2),
        };
    }

    const before = summary(order);
    const after = summary({ ...order, ...changes } as OrderRow);
    const difference = roundMoney(after.totalAmount - before.totalAmount);

    if (payment === "wallet" && difference > 0) {
        const [wallet] = await db.select({ balance: userWallets.balance }).from(userWallets)
            .where(eq(userWallets.userId, order.userId!)).limit(1);
        assertWalletCovers(toNumber(wallet?.balance), difference);
    }
    if (input.expectedTotal !== undefined && Math.abs(input.expectedTotal - after.totalAmount) > 0.009) {
        throw new ConflictError("The total of this edit has changed. Please review it again", {
            reason: "TOTAL_CHANGED", expectedTotal: input.expectedTotal, newTotal: after.totalAmount,
        });
    }

    return { order, items, lines, removed, note, changes, discounts, fullFee, payment, before, after, difference, manual };
};

type EditPlan = Awaited<ReturnType<typeof buildPlan>>;

function assertWalletCovers(balance: number, amount: number) {
    if (balance < amount) {
        throw unprocessable("The customer's wallet doesn't cover the difference", "INSUFFICIENT_WALLET_BALANCE", { required: amount });
    }
}

const describePlan = (plan: EditPlan) => ({
    orderId: plan.order.id,
    orderNumber: plan.order.orderNumber,
    dailyOrderNumber: plan.order.dailyOrderNumber,
    status: plan.order.status,
    note: plan.note,
    before: plan.before,
    after: plan.after,
    // Already inside after.discountAmount
    manualDiscount: plan.manual,
    payment: {
        type: plan.payment,
        difference: plan.difference,
        // cash: the courier collects the new total; wallet: the difference moves right away
        action: plan.difference === 0 ? "none"
            : plan.payment === "wallet" ? (plan.difference > 0 ? "charge_wallet" : "refund_wallet")
                : "collect_new_total",
    },
    items: plan.lines.map((l) => ({ orderItemId: l.id, changed: l.changed, ...l.values })),
    removedItemIds: plan.removed.map((i) => i.id),
});

// ─── Saving ──────────────────────────────────────────────────────────────

const moveWalletDifference = async (tx: Tx, order: OrderRow, difference: number) => {
    if (difference === 0) return;
    const [wallet] = await tx.select().from(userWallets).where(eq(userWallets.userId, order.userId!)).for("update");
    if (!wallet) throw new ConflictError("The customer's wallet was not found", { reason: "WALLET_NOT_FOUND" });
    const balance = toNumber(wallet.balance);
    if (difference > 0) assertWalletCovers(balance, difference);

    await tx.update(userWallets)
        .set({ balance: roundMoney(balance - difference).toFixed(2), updatedAt: new Date() })
        .where(eq(userWallets.id, wallet.id));
    await tx.insert(userWalletTransactions).values({
        id: uuidv4(),
        userId: order.userId!,
        paymentMethodId: order.paymentMethod,
        type: difference > 0 ? "debit" : "credit",
        transactionType: difference > 0 ? "order_payment" : "refund",
        amount: Math.abs(difference).toFixed(2),
        balanceBefore: balance.toFixed(2),
        reference: order.orderNumber,
        status: "approved",
        createdAt: new Date(),
    });
};

/** The coupon / first-order use of this order follows the new discount, or is given back. */
const saveDiscountUses = async (tx: Tx, plan: EditPlan) => {
    const { order, discounts } = plan;
    if (!discounts) return;
    if (discounts.coupon) {
        const where = and(eq(couponUsages.orderId, order.id), eq(couponUsages.couponId, discounts.coupon.id));
        if (discounts.keepCoupon) {
            const amount = discounts.hasFreeCoupon ? plan.fullFee : discounts.ownDiscount;
            await tx.update(couponUsages).set({ discountAmount: amount.toFixed(2) }).where(where);
        } else {
            await tx.delete(couponUsages).where(where);
            await tx.update(coupons).set({ usedCount: sql`GREATEST(0, ${coupons.usedCount} - 1)` }).where(eq(coupons.id, discounts.coupon.id));
        }
    }
    if (discounts.firstOrder) {
        const where = and(
            eq(firstOrderDiscountUsages.orderId, order.id),
            eq(firstOrderDiscountUsages.firstOrderDiscountId, discounts.firstOrder.id)
        );
        if (discounts.keepFirstOrder) {
            await tx.update(firstOrderDiscountUsages).set({ discountAmount: discounts.firstOrderFull.toFixed(2) }).where(where);
        } else {
            await tx.delete(firstOrderDiscountUsages).where(where);
            await tx.update(firstOrderDiscounts)
                .set({ usedCount: sql`GREATEST(0, ${firstOrderDiscounts.usedCount} - 1)` })
                .where(eq(firstOrderDiscounts.id, discounts.firstOrder.id));
        }
    }
};

/** Validates the edit and returns the new bill. Saves nothing. */
export const previewEdit = async (orderId: string, input: EditOrderInput, editor: OrderEditor) =>
    describePlan(await buildPlan(orderId, input, editor));

/** Validates and saves the edit in one transaction. */
export const saveEdit = async (orderId: string, input: EditOrderInput, editor: OrderEditor) => {
    const plan = await buildPlan(orderId, input, editor);
    const { order } = plan;

    await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(orders).where(eq(orders.id, order.id)).for("update");
        const lockedItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id)).for("update");
        if (!locked || fingerprint(locked, lockedItems) !== fingerprint(order, plan.items)) {
            throw new ConflictError("The order was changed by someone else. Please refresh and try again", { reason: "ORDER_CHANGED" });
        }

        if (plan.payment === "wallet") await moveWalletDifference(tx, order, plan.difference);

        if (plan.removed.length) {
            await tx.delete(orderItems).where(inArray(orderItems.id, plan.removed.map((i) => i.id)));
        }
        for (const line of plan.lines) {
            if (!line.id) {
                line.id = uuidv4();
                await tx.insert(orderItems).values({ id: line.id, orderId: order.id, ...line.values });
            } else if (line.changed) {
                await tx.update(orderItems).set(line.values).where(eq(orderItems.id, line.id));
            }
        }

        await saveDiscountUses(tx, plan);
        await tx.update(orders).set({ ...plan.changes, note: plan.note, updatedAt: new Date() }).where(eq(orders.id, order.id));
    });

    return { order, result: describePlan(plan) };
};
