import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { db } from "../models/connection";
import { discountGroups, discounts, food, offerFoods, offers } from "../models/schema";
import type { CompareOffer, FoodDeal } from "../helpers/compareReport.helper";

export const loadOffers = async (restaurantId: string): Promise<CompareOffer[]> => {
    const rows = await db.select({
        id: offers.id, name: offers.name, nameAr: offers.nameAr, price: offers.price,
        foodId: offerFoods.foodId, quantity: offerFoods.quantity,
    }).from(offers)
        .innerJoin(offerFoods, eq(offerFoods.offerId, offers.id))
        .where(eq(offers.restaurantId, restaurantId));

    const byId = new Map<string, CompareOffer>();
    for (const { foodId, quantity, ...offer } of rows) {
        if (!byId.has(offer.id)) byId.set(offer.id, { ...offer, foods: [] });
        byId.get(offer.id)!.foods.push({ foodId, quantity });
    }
    return [...byId.values()];
};

/** Foods that have an offer price or a discount, next to the offer bundles. */
export const loadFoodDeals = async (restaurantId: string, foodIds?: string[]) => {
    const rows = await db.select({
        foodId: food.id, name: food.name, nameAr: food.nameAr, price: food.price, offerPrice: food.offer_price,
        ownType: food.discount_type, ownValue: food.discount_value,
        groupId: discountGroups.id, discountId: discounts.id, groupType: discountGroups.discountType,
        groupValue: discountGroups.discountValue, groupMax: discountGroups.maxDiscount,
        start: discounts.startDate, end: discounts.endDate,
    }).from(food)
        .leftJoin(discountGroups, eq(food.discountId, discountGroups.id))
        .leftJoin(discounts, eq(discountGroups.discountId, discounts.id))
        .where(and(
            eq(food.restaurantid, restaurantId),
            foodIds ? inArray(food.id, foodIds) : undefined,
            or(isNotNull(food.offer_price), isNotNull(food.discountId), isNotNull(food.discount_value)),
        ));

    return rows.map((r): FoodDeal & { name: string; nameAr: string | null } => {
        // The food's own discount wins over the discount it is linked to (same as checkout)
        const own = Number(r.ownValue) > 0;
        const discount: FoodDeal["discount"] = own
            ? { groupId: null, discountId: null, type: r.ownType === "percentage" ? "percentage" : "fixed", value: Number(r.ownValue), max: 0, start: null, end: null }
            : r.groupId
                ? { groupId: r.groupId, discountId: r.discountId, type: r.groupType === "percentage" ? "percentage" : "fixed", value: Number(r.groupValue), max: Number(r.groupMax ?? 0), start: r.start, end: r.end }
                : null;
        return { foodId: r.foodId, name: r.name, nameAr: r.nameAr, price: r.price as string, offerPrice: r.offerPrice, discount };
    });
};
