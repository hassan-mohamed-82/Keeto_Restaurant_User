import { Request, Response } from "express";
import { db } from "../../models/connection";
import { sliders, subcategories, food, discounts, coupons, couponRestaurants } from "../../models/schema";
import { eq, and } from "drizzle-orm";
import { activeFoodCondition, activeSubcategoryCondition } from "../../helpers/foodConditions";
import { SuccessResponse } from "../../utils/response";
import { NotFound } from "../../Errors/NotFound";
import { BadRequest } from "../../Errors/BadRequest";
import { v4 as uuidv4 } from "uuid";
import { saveBase64Image, handleImageUpdate } from "../../utils/handleImages";
import { validateTargetEntity } from "./popup";

// Ensure the promo code exists and belongs to this restaurant (global ones are not allowed)
const validatePromocode = async (restaurantId: string, promocodeId?: string | null) => {
    if (!promocodeId) {
        throw new BadRequest("Promo code ID is required when linkType is 'promocode'");
    }
    const [promocode] = await db
        .select({ id: coupons.id })
        .from(coupons)
        .innerJoin(couponRestaurants, eq(coupons.id, couponRestaurants.couponId))
        .where(
            and(
                eq(coupons.id, promocodeId),
                eq(coupons.isGlobal, false),
                eq(couponRestaurants.restaurantId, restaurantId)
            )
        )
        .limit(1);
    if (!promocode) throw new NotFound("Promo code not found");
};

export const createImage = async (req: Request, res: Response) => {
    const {
        img,
        periorty = 0,
        linkType = "link",
        link,
        subcategoryId,
        categoryId,
        foodId,
        productId,
        discountId,
        promocodeId,
        status
    } = req.body;
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const resolvedFoodId = foodId || productId || null;
    const resolvedSubcategoryId = subcategoryId || categoryId || null;
    const resolvedDiscountId = discountId || null;
    const resolvedLink = link || null;

    await validateTargetEntity(restaurantId, linkType, resolvedSubcategoryId, resolvedFoodId, resolvedDiscountId);
    if (linkType === "promocode") await validatePromocode(restaurantId, promocodeId);

    const result = await saveBase64Image(img, req, "images");
    if (!result) {
        throw new BadRequest("Image is required.");
    }

    const resolvedStatus = status === true || status === "active" ? "active" : "inactive";

    const id = uuidv4();
    await db.insert(sliders).values({
        id,
        restaurantid: restaurantId,
        img: result,
        periorty: Number(periorty) || 0,
        linkType: (linkType as any) || "link",
        link: linkType === "link" ? resolvedLink : null,
        subcategoryId: linkType === "subcategory" ? resolvedSubcategoryId : null,
        foodId: linkType === "product" ? resolvedFoodId : null,
        discountId: linkType === "discount" ? resolvedDiscountId : null,
        promocodeId: linkType === "promocode" ? promocodeId : null,
        status: resolvedStatus,
    });

    return SuccessResponse(res, {
        message: "Slider created successfully",
        data: {
            id,
            img: result,
            periorty: Number(periorty) || 0,
            linkType,
            link: linkType === "link" ? resolvedLink : null,
            subcategoryId: linkType === "subcategory" ? resolvedSubcategoryId : null,
            foodId: linkType === "product" ? resolvedFoodId : null,
            productId: linkType === "product" ? resolvedFoodId : null,
            discountId: linkType === "discount" ? resolvedDiscountId : null,
            promocodeId: linkType === "promocode" ? promocodeId : null,
            status: resolvedStatus,
        }
    }, 201);
};

export const getAllImages = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const imageList = await db
        .select({
            id: sliders.id,
            restaurantid: sliders.restaurantid,
            img: sliders.img,
            periorty: sliders.periorty,
            status: sliders.status,
            linkType: sliders.linkType,
            link: sliders.link,
            subcategoryId: sliders.subcategoryId,
            subcategoryName: subcategories.name,
            subcategoryNameAr: subcategories.nameAr,
            subcategoryNameFr: subcategories.nameFr,
            subcategoryImage: subcategories.image,
            foodId: sliders.foodId,
            productId: sliders.foodId,
            foodName: food.name,
            foodNameAr: food.nameAr,
            foodNameFr: food.nameFr,
            foodImage: food.image,
            discountId: sliders.discountId,
            discountName: discounts.name,
            discountNameAr: discounts.nameAr,
            discountNameFr: discounts.nameFr,
            promocodeId: sliders.promocodeId,
            promocode: coupons.code,
            promocodeName: coupons.name,
            promocodeNameAr: coupons.nameAr,
            promocodeNameFr: coupons.nameFr,
            createdAt: sliders.createdAt,
            updatedAt: sliders.updatedAt,
        })
        .from(sliders)
        .leftJoin(subcategories, and(eq(sliders.subcategoryId, subcategories.id), activeSubcategoryCondition))
        .leftJoin(food, and(eq(sliders.foodId, food.id), activeFoodCondition))
        .leftJoin(discounts, eq(sliders.discountId, discounts.id))
        .leftJoin(coupons, eq(sliders.promocodeId, coupons.id))
        .where(eq(sliders.restaurantid, restaurantId));

    return SuccessResponse(res, {
        message: "Sliders fetched successfully",
        data: imageList,
    }, 200);
};

export const getImageById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const [image] = await db
        .select({
            id: sliders.id,
            restaurantid: sliders.restaurantid,
            img: sliders.img,
            periorty: sliders.periorty,
            status: sliders.status,
            linkType: sliders.linkType,
            link: sliders.link,
            subcategoryId: sliders.subcategoryId,
            subcategoryName: subcategories.name,
            subcategoryNameAr: subcategories.nameAr,
            subcategoryNameFr: subcategories.nameFr,
            subcategoryImage: subcategories.image,
            foodId: sliders.foodId,
            productId: sliders.foodId,
            foodName: food.name,
            foodNameAr: food.nameAr,
            foodNameFr: food.nameFr,
            foodImage: food.image,
            discountId: sliders.discountId,
            discountName: discounts.name,
            discountNameAr: discounts.nameAr,
            discountNameFr: discounts.nameFr,
            promocodeId: sliders.promocodeId,
            promocode: coupons.code,
            promocodeName: coupons.name,
            promocodeNameAr: coupons.nameAr,
            promocodeNameFr: coupons.nameFr,
            createdAt: sliders.createdAt,
            updatedAt: sliders.updatedAt,
        })
        .from(sliders)
        .leftJoin(subcategories, and(eq(sliders.subcategoryId, subcategories.id), activeSubcategoryCondition))
        .leftJoin(food, and(eq(sliders.foodId, food.id), activeFoodCondition))
        .leftJoin(discounts, eq(sliders.discountId, discounts.id))
        .leftJoin(coupons, eq(sliders.promocodeId, coupons.id))
        .where(and(eq(sliders.id, id), eq(sliders.restaurantid, restaurantId)))
        .limit(1);

    if (!image) {
        throw new NotFound("Slider not found");
    }

    return SuccessResponse(res, {
        message: "Slider fetched successfully",
        data: image,
    }, 200);
};

export const deleteImage = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }
    const [image] = await db.select().from(sliders).where(eq(sliders.id, id)).limit(1);
    if (!image) {
        throw new NotFound("Slider not found");
    }
    if (image.restaurantid !== restaurantId) {
        throw new BadRequest("You are not authorized to delete this slider");
    }
    await db.delete(sliders).where(eq(sliders.id, id));
    return SuccessResponse(res, {
        message: "Slider deleted successfully",
    }, 200);
};

export const updateImage = async (req: Request, res: Response) => {
    const { id } = req.params;
    const {
        img,
        periorty,
        linkType,
        link,
        subcategoryId,
        categoryId,
        foodId,
        productId,
        discountId,
        promocodeId,
        status
    } = req.body;
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) {
        throw new BadRequest("Restaurant context is missing or unauthorized");
    }

    const [existing] = await db.select().from(sliders).where(eq(sliders.id, id)).limit(1);
    if (!existing) {
        throw new NotFound("Slider not found");
    }
    if (existing.restaurantid !== restaurantId) {
        throw new BadRequest("You are not authorized to update this slider");
    }

    const effectiveLinkType = linkType !== undefined ? linkType : existing.linkType;
    const resolvedFoodId = foodId !== undefined ? foodId : (productId !== undefined ? productId : existing.foodId);
    const resolvedSubcategoryId = subcategoryId !== undefined ? subcategoryId : (categoryId !== undefined ? categoryId : existing.subcategoryId);
    const resolvedDiscountId = discountId !== undefined ? discountId : existing.discountId;
    const resolvedPromocodeId = promocodeId !== undefined ? promocodeId : existing.promocodeId;

    await validateTargetEntity(
        restaurantId,
        effectiveLinkType,
        effectiveLinkType === "subcategory" ? resolvedSubcategoryId : null,
        effectiveLinkType === "product" ? resolvedFoodId : null,
        effectiveLinkType === "discount" ? resolvedDiscountId : null
    );
    // Only when the target is being set, so a slider whose promo code was deleted can still be edited
    if (effectiveLinkType === "promocode" && (linkType !== undefined || promocodeId !== undefined)) {
        await validatePromocode(restaurantId, resolvedPromocodeId);
    }

    const updateData: any = { updatedAt: new Date() };

    if (status !== undefined) {
        updateData.status = status === true || status === "active" ? "active" : "inactive";
    }

    if (img) {
        const updatedUrl = await handleImageUpdate(req, existing.img, img, "sliders");
        if (updatedUrl) updateData.img = updatedUrl;
    }

    if (periorty !== undefined) {
        updateData.periorty = Number(periorty) || 0;
    }

    if (linkType !== undefined) {
        updateData.linkType = linkType;
        updateData.promocodeId = linkType === "promocode" ? resolvedPromocodeId : null;
        if (linkType === "link") {
            updateData.link = link !== undefined ? link : existing.link;
            updateData.subcategoryId = null;
            updateData.foodId = null;
            updateData.discountId = null;
        } else if (linkType === "subcategory") {
            updateData.subcategoryId = resolvedSubcategoryId;
            updateData.link = null;
            updateData.foodId = null;
            updateData.discountId = null;
        } else if (linkType === "product") {
            updateData.foodId = resolvedFoodId;
            updateData.link = null;
            updateData.subcategoryId = null;
            updateData.discountId = null;
        } else if (linkType === "discount") {
            updateData.discountId = resolvedDiscountId;
            updateData.link = null;
            updateData.subcategoryId = null;
            updateData.foodId = null;
        } else if (linkType === "promocode") {
            updateData.link = null;
            updateData.subcategoryId = null;
            updateData.foodId = null;
            updateData.discountId = null;
        }
    } else {
        if (link !== undefined) updateData.link = link;
        if (subcategoryId !== undefined || categoryId !== undefined) updateData.subcategoryId = resolvedSubcategoryId;
        if (foodId !== undefined || productId !== undefined) updateData.foodId = resolvedFoodId;
        if (discountId !== undefined) updateData.discountId = discountId;
        if (promocodeId !== undefined && effectiveLinkType === "promocode") updateData.promocodeId = promocodeId;
    }

    await db.update(sliders).set(updateData).where(eq(sliders.id, id));

    return SuccessResponse(res, {
        message: "Slider updated successfully",
        data: updateData,
    }, 200);
};