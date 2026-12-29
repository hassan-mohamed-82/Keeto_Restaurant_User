import { Request, Response } from "express";
import PDFDocument from "pdfkit";
import path from "path";
import fs from "fs";
import { db } from "../../models/connection";
import {
    orders, orderItems, food, users, paymentMethods,
    userWallets, userWalletTransactions,
    branches,
    restaurants,
    foodVariations,
    variationOptions,
    addresses,
    zones,
    cities,
    addons,
    adonescategory,
    pointsProducts,
    userPointsTransactions,
    userRestaurantPoints,
    deliveryMen,
    restaurantZoneDeliveryFees,
    restaurantSettings,
    restaurantSchedules,
    restaurantBusinessPlans,
    discounts,
    discountRestaurants,
    coupons,
    couponRestaurants,
    firstOrderDiscounts,
    shippingCompanies,
    offers,
} from "../../models/schema";
import { eq, and, or, desc, inArray, sql, gte, lte, isNull, gt, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors/NotFound";
import { v4 as uuidv4 } from "uuid";
import { selectReasons } from "../../models/schema/admin/selectReasons";
import { fixArabicText } from "../../utils/fixArabic";
import { sendPushNotification } from "../../utils/notifications";
import { UnauthorizedError } from "../../Errors";
import {
    resolveZoneFromCoords,
    parseAndNormalizeCoordinates,
    isPointInPolygon,
    haversineKm,
} from "../../helpers/zone.helper";
import {
    getRestaurantShiftStartTime,
    buildOrderDateConditions,
    excludeUnpaidVisaOrders,
    resolvePaymentMethodDetails,
    buildOrderDiscountAndPaymentConditions,
    buildOrderUserAndTypeConditions,
    buildOrderCancellationConditions,
    buildOrderStatusConditions,
    getRedeemPointsSummary,
} from "../../helpers/order.helper";
import { handleCancelledOrder, settleDeliveredOrder } from "../../services/restaurantWalletService";
import { dispatchOrder, releaseCourierForOrder } from "../../services/shipping/dispatchEngine";
import {
    notifyRestaurant,
    notifyOrderTracking,
    notifyShippingCompany,
    notifyDeliveryMan,
    notifyAdmins,
} from "../../services/socket/socketService";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";
import { changeOrderStatus } from "../../services/orderStatusService";
import {
    buildOrdersReportPDF,
    ORDER_STATUS_LABELS,
    ORDER_TYPE_LABELS,
    ORDER_SOURCE_LABELS,
} from "../../services/ordersReportPdfService";
import { isPosOrder } from "../../helpers/posOrderDetails.helper";
import { withPosPayment } from "../../helpers/posPaymentLabel.helper";

export {
    resolveZoneFromCoords,
    parseAndNormalizeCoordinates,
    isPointInPolygon,
    haversineKm,
    getRestaurantShiftStartTime,
    buildOrderDateConditions,
    buildOrderUserAndTypeConditions,
    buildOrderCancellationConditions,
};

// ==========================================
// 3. API Endpoints
// ==========================================

const branchZones = alias(zones, "branch_zones");

export const getRestaurantOrders = async (req: Request, res: Response) => {
    if (!req.user) {
        throw new UnauthorizedError("Not authenticated");
    }

    const adminRestaurantId = req.user.restaurantId || req.user.id;
    const adminBranchId = req.user.branchId;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    const conditions: any[] = [
        eq(orders.restaurantId, adminRestaurantId),
        // ✅ إخفاء طلبات الفيزا المعلقة أو الفاشلة — تظهر فقط لما paymentStatus = 'paid'
        excludeUnpaidVisaOrders(),
    ];

    const queryBranchId = (req.query?.branchId as string)?.trim();
    const filterBranchId = adminBranchId || (queryBranchId && queryBranchId !== "null" && queryBranchId !== "undefined" ? queryBranchId : undefined);

    if (filterBranchId) {
        conditions.push(eq(orders.branchId, filterBranchId));
    }

    const source = ((req.query?.source || req.query?.orderSource) as string)?.trim();
    if (source && source !== "null" && source !== "undefined") {
        conditions.push(eq(orders.orderSource, source as any));
    }

    const zoneId = (req.query?.zoneId as string)?.trim();
    if (zoneId && zoneId !== "null" && zoneId !== "undefined") {
        conditions.push(
            or(
                eq(orders.zoneId, zoneId),
                eq(restaurantZoneDeliveryFees.zoneId, zoneId),
                eq(zones.id, zoneId)
            )
        );
    }

    const cityId = (req.query?.cityId as string)?.trim();
    if (cityId && cityId !== "null" && cityId !== "undefined") {
        conditions.push(eq(zones.cityId, cityId));
    }

    const dateConditions = await buildOrderDateConditions(
        req,
        adminRestaurantId,
        // owner & branch_manager always have filter access;
        // for subadmin/staff we check their permissions at runtime
        req.user.type === "owner"
            ? true
            : await (async () => {
                const { checkUserPermission } = await import("../../middlewares/hasPermission");
                return checkUserPermission(req.user!.id, "order", "advanced_filter");
            })()
    );
    conditions.push(...dateConditions);

    // ✅ فلترة وسيلة الدفع وأنواع الخصم المتعددة (Payment Method & Discount Filters)
    const discountAndPaymentConditions = buildOrderDiscountAndPaymentConditions(req);
    conditions.push(...discountAndPaymentConditions);

    // ✅ فلترة نوع الطلب (delivery / takeaway / dine_in) وبيانات العميل (الاسم، الإيميل، الهاتف)
    const userAndTypeConditions = buildOrderUserAndTypeConditions(req);
    conditions.push(...userAndTypeConditions);
    // ✅ فلترة الحالة (status / orderStatus)
    const statusConditions = buildOrderStatusConditions(req);
    conditions.push(...statusConditions);

    // ✅ فلترة الطلبات الملغاة بحسب من قام بالإلغاء (user vs restaurant)
    const cancellationConditions = buildOrderCancellationConditions(req, {
        enforceCancelledStatusIfFiltered: true,
    });
    conditions.push(...cancellationConditions);

    const rawRestaurantOrders = await db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            dailyOrderNumber: orders.dailyOrderNumber,
            customerName: users.name,
            customerPhone: users.phone,
            alternatePhone: users.alternatePhone,
            customerEmail: users.email,
            isGuest: users.isGuest,
            rating: orders.rating,
            ratingComment: orders.ratingComment,
            orderType: orders.orderType,
            orderSource: orders.orderSource,
            paymentMethod: orders.paymentMethod,
            paymentMethodName: paymentMethods.name,
            paymentMethodNameAr: paymentMethods.nameAr,
            subtotal: orders.subtotal,
            deliveryFee: orders.deliveryFee,
            serviceFee: orders.serviceFee,
            appCommission: orders.appCommission,
            discountId: orders.discountId,
            discountType: orders.discountType,
            discountValue: orders.discountValue,
            discountSource: orders.discountSource,
            discountAmount: orders.discountAmount,
            couponId: orders.couponId,
            couponCode: orders.couponCode,
            firstOrderDiscountId: orders.firstOrderDiscountId,
            offerId: orders.offerId,
            isBundle: orders.isBundle,
            isPointsRedeemed: orders.isPointsRedeemed,
            redeemCode: orders.redeemCode,
            totalAmount: orders.totalAmount,
            status: orders.status,
            durationOrderPreparing: orders.durationOrderPreparing,
            cancelReasonId: orders.cancelReasonId,
            cancelReason: orders.cancelReason,
            cancelReasonType: orders.cancelReasonType,
            cancelledAt: orders.cancelledAt,
            note: orders.note,
            deliveryMan: {
                id: deliveryMen.id,
                name: deliveryMen.name,
                phone: deliveryMen.phone,
            },
            branchName: branches.name,
            zoneName: sql<string | null>`CASE WHEN ${orders.orderType} = 'delivery' THEN ${zones.name} ELSE NULL END`,
            addressLat: addresses.lat,
            addressLng: addresses.lng,
            shippingAddress: orders.shippingAddress,
            branchSnapshot: orders.branchSnapshot,
            createdAt: orders.createdAt,
            updatedAt: orders.updatedAt,
        })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .leftJoin(branches, eq(orders.branchId, branches.id))
        .leftJoin(deliveryMen, eq(orders.deliveryManId, deliveryMen.id))
        .leftJoin(addresses, eq(orders.addressId, addresses.id))
        .leftJoin(restaurantZoneDeliveryFees, eq(orders.zoneId, restaurantZoneDeliveryFees.id))
        .leftJoin(zones, or(eq(restaurantZoneDeliveryFees.zoneId, zones.id), eq(orders.zoneId, zones.id)))
        .leftJoin(paymentMethods, eq(orders.paymentMethod, paymentMethods.id))
        .where(and(...conditions))
        .orderBy(desc(orders.createdAt));

    const restaurantOrders = await Promise.all(
        (await withPosPayment(rawRestaurantOrders)).map(async ({ posDriverCash: _pos, ...o }) => {
            let shippingAddressData: any = o.shippingAddress;
            if (typeof shippingAddressData === "string") {
                try {
                    shippingAddressData = JSON.parse(shippingAddressData);
                    if (typeof shippingAddressData === "string") {
                        shippingAddressData = JSON.parse(shippingAddressData);
                    }
                } catch (e) {
                    shippingAddressData = null;
                }
            }

            let branchSnapshotData: any = o.branchSnapshot;
            if (typeof branchSnapshotData === "string") {
                try {
                    branchSnapshotData = JSON.parse(branchSnapshotData);
                    if (typeof branchSnapshotData === "string") {
                        branchSnapshotData = JSON.parse(branchSnapshotData);
                    }
                } catch (e) {
                    branchSnapshotData = null;
                }
            }

            let finalZoneName = o.zoneName;
            if (!finalZoneName && o.orderType === "delivery") {
                if (branchSnapshotData?.zoneName) {
                    finalZoneName = branchSnapshotData.zoneName;
                } else if (shippingAddressData?.addressZoneName) {
                    finalZoneName = shippingAddressData.addressZoneName;
                }
            }
            if (!finalZoneName && o.orderType === "delivery" && o.addressLat && o.addressLng) {
                const latNum = parseFloat(String(o.addressLat));
                const lngNum = parseFloat(String(o.addressLng));
                if (!isNaN(latNum) && !isNaN(lngNum)) {
                    const detected = await resolveZoneFromCoords(latNum, lngNum, adminRestaurantId);
                    if (detected) {
                        finalZoneName = detected.name;
                    }
                }
            }

            let couponDetails: any = null;
            if (o.couponCode) {
                try {
                    const [c] = await db.select({
                        id: coupons.id,
                        name: coupons.name,
                        nameAr: coupons.nameAr,
                        nameFr: coupons.nameFr,
                        code: coupons.code,
                    }).from(coupons).where(eq(coupons.code, o.couponCode)).limit(1);
                    if (c) couponDetails = c;
                } catch (e) { }
            }

            const pmDetails = resolvePaymentMethodDetails(o.paymentMethod, o.paymentMethodName, o.paymentMethodNameAr);
            const { addressLat, addressLng, ...rest } = o;
            return {
                ...rest,
                isBundle: Boolean(o.isBundle),
                offerId: o.offerId || null,
                paymentMethod: pmDetails.id,
                paymentMethodName: pmDetails.name,
                paymentMethodNameAr: pmDetails.nameAr,
                zoneName: finalZoneName,
                shippingAddress: shippingAddressData && typeof shippingAddressData === "object"
                    ? {
                        title: shippingAddressData.title ?? null,
                        street: shippingAddressData.street ?? null,
                        building: shippingAddressData.building ?? null,
                        floor: shippingAddressData.floor ?? null,
                        apartment: shippingAddressData.apartment ?? null,
                        landmark: shippingAddressData.landmark ?? null,
                        location: shippingAddressData.location ?? null,
                        fulladdress: shippingAddressData.fulladdress ?? null,
                        lat: shippingAddressData.lat ?? null,
                        lng: shippingAddressData.lng ?? null,
                        phone: shippingAddressData.phone ?? null,
                        addressZoneId: shippingAddressData.addressZoneId ?? null,
                        restaurantZoneId: shippingAddressData.restaurantZoneId ?? null,
                        addressZoneName: shippingAddressData.addressZoneName ?? null,
                        addressZoneNameAr: shippingAddressData.addressZoneNameAr ?? null,
                    }
                    : null,
                branchSnapshot: branchSnapshotData && typeof branchSnapshotData === "object"
                    ? {
                        id: branchSnapshotData.id ?? null,
                        name: branchSnapshotData.name ?? null,
                        nameAr: branchSnapshotData.nameAr ?? null,
                        nameFr: branchSnapshotData.nameFr ?? null,
                        address: branchSnapshotData.address ?? null,
                        addressAr: branchSnapshotData.addressAr ?? null,
                        addressFr: branchSnapshotData.addressFr ?? null,
                        phone: branchSnapshotData.phone ?? null,
                        status: branchSnapshotData.status ?? null,
                        zoneId: branchSnapshotData.zoneId ?? null,
                        zoneName: branchSnapshotData.zoneName ?? null,
                        zoneNameAr: branchSnapshotData.zoneNameAr ?? null,
                        cityId: branchSnapshotData.cityId ?? null,
                        cityName: branchSnapshotData.cityName ?? null,
                        cityNameAr: branchSnapshotData.cityNameAr ?? null,
                        oldBranch: branchSnapshotData.oldBranch ?? null,
                        note: branchSnapshotData.note ?? null,
                    }
                    : null,
                discount: {
                    discountId: o.discountId ?? null,
                    discountAmount: o.discountAmount ?? "0.00",
                    discountType: o.discountType ?? null,
                    discountValue: o.discountValue ?? null,
                    discountSource: o.discountSource ?? null,
                    couponId: o.couponId ?? null,
                    couponCode: o.couponCode ?? null,
                    couponName: couponDetails?.name ?? null,
                    couponNameAr: couponDetails?.nameAr ?? null,
                    couponNameFr: couponDetails?.nameFr ?? null,
                    firstOrderDiscountId: o.firstOrderDiscountId ?? null,
                },
            };
        })
    );

    // ✅ حساب الـ Summary: إجمالي عدد الأوردرات وإجمالي القيمة والخصم بناءً على نفس الفلتر
    const totalDiscount = restaurantOrders
        .reduce((sum, o) => sum + parseFloat(((o as any).discount?.discountAmount as string) ?? "0"), 0);
    const totalAmountBeforeDiscount = restaurantOrders
        .reduce((sum, o) => sum + parseFloat((o.totalAmount as string) ?? "0"), 0) + totalDiscount;
    const totalAmountAfterDiscount = restaurantOrders
        .reduce((sum, o) => sum + parseFloat((o.totalAmount as string) ?? "0"), 0);

    const summary = {
        totalOrders: restaurantOrders.length,
        totalDiscount: totalDiscount.toFixed(2),
        totalAmount: totalAmountBeforeDiscount.toFixed(2),
        totalAmountAfterDiscount: totalAmountAfterDiscount.toFixed(2),
        ...(await getRedeemPointsSummary(rawRestaurantOrders)),
    };

    return SuccessResponse(res, { message: "Get orders success", summary, data: restaurantOrders });
};

export const getOrdersByStatus = async (
    req: Request,
    res: Response,
    status: "pending" | "accepted" | "preparing" | "out_for_delivery" | "delivered" | "cancelled" | "refund"
) => {
    if (!req.user) {
        throw new UnauthorizedError("Not authenticated");
    }

    const adminRestaurantId = req.user.restaurantId || req.user.id;
    const adminBranchId = req.user.branchId;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    const conditions: any[] = [
        eq(orders.restaurantId, adminRestaurantId),
        eq(orders.status, status),
        // ✅ إخفاء طلبات الفيزا المعلقة أو الفاشلة — تظهر فقط لما paymentStatus = 'paid'
        excludeUnpaidVisaOrders(),
    ];

    const queryBranchId = (req.query?.branchId as string)?.trim();
    const filterBranchId = adminBranchId || (queryBranchId && queryBranchId !== "null" && queryBranchId !== "undefined" ? queryBranchId : undefined);

    if (filterBranchId) {
        conditions.push(eq(orders.branchId, filterBranchId));
    }

    const source = ((req.query?.source || req.query?.orderSource) as string)?.trim();
    if (source && source !== "null" && source !== "undefined") {
        conditions.push(eq(orders.orderSource, source as any));
    }

    const zoneId = (req.query?.zoneId as string)?.trim();
    if (zoneId && zoneId !== "null" && zoneId !== "undefined") {
        conditions.push(
            or(
                eq(orders.zoneId, zoneId),
                eq(restaurantZoneDeliveryFees.zoneId, zoneId),
                eq(zones.id, zoneId)
            )
        );
    }

    const cityId = (req.query?.cityId as string)?.trim();
    if (cityId && cityId !== "null" && cityId !== "undefined") {
        conditions.push(eq(zones.cityId, cityId));
    }

    const dateConditions = await buildOrderDateConditions(
        req,
        adminRestaurantId,
        req.user!.type === "owner" || req.user!.type === "branch_manager"
            ? true
            : await (async () => {
                const { checkUserPermission } = await import("../../middlewares/hasPermission");
                return checkUserPermission(req.user!.id, "order", "advanced_filter");
            })()
    );
    conditions.push(...dateConditions);

    // ✅ فلترة وسيلة الدفع وأنواع الخصم المتعددة (Payment Method & Discount Filters)
    const discountAndPaymentConditions = buildOrderDiscountAndPaymentConditions(req);
    conditions.push(...discountAndPaymentConditions);

    // ✅ فلترة نوع الطلب (delivery / takeaway / dine_in) وبيانات العميل (الاسم، الإيميل، الهاتف)
    const userAndTypeConditions = buildOrderUserAndTypeConditions(req);
    conditions.push(...userAndTypeConditions);

    // ✅ فلترة الطلبات الملغاة بحسب من قام بالإلغاء (user vs restaurant)
    const cancellationConditions = buildOrderCancellationConditions(req, {
        enforceCancelledStatusIfFiltered: false,
    });
    conditions.push(...cancellationConditions);

    const rawResult = await db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            dailyOrderNumber: orders.dailyOrderNumber,
            customerName: users.name,
            customerPhone: users.phone,
            alternatePhone: users.alternatePhone,
            customerEmail: users.email,
            isGuest: users.isGuest,
            rating: orders.rating,
            ratingComment: orders.ratingComment,
            orderType: orders.orderType,
            orderSource: orders.orderSource,
            paymentMethod: orders.paymentMethod,
            paymentMethodName: paymentMethods.name,
            paymentMethodNameAr: paymentMethods.nameAr,
            subtotal: orders.subtotal,
            deliveryFee: orders.deliveryFee,
            serviceFee: orders.serviceFee,
            appCommission: orders.appCommission,
            discountId: orders.discountId,
            discountType: orders.discountType,
            discountValue: orders.discountValue,
            discountSource: orders.discountSource,
            discountAmount: orders.discountAmount,
            couponId: orders.couponId,
            couponCode: orders.couponCode,
            firstOrderDiscountId: orders.firstOrderDiscountId,
            offerId: orders.offerId,
            isBundle: orders.isBundle,
            isPointsRedeemed: orders.isPointsRedeemed,
            redeemCode: orders.redeemCode,
            totalAmount: orders.totalAmount,
            status: orders.status,
            durationOrderPreparing: orders.durationOrderPreparing,
            cancelReasonId: orders.cancelReasonId,
            cancelReason: orders.cancelReason,
            cancelReasonType: orders.cancelReasonType,
            cancelledAt: orders.cancelledAt,
            note: orders.note,
            deliveryMan: {
                id: deliveryMen.id,
                name: deliveryMen.name,
                phone: deliveryMen.phone,
            },
            branchName: branches.name,
            zoneName: sql<string | null>`CASE WHEN ${orders.orderType} = 'delivery' THEN ${zones.name} ELSE NULL END`,
            addressLat: addresses.lat,
            addressLng: addresses.lng,
            shippingAddress: orders.shippingAddress,
            branchSnapshot: orders.branchSnapshot,
            createdAt: orders.createdAt,
            updatedAt: orders.updatedAt,
        })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .leftJoin(branches, eq(orders.branchId, branches.id))
        .leftJoin(deliveryMen, eq(orders.deliveryManId, deliveryMen.id))
        .leftJoin(addresses, eq(orders.addressId, addresses.id))
        .leftJoin(restaurantZoneDeliveryFees, eq(orders.zoneId, restaurantZoneDeliveryFees.id))
        .leftJoin(zones, or(eq(restaurantZoneDeliveryFees.zoneId, zones.id), eq(orders.zoneId, zones.id)))
        .leftJoin(paymentMethods, eq(orders.paymentMethod, paymentMethods.id))
        .where(and(...conditions))
        .orderBy(desc(orders.createdAt));

    const result = await Promise.all(
        (await withPosPayment(rawResult)).map(async ({ posDriverCash: _pos, ...o }) => {
            let shippingAddressData: any = o.shippingAddress;
            if (typeof shippingAddressData === "string") {
                try {
                    shippingAddressData = JSON.parse(shippingAddressData);
                    if (typeof shippingAddressData === "string") {
                        shippingAddressData = JSON.parse(shippingAddressData);
                    }
                } catch (e) {
                    shippingAddressData = null;
                }
            }

            let branchSnapshotData: any = o.branchSnapshot;
            if (typeof branchSnapshotData === "string") {
                try {
                    branchSnapshotData = JSON.parse(branchSnapshotData);
                    if (typeof branchSnapshotData === "string") {
                        branchSnapshotData = JSON.parse(branchSnapshotData);
                    }
                } catch (e) {
                    branchSnapshotData = null;
                }
            }

            let finalZoneName = o.zoneName;
            if (!finalZoneName && o.orderType === "delivery") {
                if (branchSnapshotData?.zoneName) {
                    finalZoneName = branchSnapshotData.zoneName;
                } else if (shippingAddressData?.addressZoneName) {
                    finalZoneName = shippingAddressData.addressZoneName;
                }
            }
            if (!finalZoneName && o.orderType === "delivery" && o.addressLat && o.addressLng) {
                const latNum = parseFloat(String(o.addressLat));
                const lngNum = parseFloat(String(o.addressLng));
                if (!isNaN(latNum) && !isNaN(lngNum)) {
                    const detected = await resolveZoneFromCoords(latNum, lngNum, adminRestaurantId);
                    if (detected) {
                        finalZoneName = detected.name;
                    }
                }
            }

            let couponDetails: any = null;
            if (o.couponCode) {
                try {
                    const [c] = await db.select({
                        id: coupons.id,
                        name: coupons.name,
                        nameAr: coupons.nameAr,
                        nameFr: coupons.nameFr,
                        code: coupons.code,
                    }).from(coupons).where(eq(coupons.code, o.couponCode)).limit(1);
                    if (c) couponDetails = c;
                } catch (e) { }
            }

            const pmDetails = resolvePaymentMethodDetails(o.paymentMethod, o.paymentMethodName, o.paymentMethodNameAr);
            const { addressLat, addressLng, ...rest } = o;
            return {
                ...rest,
                isBundle: Boolean(o.isBundle),
                offerId: o.offerId || null,
                paymentMethod: pmDetails.id,
                paymentMethodName: pmDetails.name,
                paymentMethodNameAr: pmDetails.nameAr,
                zoneName: finalZoneName,
                shippingAddress: shippingAddressData && typeof shippingAddressData === "object"
                    ? {
                        title: shippingAddressData.title ?? null,
                        street: shippingAddressData.street ?? null,
                        building: shippingAddressData.building ?? null,
                        floor: shippingAddressData.floor ?? null,
                        apartment: shippingAddressData.apartment ?? null,
                        landmark: shippingAddressData.landmark ?? null,
                        location: shippingAddressData.location ?? null,
                        fulladdress: shippingAddressData.fulladdress ?? null,
                        lat: shippingAddressData.lat ?? null,
                        lng: shippingAddressData.lng ?? null,
                        phone: shippingAddressData.phone ?? null,
                        addressZoneId: shippingAddressData.addressZoneId ?? null,
                        restaurantZoneId: shippingAddressData.restaurantZoneId ?? null,
                        addressZoneName: shippingAddressData.addressZoneName ?? null,
                        addressZoneNameAr: shippingAddressData.addressZoneNameAr ?? null,
                    }
                    : null,
                branchSnapshot: branchSnapshotData && typeof branchSnapshotData === "object"
                    ? {
                        id: branchSnapshotData.id ?? null,
                        name: branchSnapshotData.name ?? null,
                        nameAr: branchSnapshotData.nameAr ?? null,
                        nameFr: branchSnapshotData.nameFr ?? null,
                        address: branchSnapshotData.address ?? null,
                        addressAr: branchSnapshotData.addressAr ?? null,
                        addressFr: branchSnapshotData.addressFr ?? null,
                        phone: branchSnapshotData.phone ?? null,
                        status: branchSnapshotData.status ?? null,
                        zoneId: branchSnapshotData.zoneId ?? null,
                        zoneName: branchSnapshotData.zoneName ?? null,
                        zoneNameAr: branchSnapshotData.zoneNameAr ?? null,
                        cityId: branchSnapshotData.cityId ?? null,
                        cityName: branchSnapshotData.cityName ?? null,
                        cityNameAr: branchSnapshotData.cityNameAr ?? null,
                        oldBranch: branchSnapshotData.oldBranch ?? null,
                        note: branchSnapshotData.note ?? null,
                    }
                    : null,
                discount: {
                    discountId: o.discountId ?? null,
                    discountAmount: o.discountAmount ?? "0.00",
                    discountType: o.discountType ?? null,
                    discountValue: o.discountValue ?? null,
                    discountSource: o.discountSource ?? null,
                    couponId: o.couponId ?? null,
                    couponCode: o.couponCode ?? null,
                    couponName: couponDetails?.name ?? null,
                    couponNameAr: couponDetails?.nameAr ?? null,
                    couponNameFr: couponDetails?.nameFr ?? null,
                    firstOrderDiscountId: o.firstOrderDiscountId ?? null,
                },
            };
        })
    );

    // ✅ حساب الـ Summary: إجمالي عدد الأوردرات وإجمالي القيمة والخصم بناءً على نفس الفلتر
    const totalDiscountByStatus = result
        .reduce((sum, o) => sum + parseFloat(((o as any).discount?.discountAmount as string) ?? "0"), 0);
    const totalAmountBeforeDiscountByStatus = result
        .reduce((sum, o) => sum + parseFloat((o.totalAmount as string) ?? "0"), 0) + totalDiscountByStatus;
    const totalAmountAfterDiscountByStatus = result
        .reduce((sum, o) => sum + parseFloat((o.totalAmount as string) ?? "0"), 0);

    const summary = {
        totalOrders: result.length,
        totalDiscount: totalDiscountByStatus.toFixed(2),
        totalAmount: totalAmountBeforeDiscountByStatus.toFixed(2),
        totalAmountAfterDiscount: totalAmountAfterDiscountByStatus.toFixed(2),
        ...(await getRedeemPointsSummary(rawResult)),
    };

    return SuccessResponse(res, { message: `Get ${status} orders success`, summary, data: result });
};

// ==========================================
// APIs لكل حالة أوردر
// ==========================================
export const getPendingOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "pending");
export const getAcceptedOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "accepted");
export const getPreparingOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "preparing");
export const getOutForDeliveryOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "out_for_delivery");
export const getDeliveredOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "delivered");
export const getCancelledOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "cancelled");
export const getRefundOrders = async (req: Request, res: Response) => getOrdersByStatus(req, res, "refund");

// ==========================================
// 2. جلب تفاصيل أوردر معين بالـ ID (كامل)
// ==========================================
export const getRestaurantOrderById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;

    // 1. جلب البيانات الأساسية للأوردر
    const [orderDetail] = await db.select({
        order: orders,
        customer: {
            id: users.id,
            name: users.name,
            phone: users.phone,
            alternatePhone: users.alternatePhone,
            email: users.email,
            isGuest: users.isGuest,
        },
        branch: {
            id: branches.id,
            name: branches.name,
        },
        restaurant: {
            id: restaurants.id,
            name: restaurants.name,
        },
        address: {
            id: addresses.id,
            type: addresses.type,
            title: addresses.title,
            lat: addresses.lat,
            lng: addresses.lng,
            street: addresses.street,
            number: addresses.number,
            floor: addresses.floor,
            apartment: addresses.apartment,
            landmark: addresses.landmark,
            location: addresses.location,
        },
        zone: {
            id: zones.id,
            name: zones.name,
            nameAr: zones.nameAr,
            nameFr: zones.nameFr,
        },
        driver: {
            id: deliveryMen.id,
            name: deliveryMen.name,
            phone: deliveryMen.phone,
        },
        paymentMethodData: {
            id: paymentMethods.id,
            name: paymentMethods.name,
            nameAr: paymentMethods.nameAr,
        },
    })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .leftJoin(branches, eq(orders.branchId, branches.id))
        .leftJoin(restaurants, eq(orders.restaurantId, restaurants.id))
        .leftJoin(deliveryMen, eq(orders.deliveryManId, deliveryMen.id))
        .leftJoin(addresses, eq(orders.addressId, addresses.id))
        .leftJoin(restaurantZoneDeliveryFees, eq(orders.zoneId, restaurantZoneDeliveryFees.id))
        .leftJoin(zones, eq(restaurantZoneDeliveryFees.zoneId, zones.id))
        .leftJoin(paymentMethods, eq(orders.paymentMethod, paymentMethods.id))
        .where(eq(orders.id, id))
        .limit(1);

    if (!orderDetail) throw new NotFound("Order not found");

    // 🛡️ حماية الصلاحيات
    if (orderDetail.order.restaurantId !== adminRestaurantId) {
        throw new BadRequest("Unauthorized: Order does not belong to your restaurant");
    }
    if (adminBranchId && orderDetail.order.branchId !== adminBranchId) {
        throw new BadRequest("Unauthorized: Order does not belong to your branch");
    }

    // ==========================================
    // 🗺️ Fallback: استنتاج الزون من إحداثيات العنوان (lat, lng) إذا كان zone فارغاً
    // ==========================================
    let resolvedZone = (orderDetail.zone && orderDetail.zone.id)
        ? orderDetail.zone
        : null;

    const restaurantId = orderDetail.order.restaurantId;
    const addrLat = orderDetail.address?.lat ? parseFloat(String(orderDetail.address.lat)) : null;
    const addrLng = orderDetail.address?.lng ? parseFloat(String(orderDetail.address.lng)) : null;

    if (!resolvedZone && addrLat !== null && addrLng !== null && !isNaN(addrLat) && !isNaN(addrLng)) {
        const detected = await resolveZoneFromCoords(addrLat, addrLng, restaurantId);
        if (detected) {
            resolvedZone = {
                id: detected.id,
                name: detected.name,
                nameAr: detected.nameAr ?? "",
                nameFr: detected.nameFr ?? "",
            };
        }
    }

    // ==========================================
    // 🏢 استنتاج الفرع (Branch) بناءً على الـ Zone إذا لم يكن محدداً في الأوردر
    // ==========================================
    let resolvedBranch = (orderDetail.branch && orderDetail.branch.id)
        ? orderDetail.branch
        : null;

    const targetZoneId = resolvedZone?.id;

    if ((!resolvedBranch || !resolvedBranch.id) && targetZoneId && restaurantId) {
        const [matchedBranch] = await db
            .select({
                id: branches.id,
                name: branches.name,
            })
            .from(branches)
            .where(
                and(
                    eq(branches.restaurantId, restaurantId),
                    eq(branches.zoneId, targetZoneId),
                    eq(branches.status, "active")
                )
            )
            .limit(1);

        if (matchedBranch) {
            resolvedBranch = matchedBranch;
        }
    }

    // Fallback: إذا لم نجد فرعاً خاصاً بالزون، نجلب أي فرع نشط للمطعم
    if ((!resolvedBranch || !resolvedBranch.id) && restaurantId) {
        const [fallbackBranch] = await db
            .select({
                id: branches.id,
                name: branches.name,
            })
            .from(branches)
            .where(
                and(
                    eq(branches.restaurantId, restaurantId),
                    eq(branches.status, "active")
                )
            )
            .limit(1);

        if (fallbackBranch) {
            resolvedBranch = fallbackBranch;
        }
    }

    // 2. جلب أصناف الأكل (Order Items)
    const items = await db.select({
        id: orderItems.id,
        foodId: orderItems.foodId,
        quantity: orderItems.quantity,
        basePrice: orderItems.basePrice,
        variationsPrice: orderItems.variationsPrice,
        addonsPrice: orderItems.addonsPrice,
        totalPrice: orderItems.totalPrice,
        note: orderItems.note,
        variations: orderItems.variations,
        addons: orderItems.addons,
        foodName: food.name,
        foodNameAr: food.nameAr,
        foodNameFr: food.nameFr,
        foodImage: food.image,
        foodDescription: food.description,
    })
        .from(orderItems)
        .leftJoin(food, eq(orderItems.foodId, food.id))
        .where(eq(orderItems.orderId, id));

    // ✅ 3. تنظيف الـ Variations وجلب الأسماء وحساب السعر ديناميكياً
    const formattedItems = await Promise.all(items.map(async (item) => {
        let cleanVariations = item.variations;

        if (typeof cleanVariations === 'string') {
            try {
                cleanVariations = JSON.parse(cleanVariations);
                if (typeof cleanVariations === 'string') {
                    cleanVariations = JSON.parse(cleanVariations);
                }
            } catch (error) {
                console.error("Error parsing variations for item ID:", item.id);
            }
        }

        let totalCalculatedVarPrice = 0;

        if (Array.isArray(cleanVariations) && cleanVariations.length > 0) {
            cleanVariations = await Promise.all(cleanVariations.map(async (v: any) => {
                // 1. مرونة في استخراج الـ IDs من الـ JSON
                const varId = v.variationId || v.id || v.variation_id;
                const optId = v.optionId || v.option_id || (v.option && v.option.id);

                let variationName = v.variationName || v.name || "Unknown";
                let variationNameAr = v.variationNameAr || v.nameAr || "غير معروف";
                let optionName = v.optionName || v.value || "Unknown";
                let optionNameAr = v.optionNameAr || v.valueAr || "غير معروف";

                // 2. البحث في جدول foodVariations في حال لم تكن الخواص موجودة كـ snapshot
                if (varId) {
                    const [varDb] = await db
                        .select()
                        .from(foodVariations)
                        .where(eq(foodVariations.id, varId))
                        .limit(1);

                    if (varDb) {
                        variationName = varDb.name || variationName;
                        variationNameAr = varDb.nameAr || variationNameAr;
                    }
                }

                // 3. البحث في جدول variationOptions
                if (optId) {
                    const [optDb] = await db
                        .select()
                        .from(variationOptions)
                        .where(eq(variationOptions.id, optId))
                        .limit(1);

                    let optPrice = parseFloat(v.additionalPrice || v.price || "0");
                    if (optDb) {
                        optionName = optDb.optionName || optionName;
                        optionNameAr = optDb.optionNameAr || optionNameAr;

                        const price = parseFloat((optDb as any).price || optDb.additionalPrice || "0");
                        totalCalculatedVarPrice += price;
                        if (!optPrice && price) {
                            optPrice = price;
                        }
                    } else {
                        totalCalculatedVarPrice += optPrice;
                    }

                    return {
                        ...v,
                        variationId: varId,
                        optionId: optId,
                        variationName,
                        variationNameAr,
                        optionName,
                        optionNameAr,
                        additionalPrice: optPrice.toFixed(2),
                        price: optPrice.toFixed(2),
                    };
                }

                const fallbackPrice = parseFloat(v.additionalPrice || v.price || "0");
                totalCalculatedVarPrice += fallbackPrice;

                return {
                    ...v,
                    variationId: varId,
                    optionId: optId,
                    variationName,
                    variationNameAr,
                    optionName,
                    optionNameAr,
                    additionalPrice: fallbackPrice.toFixed(2),
                    price: fallbackPrice.toFixed(2),
                };
            }));
        }
        const finalVarPrice = item.variationsPrice != null
            ? parseFloat(item.variationsPrice)
            : totalCalculatedVarPrice;
        const finalAddonsPrice = parseFloat(item.addonsPrice || "0");
        const finalTotalPrice = item.totalPrice != null
            ? parseFloat(item.totalPrice)
            : (parseFloat(item.basePrice || "0") + finalVarPrice + finalAddonsPrice) * item.quantity;

        // 🌟 جلب تفاصيل الـ Addons اللي اختارها العميل فعلاً
        let foodAddons: any[] = [];
        let selectedAddonIds = item.addons;
        if (typeof selectedAddonIds === "string") {
            try {
                selectedAddonIds = JSON.parse(selectedAddonIds);
            } catch {
                selectedAddonIds = [];
            }
        }
        if (Array.isArray(selectedAddonIds) && selectedAddonIds.length > 0) {
            // استخراج معرفات الإضافات (IDs) في حال كانت مصفوفة من الكائنات
            const extractedIds = selectedAddonIds.map((addon: any) => {
                if (typeof addon === "string") return addon;
                if (addon && addon.addonId) return String(addon.addonId);
                if (addon && addon.id) return String(addon.id);
                return String(addon);
            }).filter(id => id && id.trim() !== "" && id !== "[object Object]");

            if (extractedIds.length > 0) {
                foodAddons = await db
                    .select({
                        id: addons.id,
                        name: addons.name,
                        nameAr: addons.nameAr,
                        nameFr: addons.nameFr,
                        price: addons.price,
                        status: addons.status,
                        categoryId: addons.adonescategoryid,
                    })
                    .from(addons)
                    .where(inArray(addons.id, extractedIds));

                // Show the price charged on the order (it can differ from the addon's main price)
                const chargedPrices = new Map<string, any>(
                    (selectedAddonIds as any[]).map((a: any): [string, any] => [String(a?.addonId || a?.id || a), a?.price])
                );
                foodAddons = foodAddons.map((a) => ({ ...a, price: chargedPrices.get(a.id) ?? a.price }));
            }
        }

        return {
            ...item,
            addons: foodAddons,
            variationsPrice: finalVarPrice.toFixed(2),
            addonsPrice: finalAddonsPrice.toFixed(2),
            totalPrice: finalTotalPrice.toFixed(2),
            variations: cleanVariations,
        };
    }));

    // 4. جلب بيانات وسيلة الدفع
    let pmDetails = resolvePaymentMethodDetails(
        orderDetail.order.paymentMethod,
        orderDetail.paymentMethodData?.name,
        orderDetail.paymentMethodData?.nameAr
    );

    if (!pmDetails.name && orderDetail.order.paymentMethod && orderDetail.order.paymentMethod.length === 36) {
        try {
            const [pm] = await db.select({
                id: paymentMethods.id,
                name: paymentMethods.name,
                nameAr: paymentMethods.nameAr
            }).from(paymentMethods).where(eq(paymentMethods.id, orderDetail.order.paymentMethod)).limit(1);

            if (pm) {
                pmDetails = {
                    id: pm.id,
                    name: pm.name,
                    nameAr: pm.nameAr,
                };
            }
        } catch (error) {
            console.error("Error fetching payment method:", error);
        }
    }
    if (!pmDetails.name) {
        const [pos] = await withPosPayment([{ id: orderDetail.order.id, paymentMethodName: null, paymentMethodNameAr: null }]);
        pmDetails = { ...pmDetails, name: pos.paymentMethodName, nameAr: pos.paymentMethodNameAr };
    }

    // 5. حساب إجمالي عدد طلبات العميل في هذا المطعم
    // let userTotalOrders = 0;
    // if (orderDetail.order.userId && restaurantId) {
    //     const [userPoints] = await db
    //         .select({ totalOrders: userRestaurantPoints.totalOrders })
    //         .from(userRestaurantPoints)
    //         .where(
    //             and(
    //                 eq(userRestaurantPoints.userId, orderDetail.order.userId),
    //                 eq(userRestaurantPoints.restaurantId, restaurantId)
    //             )
    //         );
    //     userTotalOrders = Number(userPoints?.totalOrders || 0);
    // }
    let userTotalOrders = 0;
    if (orderDetail.order.userId && restaurantId) {
        const [userOrdersCount] = await db
            .select({ totalOrders: sql<number>`COUNT(*)` })
            .from(orders)
            .where(
                and(
                    eq(orders.userId, orderDetail.order.userId),
                    eq(orders.restaurantId, restaurantId),
                    excludeUnpaidVisaOrders(),
                )
            );
        userTotalOrders = Number(userOrdersCount?.totalOrders || 0);
    }

    // Fetch discount and coupon names for the detail view
    let discountDetails: any = null;
    if (orderDetail.order.discountId) {
        const [disc] = await db.select({
            id: discounts.id,
            name: discounts.name,
            nameAr: discounts.nameAr,
            nameFr: discounts.nameFr,
        }).from(discounts).where(eq(discounts.id, orderDetail.order.discountId)).limit(1);
        if (disc) discountDetails = disc;
    }

    let couponDetails: any = null;
    if (orderDetail.order.couponId) {
        const [coup] = await db.select({
            id: coupons.id,
            name: coupons.name,
            nameAr: coupons.nameAr,
            nameFr: coupons.nameFr,
            code: coupons.code,
        }).from(coupons).where(eq(coupons.id, orderDetail.order.couponId)).limit(1);
        if (coup) couponDetails = coup;
    }

    let offerDetails: any = null;
    if (orderDetail.order.offerId) {
        try {
            const [off] = await db
                .select({
                    id: offers.id,
                    name: offers.name,
                    nameAr: offers.nameAr,
                    nameFr: offers.nameFr,
                    price: offers.price,
                    image: offers.image,
                })
                .from(offers)
                .where(eq(offers.id, orderDetail.order.offerId))
                .limit(1);
            if (off) offerDetails = off;
        } catch (e) {
            console.error("Error fetching offer for order:", e);
        }
    }

    // 🟢 حل مشكلة فك تشفير الـ JSON لبيانات الـ Snapshot إذا رجعت كـ String من قاعدة البيانات
    let shippingAddressData: any = orderDetail.order.shippingAddress;
    if (typeof shippingAddressData === "string") {
        try {
            shippingAddressData = JSON.parse(shippingAddressData);
            if (typeof shippingAddressData === "string") {
                shippingAddressData = JSON.parse(shippingAddressData);
            }
        } catch (e) {
            console.error("Error parsing shippingAddress:", e);
        }
    }

    let branchSnapshotData: any = orderDetail.order.branchSnapshot;
    if (typeof branchSnapshotData === "string") {
        try {
            branchSnapshotData = JSON.parse(branchSnapshotData);
            if (typeof branchSnapshotData === "string") {
                branchSnapshotData = JSON.parse(branchSnapshotData);
            }
        } catch (e) {
            console.error("Error parsing branchSnapshot:", e);
        }
    }

    return SuccessResponse(res, {
        message: "Get order details success",
        data: {
            id: orderDetail.order.id,
            orderNumber: orderDetail.order.orderNumber,
            dailyOrderNumber: orderDetail.order.dailyOrderNumber, // ✅ الرقم التسلسلي اليومي
            isBundle: Boolean(orderDetail.order.isBundle),
            offerId: orderDetail.order.offerId ?? null,
            offer: offerDetails,
            orderType: orderDetail.order.orderType,
            orderSource: orderDetail.order.orderSource,
            status: orderDetail.order.status,
            cancelReasonId: orderDetail.order.cancelReasonId,
            cancelReason: orderDetail.order.cancelReason,
            cancelReasonType: orderDetail.order.cancelReasonType,
            cancelledAt: orderDetail.order.cancelledAt,
            note: orderDetail.order.note,
            subtotal: orderDetail.order.subtotal,
            deliveryFee: orderDetail.order.deliveryFee,
            serviceFee: orderDetail.order.serviceFee,
            appCommission: orderDetail.order.appCommission,
            // Kept flat for backward-compat
            discountAmount: orderDetail.order.discountAmount,
            couponCode: orderDetail.order.couponCode,
            totalAmount: orderDetail.order.totalAmount,
            // Structured discount object with names
            discount: {
                discountId: orderDetail.order.discountId ?? null,
                discountAmount: orderDetail.order.discountAmount ?? null,
                discountType: orderDetail.order.discountType ?? null,
                discountValue: orderDetail.order.discountValue ?? null,
                discountSource: orderDetail.order.discountSource ?? null,
                discountName: discountDetails?.name ?? null,
                discountNameAr: discountDetails?.nameAr ?? null,
                discountNameFr: discountDetails?.nameFr ?? null,
                couponId: orderDetail.order.couponId ?? null,
                couponCode: orderDetail.order.couponCode ?? null,
                couponName: couponDetails?.name ?? null,
                couponNameAr: couponDetails?.nameAr ?? null,
                couponNameFr: couponDetails?.nameFr ?? null,
            },
            rating: orderDetail.order.rating,
            ratingComment: orderDetail.order.ratingComment,
            isPointsRedeemed: orderDetail.order.isPointsRedeemed,
            redeemCode: orderDetail.order.redeemCode,
            redeemCodeExpiresAt: orderDetail.order.redeemCodeExpiresAt,
            createdAt: orderDetail.order.createdAt,
            updatedAt: orderDetail.order.updatedAt,
            durationOrderPreparing: orderDetail.order.durationOrderPreparing,
            customer: {
                ...orderDetail.customer,
                totalOrders: userTotalOrders,
            },

            // ✅ إرجاع معرف واسم وسيلة الدفع بالعربي والإنجليزي
            paymentMethod: pmDetails.id,
            paymentMethodName: pmDetails.name,
            paymentMethodNameAr: pmDetails.nameAr,

            deliveryManId: orderDetail.order.deliveryManId,
            deliveryMan: orderDetail.driver,
            driver: orderDetail.driver,

            branchId: resolvedBranch?.id || orderDetail.order.branchId || null,
            branch: resolvedBranch || orderDetail.branch || null,
            restaurant: orderDetail.restaurant,

            // Live address (current data from addresses table)
            address: orderDetail.address,
            zone: resolvedZone,
            zoneName: resolvedZone?.name || null,

            // ✅ Snapshot: بيانات عنوان التوصيل كما كانت وقت تسجيل الأوردر
            shippingAddress: shippingAddressData && typeof shippingAddressData === "object"
                ? {
                    title: shippingAddressData.title ?? null,
                    street: shippingAddressData.street ?? null,
                    building: shippingAddressData.building ?? null,
                    floor: shippingAddressData.floor ?? null,
                    apartment: shippingAddressData.apartment ?? null,
                    landmark: shippingAddressData.landmark ?? null,
                    location: shippingAddressData.location ?? null,
                    fulladdress: shippingAddressData.fulladdress ?? null,
                    lat: shippingAddressData.lat ?? null,
                    lng: shippingAddressData.lng ?? null,
                    phone: shippingAddressData.phone ?? null,
                    addressZoneId: shippingAddressData.addressZoneId ?? null,
                    restaurantZoneId: shippingAddressData.restaurantZoneId ?? null,
                    addressZoneName: shippingAddressData.addressZoneName ?? null,
                    addressZoneNameAr: shippingAddressData.addressZoneNameAr ?? null,
                }
                : null,

            // ✅ Snapshot: بيانات الفرع كما كانت وقت تسجيل الأوردر
            branchSnapshot: branchSnapshotData && typeof branchSnapshotData === "object"
                ? {
                    id: branchSnapshotData.id ?? null,
                    name: branchSnapshotData.name ?? null,
                    nameAr: branchSnapshotData.nameAr ?? null,
                    nameFr: branchSnapshotData.nameFr ?? null,
                    address: branchSnapshotData.address ?? null,
                    addressAr: branchSnapshotData.addressAr ?? null,
                    addressFr: branchSnapshotData.addressFr ?? null,
                    phone: branchSnapshotData.phone ?? null,
                    status: branchSnapshotData.status ?? null,
                    zoneId: branchSnapshotData.zoneId ?? null,
                    zoneName: branchSnapshotData.zoneName ?? null,
                    zoneNameAr: branchSnapshotData.zoneNameAr ?? null,
                    cityId: branchSnapshotData.cityId ?? null,
                    cityName: branchSnapshotData.cityName ?? null,
                    cityNameAr: branchSnapshotData.cityNameAr ?? null,
                    oldBranch: branchSnapshotData.oldBranch ?? null,
                    note: branchSnapshotData.note ?? null,
                }
                : null,

            items: formattedItems
        }
    });
};
// ==========================================
// 3. تحديث حالة الأوردر (مع إرجاع الفلوس والعمولة لو المطعم كنسل)
// تحديث حالة الأوردر (إرجاع المحفظة + التسوية + إضافة النقاط عند delivered)
// ==========================================
export const updateOrderStatus = async (req: Request, res: Response) => {
    const { orderId } = req.params;
    const { status, cancelReasonId, customReason, deliveryManId } = req.body;

    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;

    if (!status) throw new BadRequest("Status is required");

    // ---------- Load + authorize ----------
    const [existingOrder] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!existingOrder) throw new NotFound("Order not found");

    if (existingOrder.restaurantId !== adminRestaurantId) throw new BadRequest("Unauthorized");
    if (adminBranchId && existingOrder.branchId !== adminBranchId) throw new BadRequest("Unauthorized");

    // ---------- Delivery man ownership ----------
    let finalDeliveryManId: string | null = null;
    if (deliveryManId) {
        const [deliveryMan] = await db
            .select()
            .from(deliveryMen)
            .where(
                and(
                    eq(deliveryMen.id, deliveryManId),
                    eq(deliveryMen.restaurantId, adminRestaurantId),
                    eq(deliveryMen.isDeleted, false)
                )
            )
            .limit(1);

        if (!deliveryMan) {
            throw new NotFound("Delivery man not found or does not belong to your restaurant");
        }
        finalDeliveryManId = deliveryMan.id;
    }

    // ---------- Status flow validation ----------
    const currentStatus = existingOrder.status as string;

    const finalStatuses = ["cancelled", "refund"];
    if (finalStatuses.includes(currentStatus)) {
        throw new BadRequest(`Order is already ${currentStatus} and cannot be changed`);
    }

    const statusFlowOrder: Record<string, number> = {
        pending: 1,
        accepted: 2,
        preparing: 3,
        out_for_delivery: 4,
        delivered: 5,
    };

    if (statusFlowOrder[currentStatus] && statusFlowOrder[status]) {
        if (statusFlowOrder[status] === statusFlowOrder[currentStatus]) {
            throw new BadRequest(`Order is already ${currentStatus}`);
        }
        if (statusFlowOrder[status] < statusFlowOrder[currentStatus]) {
            throw new BadRequest(`Cannot revert status from ${currentStatus} to ${status}`);
        }
    } else if (currentStatus === status) {
        throw new BadRequest(`Order is already ${currentStatus}`);
    }

    // ---------- Cancel reason ----------
    let cancel: { reasonId: string | null; reasonText: string | null } | undefined;

    if (status === "cancelled") {
        const inputCustomReason = typeof customReason === "string" ? customReason.trim() : "";

        if (cancelReasonId) {
            const [found] = await db
                .select()
                .from(selectReasons)
                .where(and(eq(selectReasons.id, cancelReasonId), eq(selectReasons.type, "restaurant")))
                .limit(1);
            if (!found) throw new BadRequest("Invalid cancel reason for restaurant");
            cancel = { reasonId: found.id, reasonText: inputCustomReason || found.name };
        } else if (inputCustomReason) {
            cancel = { reasonId: null, reasonText: inputCustomReason };
        } else {
            throw new BadRequest("Cancel reason or cancel reason ID is required when cancelling an order");
        }
    }

    // ---------- Delegate to shared service ----------
    const result = await changeOrderStatus({
        orderId,
        status,
        expectedCurrentStatuses: [currentStatus], // guards against concurrent changes (e.g. the cron)
        deliveryManId: finalDeliveryManId,
        cancel,
        source: "admin",
    });

    if (!result.changed) {
        throw new BadRequest("Order status was changed by someone else. Please refresh and try again.");
    }

    return SuccessResponse(res, { message: `Order status successfully updated to ${status}` });
};

// ==========================================
// تحديث مدة تحضير الأوردر (بـ دقائق)
// ==========================================
export const setOrderPreparingDuration = async (req: Request, res: Response) => {
    const { orderId } = req.params;
    const { duration } = req.body;

    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;

    const [existingOrder] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!existingOrder) throw new NotFound('Order not found');

    if (existingOrder.restaurantId !== adminRestaurantId) throw new BadRequest('Unauthorized');
    if (adminBranchId && existingOrder.branchId !== adminBranchId) throw new BadRequest('Unauthorized');

    let finalDuration = duration;

    // إذا لم يرسل الآدمن duration، نعتمد الوقت الأقصى حسب نوع الأوردر (delivery / takeaway / dine_in)
    if (typeof finalDuration !== 'number') {
        const [settings] = await db
            .select({
                maxDeliveryTime: restaurantSettings.maxDeliveryTime,
                maxTakeAwayTime: restaurantSettings.maxTakeAwayTime,
                maxDineInTime: restaurantSettings.maxDineInTime,
            })
            .from(restaurantSettings)
            .where(eq(restaurantSettings.restaurantId, existingOrder.restaurantId))
            .limit(1);

        const orderType = existingOrder.orderType || 'delivery';
        if (orderType === 'takeaway') {
            finalDuration = settings?.maxTakeAwayTime ?? 25;
        } else if (orderType === 'dine_in') {
            finalDuration = settings?.maxDineInTime ?? 25;
        } else {
            finalDuration = settings?.maxDeliveryTime ?? 25;
        }
    }

    if (finalDuration < 0) {
        throw new BadRequest('Invalid duration value');
    }

    await db.update(orders)
        .set({ durationOrderPreparing: finalDuration, updatedAt: new Date() })
        .where(eq(orders.id, orderId));

    return SuccessResponse(res, {
        message: 'Order preparing duration updated successfully',
        durationOrderPreparing: finalDuration
    });
};

// جلب أسباب الإلغاء حسب النوع (user أو restaurant)
export const getReasons = async (req: Request, res: Response) => {
    const type = req.query.type as string;

    // Default to "restaurant" if type is not provided or not "user"
    const targetType = type === "user" ? "user" : "restaurant";

    const reasons = await db
        .select()
        .from(selectReasons)
        .where(
            and(
                eq(selectReasons.status, "active"),
                eq(selectReasons.type, targetType)
            )
        );

    return SuccessResponse(res, {
        message: "Active reasons fetched successfully",
        data: reasons
    });
};

// ==========================================
// 5. إنشاء فاتورة (PDF) لطلب معين
// ==========================================
export const generateOrderInvoicePDF = async (req: Request, res: Response) => {
    const { orderId } = req.params;
    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;

    // 🌐 تحديد لغة الفاتورة (الافتراضي عربي، وإذا تم إرسال lang=en تكون إنجليزية)
    const lang = (req.query.lang as string || "").trim().toLowerCase();
    const isAr = lang !== "en";

    // 1. جلب البيانات الأساسية للأوردر
    const [orderDetail] = await db.select({
        order: orders,
        customer: {
            id: users.id,
            name: users.name,
            phone: users.phone,
        },
        branch: {
            id: branches.id,
            name: branches.name,
            nameAr: branches.nameAr,
        },
        restaurant: {
            id: restaurants.id,
            name: restaurants.name,
            nameAr: restaurants.nameAr,
        },
        address: addresses,
        zone: {
            id: zones.id,
            name: zones.name,
            nameAr: zones.nameAr,
        },
        paymentMethodData: {
            id: paymentMethods.id,
            name: paymentMethods.name,
            nameAr: paymentMethods.nameAr,
        },
    })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .leftJoin(branches, eq(orders.branchId, branches.id))
        .leftJoin(restaurants, eq(orders.restaurantId, restaurants.id))
        .leftJoin(addresses, eq(orders.addressId, addresses.id))
        .leftJoin(restaurantZoneDeliveryFees, eq(orders.zoneId, restaurantZoneDeliveryFees.id))
        .leftJoin(zones, eq(restaurantZoneDeliveryFees.zoneId, zones.id))
        .leftJoin(paymentMethods, eq(orders.paymentMethod, paymentMethods.id))
        .where(eq(orders.id, orderId))
        .limit(1);

    if (!orderDetail) throw new NotFound("Order not found");

    // 🛡️ حماية الصلاحيات
    if (orderDetail.order.restaurantId !== adminRestaurantId) {
        throw new BadRequest("Unauthorized: Order does not belong to your restaurant");
    }
    if (adminBranchId && orderDetail.order.branchId !== adminBranchId) {
        throw new BadRequest("Unauthorized: Order does not belong to your branch");
    }

    // 🟢 فك تشفير JSON للـ shippingAddress والـ branchSnapshot
    let shippingAddressData: any = orderDetail.order.shippingAddress;
    if (typeof shippingAddressData === "string") {
        try {
            shippingAddressData = JSON.parse(shippingAddressData);
            if (typeof shippingAddressData === "string") {
                shippingAddressData = JSON.parse(shippingAddressData);
            }
        } catch (e) {
            console.error("Error parsing shippingAddress for PDF:", e);
        }
    }

    let branchSnapshotData: any = orderDetail.order.branchSnapshot;
    if (typeof branchSnapshotData === "string") {
        try {
            branchSnapshotData = JSON.parse(branchSnapshotData);
            if (typeof branchSnapshotData === "string") {
                branchSnapshotData = JSON.parse(branchSnapshotData);
            }
        } catch (e) {
            console.error("Error parsing branchSnapshot for PDF:", e);
        }
    }

    // ==========================================
    // 🗺️ Fallback: استنتاج الزون والفرع للـ PDF من السناب شوت أو إحداثيات العنوان
    // ==========================================
    let pdfZoneName = branchSnapshotData?.zoneName || shippingAddressData?.addressZoneName || orderDetail.zone?.name || "";
    let pdfZoneNameAr = branchSnapshotData?.zoneNameAr || shippingAddressData?.addressZoneNameAr || orderDetail.zone?.nameAr || "";
    let pdfZoneId = branchSnapshotData?.zoneId || shippingAddressData?.addressZoneId || orderDetail.zone?.id || null;

    const addrLat = shippingAddressData?.lat ? parseFloat(String(shippingAddressData.lat)) : (orderDetail.address?.lat ? parseFloat(String(orderDetail.address.lat)) : null);
    const addrLng = shippingAddressData?.lng ? parseFloat(String(shippingAddressData.lng)) : (orderDetail.address?.lng ? parseFloat(String(orderDetail.address.lng)) : null);

    if (!pdfZoneName && addrLat !== null && addrLng !== null && !isNaN(addrLat) && !isNaN(addrLng)) {
        const detected = await resolveZoneFromCoords(addrLat, addrLng, orderDetail.order.restaurantId);
        if (detected) {
            pdfZoneName = detected.name;
            pdfZoneId = detected.id;
        }
    }

    let pdfBranchName = branchSnapshotData?.name || orderDetail.branch?.name || "";
    let pdfBranchNameAr = branchSnapshotData?.nameAr || orderDetail.branch?.nameAr || "";
    if (!pdfBranchName && pdfZoneId && orderDetail.order.restaurantId) {
        const [matchedBranch] = await db
            .select({ name: branches.name, nameAr: branches.nameAr })
            .from(branches)
            .where(
                and(
                    eq(branches.restaurantId, orderDetail.order.restaurantId),
                    eq(branches.zoneId, pdfZoneId),
                    eq(branches.status, "active")
                )
            )
            .limit(1);
        if (matchedBranch) {
            pdfBranchName = matchedBranch.name;
            pdfBranchNameAr = matchedBranch.nameAr || "";
        }
    }

    // 2. جلب أصناف الأكل والتفاصيل (Variations)
    const items = await db.select({
        quantity: orderItems.quantity,
        basePrice: orderItems.basePrice,
        variationsPrice: orderItems.variationsPrice,
        totalPrice: orderItems.totalPrice,
        finalWeight: sql<string | null>`COALESCE(${orderItems.finalWeight}, ${orderItems.orderedWeight})`,
        variations: orderItems.variations,
        foodName: food.name,
        foodNameAr: food.nameAr,
    })
        .from(orderItems)
        .leftJoin(food, eq(orderItems.foodId, food.id))
        .where(eq(orderItems.orderId, orderId));

    // تجهيز تفاصيل الفارييشنز وحساب السعر وربطه بالاسم
    const formattedItems = await Promise.all(items.map(async (item) => {
        let cleanVariations = item.variations;
        if (typeof cleanVariations === 'string') {
            try {
                cleanVariations = JSON.parse(cleanVariations);
                if (typeof cleanVariations === 'string') cleanVariations = JSON.parse(cleanVariations);
            } catch (error) { }
        }

        let varDetails: { name: string, price: number }[] = [];
        let totalCalculatedVarPrice = 0;

        if (Array.isArray(cleanVariations) && cleanVariations.length > 0) {
            await Promise.all(cleanVariations.map(async (v: any) => {
                if (v.optionId) {
                    const [optDb] = await db.select().from(variationOptions).where(eq(variationOptions.id, v.optionId)).limit(1);
                    if (optDb) {
                        const resolvedArabicName =
                            (typeof optDb.optionNameAr === "string" && optDb.optionNameAr.trim()) ? optDb.optionNameAr :
                                (typeof v.optionNameAr === "string" && v.optionNameAr.trim()) ? v.optionNameAr :
                                    (typeof v.valueAr === "string" && v.valueAr.trim()) ? v.valueAr :
                                        (typeof v.option?.optionNameAr === "string" && v.option.optionNameAr.trim()) ? v.option.optionNameAr :
                                            "";

                        const resolvedEnglishName =
                            optDb.optionName ||
                            v.optionName ||
                            v.value ||
                            v.option?.optionName ||
                            v.option?.value ||
                            "Extra";

                        const name = resolvedArabicName || resolvedEnglishName;
                        const price = parseFloat((optDb as any).price || optDb.additionalPrice || "0");
                        varDetails.push({ name, price });
                        totalCalculatedVarPrice += price;
                    }
                }
            }));
        }

        const finalVarPrice = parseFloat(item.variationsPrice as string || "0") > 0 ? parseFloat(item.variationsPrice as string || "0") : totalCalculatedVarPrice;
        // Weighted rows: basePrice is per weight unit, so the stored line total is authoritative.
        const finalTotalPrice = item.finalWeight != null
            ? parseFloat(item.totalPrice as string || "0")
            : (parseFloat(item.basePrice as string || "0") + finalVarPrice) * item.quantity;

        return {
            ...item,
            finalTotalPrice,
            variationDetails: varDetails
        };
    }));

    // 3. جلب اسم وسيلة الدفع بدل الـ ID
    let pmDetails = resolvePaymentMethodDetails(
        orderDetail.order.paymentMethod,
        orderDetail.paymentMethodData?.name,
        orderDetail.paymentMethodData?.nameAr
    );

    if (!pmDetails.name && orderDetail.order.paymentMethod && orderDetail.order.paymentMethod.length === 36) {
        try {
            const [pm] = await db.select({
                id: paymentMethods.id,
                name: paymentMethods.name,
                nameAr: paymentMethods.nameAr,
            }).from(paymentMethods).where(eq(paymentMethods.id, orderDetail.order.paymentMethod)).limit(1);

            if (pm) {
                pmDetails = {
                    id: pm.id,
                    name: pm.name,
                    nameAr: pm.nameAr,
                };
            }
        } catch (error) {
            console.error("Error fetching payment method for PDF:", error);
        }
    }
    if (!pmDetails.name) {
        const [pos] = await withPosPayment([{ id: orderDetail.order.id, paymentMethodName: null, paymentMethodNameAr: null }]);
        pmDetails = { ...pmDetails, name: pos.paymentMethodName, nameAr: pos.paymentMethodNameAr };
    }

    const paymentName = pmDetails.name || pmDetails.nameAr || "Unknown";

    // 4. إنشاء الـ PDF بحجم إيصال حراري
    const doc = new PDFDocument({ margin: 20, size: [250, 600] });

    // تسجيل خط يدعم اللغة العربية بكافة تشكيلاتها
    const cairoPath = path.join(process.cwd(), 'assets', 'fonts', 'Cairo-Regular.ttf');
    const fontPath = path.join(process.cwd(), 'assets', 'fonts', 'Arial.ttf');
    const chosenFontPath = fs.existsSync(cairoPath) ? cairoPath : (fs.existsSync(fontPath) ? fontPath : null);

    if (chosenFontPath) {
        doc.registerFont('CairoFont', chosenFontPath);
        doc.font('CairoFont');
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Receipt_${orderDetail.order.dailyOrderNumber}.pdf"`);

    doc.pipe(res);

    // Header
    const restaurantDisplayName = isAr
        ? (orderDetail.restaurant?.nameAr || orderDetail.restaurant?.name || 'مطعم')
        : (orderDetail.restaurant?.name || orderDetail.restaurant?.nameAr || 'Restaurant');

    const branchDisplayName = isAr
        ? (pdfBranchNameAr || pdfBranchName || '')
        : (pdfBranchName || pdfBranchNameAr || '');

    doc.fontSize(16).text(fixArabicText(restaurantDisplayName), { align: 'center' });
    if (branchDisplayName) {
        doc.fontSize(12).text(fixArabicText(branchDisplayName), { align: 'center' });
    }

    doc.moveDown(0.5);
    doc.moveTo(10, doc.y).lineTo(240, doc.y).dash(2, { space: 2 }).stroke();
    doc.undash();
    doc.moveDown(0.5);

    // Helpers for RTL / LTR info & total rows
    const drawInfoRow = (label: string, value: string) => {
        if (!value) return;
        const startY = doc.y;
        doc.fontSize(9.5);
        if (isAr) {
            // In Arabic (RTL): Label on the right (125..240), Value on the left (10..120)
            doc.text(fixArabicText(label), 125, startY, { width: 115, align: 'right' });
            const afterLabelY = doc.y;
            doc.text(fixArabicText(value), 10, startY, { width: 110, align: 'left' });
            doc.y = Math.max(afterLabelY, doc.y);
        } else {
            // In English (LTR): Label on the left with value
            doc.text(`${label}: ${value}`, 10, startY, { width: 230, align: 'left' });
        }
        doc.moveDown(0.25);
    };

    const drawTotalRow = (label: string, valueStr: string, isGrand: boolean = false) => {
        const startY = doc.y;
        if (isGrand) {
            doc.fontSize(13);
        } else {
            doc.fontSize(10);
        }

        if (isAr) {
            // RTL: Label on the right (75..240), Amount on the left (10..70)
            doc.text(fixArabicText(label), 75, startY, { width: 165, align: 'right' });
            doc.text(valueStr, 10, startY, { width: 60, align: 'left' });
        } else {
            // LTR: Label on the left, Amount on the right
            doc.text(label, 10, startY, { width: 160, align: 'left' });
            doc.text(valueStr, 170, startY, { width: 70, align: 'right' });
        }
        doc.moveDown(0.35);
    };

    // Order Info
    const orderDate = new Date(orderDetail.order.createdAt || new Date());
    const cairoTimeStr = orderDate.toLocaleTimeString("en-US", { timeZone: "Africa/Cairo" });
    const cairoDateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit" }).format(orderDate);

    const clientName = orderDetail.customer?.name || (isAr ? 'عميل' : 'Guest');
    const clientPhone = shippingAddressData?.phone || orderDetail.customer?.phone || (isAr ? 'غير متوفر' : 'N/A');

    const orderTypeTranslations: Record<string, { ar: string; en: string }> = {
        delivery: { ar: "ديليفري", en: "Delivery" },
        takeaway: { ar: "تيك اواي", en: "Takeaway" },
        dine_in: { ar: "صاله", en: "Dine-in" },
    };
    const rawOrderType = (orderDetail.order.orderType || "").toLowerCase();
    const orderTypeLabel = orderTypeTranslations[rawOrderType]
        ? (isAr ? orderTypeTranslations[rawOrderType].ar : orderTypeTranslations[rawOrderType].en)
        : (orderDetail.order.orderType || "");

    const paymentDisplayName = isAr
        ? (pmDetails.nameAr || pmDetails.name || "غير محدد")
        : (pmDetails.name || pmDetails.nameAr || "Unknown");

    drawInfoRow(isAr ? 'رقم الطلب:' : 'Order #', `#${orderDetail.order.dailyOrderNumber}`);
    drawInfoRow(isAr ? 'التاريخ:' : 'Date', cairoDateStr);
    drawInfoRow(isAr ? 'الوقت:' : 'Time', cairoTimeStr);
    if (branchDisplayName) {
        drawInfoRow(isAr ? 'الفرع:' : 'Branch', branchDisplayName);
    }
    drawInfoRow(isAr ? 'العميل:' : 'Client', clientName);
    drawInfoRow(isAr ? 'الهاتف:' : 'Phone', clientPhone);
    drawInfoRow(isAr ? 'نوع الطلب:' : 'Order Type', orderTypeLabel);
    drawInfoRow(isAr ? 'طريقة الدفع:' : 'Payment', paymentDisplayName);

    doc.moveDown(0.3);
    doc.moveTo(10, doc.y).lineTo(240, doc.y).dash(2, { space: 2 }).stroke();
    doc.undash();
    doc.moveDown(0.5);

    // Delivery Address if applicable
    if (orderDetail.order.orderType === 'delivery') {
        const hasSnapshotAddress = shippingAddressData && typeof shippingAddressData === 'object';
        const hasLiveAddress = !!orderDetail.address;

        if (hasSnapshotAddress || hasLiveAddress) {
            const addrStreet = shippingAddressData?.street || orderDetail.address?.street || '';
            const addrBuilding = shippingAddressData?.building || orderDetail.address?.number || '';
            const addrFloor = shippingAddressData?.floor || orderDetail.address?.floor || '';
            const addrApartment = shippingAddressData?.apartment || orderDetail.address?.apartment || '';
            const addrLandmark = shippingAddressData?.landmark || orderDetail.address?.landmark || '';
            const addrFull = shippingAddressData?.fulladdress || '';
            const zoneDisplayName = isAr ? (pdfZoneNameAr || pdfZoneName || '') : (pdfZoneName || pdfZoneNameAr || '');

            doc.fontSize(10);
            doc.text(isAr ? fixArabicText('عنوان التوصيل:') : 'Delivery Address:', 10, doc.y, {
                width: 230,
                align: isAr ? 'right' : 'left',
                underline: true,
            });
            doc.moveDown(0.3);

            if (zoneDisplayName) drawInfoRow(isAr ? 'المنطقة:' : 'Zone', zoneDisplayName);
            if (addrStreet) drawInfoRow(isAr ? 'الشارع:' : 'Street', addrStreet);

            let details = '';
            if (addrBuilding) details += isAr ? `عمارة: ${addrBuilding}` : `Bldg: ${addrBuilding}`;
            if (addrFloor) details += `${details ? ' | ' : ''}${isAr ? `الدور: ${addrFloor}` : `Floor: ${addrFloor}`}`;
            if (addrApartment) details += `${details ? ' | ' : ''}${isAr ? `شقة: ${addrApartment}` : `Apt: ${addrApartment}`}`;
            if (details) drawInfoRow(isAr ? 'تفاصيل المبنى:' : 'Bldg Details', details);

            if (addrLandmark) drawInfoRow(isAr ? 'علامة مميزة:' : 'Landmark', addrLandmark);
            if (addrFull && !addrStreet) drawInfoRow(isAr ? 'العنوان:' : 'Address', addrFull);

            doc.moveDown(0.3);
            doc.moveTo(10, doc.y).lineTo(240, doc.y).dash(2, { space: 2 }).stroke();
            doc.undash();
            doc.moveDown(0.5);
        }
    }

    // Items Header
    const itemStartY = doc.y;
    doc.fontSize(10);
    if (isAr) {
        // RTL columns: Total (left) | Price | Qty | Item (right)
        doc.text(fixArabicText('الإجمالي'), 10, itemStartY, { width: 45, align: 'left' });
        doc.text(fixArabicText('السعر'), 60, itemStartY, { width: 40, align: 'right' });
        doc.text(fixArabicText('الكمية'), 105, itemStartY, { width: 25, align: 'center' });
        doc.text(fixArabicText('الصنف'), 135, itemStartY, { width: 105, align: 'right' });
    } else {
        // LTR columns: Item (left) | Qty | Price | Total (right)
        doc.text('Item', 10, itemStartY, { width: 95, align: 'left' });
        doc.text('Qty', 105, itemStartY, { width: 30, align: 'right' });
        doc.text('Price', 135, itemStartY, { width: 45, align: 'right' });
        doc.text('Total', 180, itemStartY, { width: 60, align: 'right' });
    }
    doc.moveDown(0.3);

    doc.moveTo(10, doc.y).lineTo(240, doc.y).stroke();
    doc.moveDown(0.5);

    // Items Loop
    for (const item of formattedItems) {
        const currentY = doc.y;
        const rawName = isAr
            ? (item.foodNameAr || item.foodName || 'صنف')
            : (item.foodName || item.foodNameAr || 'Item');
        const name = fixArabicText(rawName);

        doc.fontSize(9.5);
        let afterItemY = currentY;

        if (isAr) {
            // RTL: Total (left) | Price | Qty | Item (right)
            doc.text(item.finalTotalPrice.toFixed(2), 10, currentY, { width: 45, align: 'left' });
            doc.text(parseFloat(item.basePrice as string).toFixed(2), 60, currentY, { width: 40, align: 'right' });
            doc.text(item.quantity.toString(), 105, currentY, { width: 25, align: 'center' });
            doc.text(name, 135, currentY, { width: 105, align: 'right' });
            afterItemY = doc.y;
        } else {
            // LTR: Item (left) | Qty | Price | Total (right)
            doc.text(name, 10, currentY, { width: 95, align: 'left' });
            afterItemY = doc.y;
            doc.text(item.quantity.toString(), 105, currentY, { width: 30, align: 'right' });
            doc.text(parseFloat(item.basePrice as string).toFixed(2), 135, currentY, { width: 45, align: 'right' });
            doc.text(item.finalTotalPrice.toFixed(2), 180, currentY, { width: 60, align: 'right' });
        }

        doc.y = afterItemY;

        // Variations
        if (item.variationDetails.length > 0) {
            doc.fontSize(8);
            for (const v of item.variationDetails) {
                const vY = doc.y;
                const vName = fixArabicText(v.name);
                if (isAr) {
                    if (v.price > 0) {
                        doc.text(v.price.toFixed(2), 60, vY, { width: 40, align: 'right' });
                    }
                    doc.text(`+ ${vName}`, 105, vY, { width: 135, align: 'right' });
                } else {
                    doc.text(`  + ${vName}`, 10, vY, { width: 120, align: 'left' });
                    if (v.price > 0) {
                        doc.text(v.price.toFixed(2), 135, vY, { width: 45, align: 'right' });
                    }
                }
            }
            doc.fontSize(9.5);
        }

        doc.moveDown(0.4);
    }

    doc.moveTo(10, doc.y).lineTo(240, doc.y).stroke();
    doc.moveDown(0.5);

    // Totals
    const subtotal = parseFloat(orderDetail.order.subtotal as string).toFixed(2);
    const deliveryFee = parseFloat(orderDetail.order.deliveryFee as string).toFixed(2);
    const serviceFee = parseFloat(orderDetail.order.serviceFee as string).toFixed(2);
    const discountAmount = parseFloat((orderDetail.order.discountAmount as string) || "0");
    const total = parseFloat(orderDetail.order.totalAmount as string).toFixed(2);

    drawTotalRow(isAr ? 'إجمالي المنتجات' : 'Total Product Price', subtotal);
    if (discountAmount > 0) {
        drawTotalRow(isAr ? 'الخصم' : 'Discount', `-${discountAmount.toFixed(2)}`);
    }
    drawTotalRow(isAr ? 'رسوم التوصيل' : 'Delivery Fee', deliveryFee);
    drawTotalRow(isAr ? 'رسوم الخدمة' : 'Service Fee', serviceFee);

    doc.moveDown(0.3);
    doc.moveTo(10, doc.y).lineTo(240, doc.y).stroke();
    doc.moveDown(0.4);

    drawTotalRow(isAr ? 'المجموع الكلي' : 'Grand Total', total, true);

    doc.moveDown(1);
    const thankYouText = isAr ? fixArabicText('شكراً لطلبكم') : 'Thank you for your order';
    const poweredByText = isAr ? fixArabicText('مشغل بواسطة كيتو') : 'Powered by keeto';
    doc.fontSize(10).text(thankYouText, { align: 'center' });
    doc.fontSize(8).text(poweredByText, { align: 'center' });

    doc.end();
};

// ==========================================
// إنشاء تقرير شامل للطلبات والمبيعات بصيغة PDF
// ==========================================
export const generateOrdersReportPDF = async (req: Request, res: Response) => {
    if (!req.user) {
        throw new UnauthorizedError("Not authenticated");
    }

    const adminRestaurantId = req.user.restaurantId || req.user.id;
    const adminBranchId = req.user.branchId;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    // 1. جلب بيانات المطعم
    const [restaurant] = await db
        .select({
            id: restaurants.id,
            name: restaurants.name,
            nameAr: restaurants.nameAr,
            logo: restaurants.logo,
            ownerPhone: restaurants.ownerPhone,
            address: restaurants.address,
            addressAr: restaurants.addressAr,
        })
        .from(restaurants)
        .where(eq(restaurants.id, adminRestaurantId))
        .limit(1);

    if (!restaurant) throw new NotFound("Restaurant not found");

    // 2. جلب جميع فروع المطعم
    const allBranches = await db
        .select({ id: branches.id, name: branches.name, nameAr: branches.nameAr })
        .from(branches)
        .where(eq(branches.restaurantId, adminRestaurantId));

    // 3. بناء شروط الاستعلام مطابقة تماماً لـ getRestaurantOrders
    const conditions: any[] = [
        eq(orders.restaurantId, adminRestaurantId),
        excludeUnpaidVisaOrders(),
    ];

    const queryBranchId = (req.query?.branchId as string)?.trim();
    const filterBranchId = adminBranchId || (queryBranchId && queryBranchId !== "null" && queryBranchId !== "undefined" ? queryBranchId : undefined);

    if (filterBranchId) {
        conditions.push(eq(orders.branchId, filterBranchId));
    }

    const source = ((req.query?.source || req.query?.orderSource) as string)?.trim();
    if (source && source !== "null" && source !== "undefined") {
        conditions.push(eq(orders.orderSource, source as any));
    }

    const zoneId = (req.query?.zoneId as string)?.trim();
    if (zoneId && zoneId !== "null" && zoneId !== "undefined") {
        conditions.push(
            or(
                eq(orders.zoneId, zoneId),
                eq(restaurantZoneDeliveryFees.zoneId, zoneId),
                eq(zones.id, zoneId)
            )
        );
    }

    const cityId = (req.query?.cityId as string)?.trim();
    if (cityId && cityId !== "null" && cityId !== "undefined") {
        conditions.push(eq(zones.cityId, cityId));
    }

    const dateConditions = await buildOrderDateConditions(
        req,
        adminRestaurantId,
        req.user.type === "owner" || req.user.type === "branch_manager"
            ? true
            : await (async () => {
                const { checkUserPermission } = await import("../../middlewares/hasPermission");
                return checkUserPermission(req.user!.id, "order", "advanced_filter");
            })()
    );
    conditions.push(...dateConditions);

    const discountAndPaymentConditions = buildOrderDiscountAndPaymentConditions(req);
    conditions.push(...discountAndPaymentConditions);

    const userAndTypeConditions = buildOrderUserAndTypeConditions(req);
    conditions.push(...userAndTypeConditions);

    const statusConditions = buildOrderStatusConditions(req);
    conditions.push(...statusConditions);

    const cancellationConditions = buildOrderCancellationConditions(req, {
        enforceCancelledStatusIfFiltered: true,
    });
    conditions.push(...cancellationConditions);

    // 4. استخراج أوصاف الفلاتر المطبقة بالعربية والإنجليزية
    let branchLabel = `All Branches (${allBranches.length})`;
    let branchLabelAr = `جميع الفروع (${allBranches.length})`;
    if (filterBranchId) {
        const foundBranch = allBranches.find(b => b.id === filterBranchId);
        branchLabel = foundBranch?.name || filterBranchId;
        branchLabelAr = foundBranch?.nameAr || foundBranch?.name || filterBranchId;
    }

    let dateRangeLabel = "Current Active Shift";
    let dateRangeLabelAr = "الشيفت النشط لليوم الحالي";
    if (req.query?.startDate || req.query?.endDate) {
        const s = req.query?.startDate ? String(req.query.startDate) : "Start";
        const e = req.query?.endDate ? String(req.query.endDate) : "Now";
        dateRangeLabel = `${s} to ${e}`;
        dateRangeLabelAr = `من: ${s} إلى: ${e}`;
    } else if (req.query?.date) {
        dateRangeLabel = `Date: ${req.query.date}`;
        dateRangeLabelAr = `يوم: ${req.query.date}`;
    }

    const rawStatus = (req.query?.status || req.query?.orderStatus) as string | string[] | undefined;
    let statusLabel = "All Statuses";
    let statusLabelAr = "جميع الحالات";
    if (rawStatus) {
        const statusArr = Array.isArray(rawStatus) ? rawStatus : String(rawStatus).split(",").map(s => s.trim()).filter(Boolean);
        if (statusArr.length > 0 && !statusArr.includes("all")) {
            statusLabel = statusArr.map(s => ORDER_STATUS_LABELS[s]?.en || s).join(", ");
            statusLabelAr = statusArr.map(s => ORDER_STATUS_LABELS[s]?.ar || s).join("، ");
        }
    }

    const rawPm = (req.query?.paymentMethod || req.query?.payment_method || req.query?.paymentMethods) as string | string[] | undefined;
    let paymentMethodLabel = "All Payment Methods";
    let paymentMethodLabelAr = "جميع طرق الدفع";
    if (rawPm) {
        const pmArr = Array.isArray(rawPm) ? rawPm : String(rawPm).split(",").map(p => p.trim()).filter(Boolean);
        if (pmArr.length > 0 && !pmArr.includes("all")) {
            paymentMethodLabel = pmArr.join(", ");
            paymentMethodLabelAr = pmArr.join("، ");
        }
    }

    const rawOrderType = req.query?.orderType as string | string[] | undefined;
    let orderTypeLabel = "All Order Types";
    let orderTypeLabelAr = "جميع أنواع الطلبات";
    if (rawOrderType) {
        const otArr = Array.isArray(rawOrderType) ? rawOrderType : String(rawOrderType).split(",").map(t => t.trim()).filter(Boolean);
        if (otArr.length > 0 && !otArr.includes("all")) {
            orderTypeLabel = otArr.map(t => ORDER_TYPE_LABELS[t]?.en || t).join(", ");
            orderTypeLabelAr = otArr.map(t => ORDER_TYPE_LABELS[t]?.ar || t).join("، ");
        }
    }

    let orderSourceLabel = "All Sources";
    let orderSourceLabelAr = "جميع المصادر";
    if (source && source !== "all") {
        orderSourceLabel = ORDER_SOURCE_LABELS[source]?.en || source;
        orderSourceLabelAr = ORDER_SOURCE_LABELS[source]?.ar || source;
    }

    // 5. جلب بيانات الأوردرات المطابقة
    const rawOrders = await db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            dailyOrderNumber: orders.dailyOrderNumber,
            customerName: users.name,
            customerPhone: users.phone,
            branchId: orders.branchId,
            branchName: branches.name,
            branchNameAr: branches.nameAr,
            orderType: orders.orderType,
            orderSource: orders.orderSource,
            paymentMethod: orders.paymentMethod,
            paymentMethodName: paymentMethods.name,
            paymentMethodNameAr: paymentMethods.nameAr,
            subtotal: orders.subtotal,
            deliveryFee: orders.deliveryFee,
            serviceFee: orders.serviceFee,
            discountAmount: orders.discountAmount,
            totalAmount: orders.totalAmount,
            status: orders.status,
            createdAt: orders.createdAt,
        })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .leftJoin(branches, eq(orders.branchId, branches.id))
        .leftJoin(restaurantZoneDeliveryFees, eq(orders.zoneId, restaurantZoneDeliveryFees.id))
        .leftJoin(zones, or(eq(restaurantZoneDeliveryFees.zoneId, zones.id), eq(orders.zoneId, zones.id)))
        .leftJoin(paymentMethods, eq(orders.paymentMethod, paymentMethods.id))
        .where(and(...conditions))
        .orderBy(desc(orders.createdAt));

    // 6. تحديد اللغة المطلوبة (الافتراضي عربي إلا لو تم إرسال lang=en)
    const langParam = ((req.query?.lang as string) || "").trim().toLowerCase();
    const lang: "ar" | "en" = langParam === "en" ? "en" : "ar";

    // 7. بناء وتوليد التقرير بصيغة PDF
    await buildOrdersReportPDF({
        res,
        restaurant,
        filters: {
            branchLabel,
            branchLabelAr,
            dateRangeLabel,
            dateRangeLabelAr,
            statusLabel,
            statusLabelAr,
            paymentMethodLabel,
            paymentMethodLabelAr,
            orderTypeLabel,
            orderTypeLabelAr,
            orderSourceLabel,
            orderSourceLabelAr,
            searchLabel: req.query?.search ? String(req.query.search) : undefined,
        },
        orders: await withPosPayment(rawOrders),
        generatedBy: (req.user as any)?.name || (req.user as any)?.email || (req.user as any)?.type || "Admin",
        lang,
    });
};

export const getallnumbersoforders = async (req: Request, res: Response) => {
    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId; // لو Null يبقى ده المالك

    if (!adminRestaurantId) throw new BadRequest("Restaurant ID missing or unauthorized");

    // بناء الـ Query الأساسي
    const conditions: any[] = [
        eq(orders.restaurantId, adminRestaurantId),
        // ✅ إخفاء طلبات الفيزا المعلقة أو الفاشلة — تظهر فقط لما paymentStatus = 'paid'
        excludeUnpaidVisaOrders(),
    ];

    const queryBranchId = (req.query?.branchId as string)?.trim();
    const filterBranchId = adminBranchId || (queryBranchId && queryBranchId !== "null" && queryBranchId !== "undefined" ? queryBranchId : undefined);

    if (filterBranchId) {
        conditions.push(eq(orders.branchId, filterBranchId));
    }

    const source = ((req.query?.source || req.query?.orderSource) as string)?.trim();
    if (source && source !== "null" && source !== "undefined") {
        conditions.push(eq(orders.orderSource, source as any));
    }

    const zoneId = (req.query?.zoneId as string)?.trim();
    if (zoneId && zoneId !== "null" && zoneId !== "undefined") {
        conditions.push(
            or(
                eq(orders.zoneId, zoneId),
                eq(restaurantZoneDeliveryFees.zoneId, zoneId),
                eq(zones.id, zoneId)
            )
        );
    }

    const cityId = (req.query?.cityId as string)?.trim();
    if (cityId && cityId !== "null" && cityId !== "undefined") {
        conditions.push(eq(zones.cityId, cityId));
    }

    //-----------------------
    const dateConditions = await buildOrderDateConditions(
        req,
        adminRestaurantId,
        req.user!.type === "owner" || req.user!.type === "branch_manager"
            ? true
            : await (async () => {
                const { checkUserPermission } = await import("../../middlewares/hasPermission");
                return checkUserPermission(req.user!.id, "order", "advanced_filter");
            })()
    );
    conditions.push(...dateConditions);
    // ✅ فلترة وسيلة الدفع وأنواع الخصم المتعددة للأرقام الإجمالية
    const discountAndPaymentConditions = buildOrderDiscountAndPaymentConditions(req);
    conditions.push(...discountAndPaymentConditions);

    // ✅ فلترة نوع الطلب وبيانات العميل للأرقام الإجمالية
    const userAndTypeConditions = buildOrderUserAndTypeConditions(req);
    conditions.push(...userAndTypeConditions);

    // ✅ فلترة الطلبات الملغاة بحسب من قام بالإلغاء للأرقام الإجمالية
    const cancellationConditions = buildOrderCancellationConditions(req, {
        enforceCancelledStatusIfFiltered: false,
    });
    conditions.push(...cancellationConditions);

    const statusCountsResult = await db
        .select({
            status: orders.status,
            count: sql<number>`count(${orders.id})`,
        })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .leftJoin(branches, eq(orders.branchId, branches.id))
        .leftJoin(addresses, eq(orders.addressId, addresses.id))
        .leftJoin(restaurantZoneDeliveryFees, eq(orders.zoneId, restaurantZoneDeliveryFees.id))
        .leftJoin(zones, eq(restaurantZoneDeliveryFees.zoneId, zones.id))
        .leftJoin(paymentMethods, eq(orders.paymentMethod, paymentMethods.id))
        .where(and(...conditions))
        .groupBy(orders.status);

    const totalOrders = statusCountsResult.reduce((acc, curr) => acc + Number(curr.count), 0);

    // Format the status counts as an object for easier consumption
    const statusCounts = statusCountsResult.reduce((acc, curr) => {
        if (curr.status) {
            acc[curr.status] = Number(curr.count);
        }
        return acc;
    }, {} as Record<string, number>);

    return SuccessResponse(res, {
        data: {
            totalOrders,
            statusCounts
        }
    });
};

// ==========================================
// 6. تعيين مندوب توصيل لطلب (Assign Delivery)
// ==========================================
export const assignDelivery = async (req: Request, res: Response) => {
    const { orderId } = req.params;
    const { deliveryManId } = req.body;

    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;

    if (!deliveryManId) throw new BadRequest("Delivery Man ID is required");

    // 1. تحقق من الطلب
    const [existingOrder] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!existingOrder) throw new NotFound("Order not found");

    if (existingOrder.restaurantId !== adminRestaurantId) throw new BadRequest("Unauthorized");
    if (adminBranchId && existingOrder.branchId !== adminBranchId) throw new BadRequest("Unauthorized");

    if (await isPosOrder(db, existingOrder.id)) throw new BadRequest("This is a POS order. Assign the driver from the POS");
    const orderType = existingOrder.orderType || (existingOrder as any).type;
    if (orderType !== "delivery") {
        throw new BadRequest("Cannot assign a delivery man to a non-delivery order");
    }
    const [deliveryMan] = await db.select().from(deliveryMen).where(eq(deliveryMen.id, deliveryManId)).limit(1);
    if (!deliveryMan) throw new NotFound("Delivery Man not found");
    if (deliveryMan.restaurantId !== adminRestaurantId) {
        throw new BadRequest("Unauthorized: Delivery man does not belong to your restaurant");
    }

    // 3. تحديث الطلب وإسناد المندوب
    await db.update(orders)
        .set({ deliveryManId, updatedAt: new Date() })
        .where(eq(orders.id, orderId));

    // 4. إرسال إشعار لمندوب التوصيل
    await sendPushNotification({
        recipientType: "delivery_man",
        recipientId: deliveryManId,
        branchId: existingOrder.branchId || null,
        title: "طلب جديد مُسند إليك",
        body: `تم إسناد الطلب رقم #${existingOrder.dailyOrderNumber || existingOrder.orderNumber} إليك.`,
        data: {
            restaurantId: existingOrder.restaurantId,
            branchId: existingOrder.branchId || null,
            orderId: existingOrder.id,
            orderNumber: existingOrder.orderNumber,
            dailyOrderNumber: existingOrder.dailyOrderNumber,
            status: existingOrder.status,
            type: "ORDER_ASSIGNED",
        },
    });

    return SuccessResponse(res, { message: "Delivery man successfully assigned to order" });
};

//=======================================
//  select delivery men
//=======================================
export const selectDeliveryMan = async (req: Request, res: Response) => {
    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    const conditions: any[] = [
        eq(deliveryMen.restaurantId, adminRestaurantId),
        eq(deliveryMen.isActive, true),
    ];

    if (adminBranchId) {
        conditions.push(eq(deliveryMen.branchId, adminBranchId));
    }

    const deliveryMenList = await db.select({
        id: deliveryMen.id,
        name: deliveryMen.name,
        phone: deliveryMen.phone,
    })
        .from(deliveryMen)
        .where(and(...conditions));

    return SuccessResponse(res, { message: "Get delivery men success", data: deliveryMenList });
};

//=======================================
//  select (branch - zone - source)
//=======================================
export const getSelectData = async (req: Request, res: Response) => {
    const adminRestaurantId = req.user?.restaurantId || req.user?.id;
    const adminBranchId = req.user?.branchId;
    const queryBranchId = req.query?.branchId as string | undefined;
    const filterBranchId = adminBranchId || queryBranchId;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    // 1. شروط الفروع
    const branchConditions: any[] = [
        eq(branches.restaurantId, adminRestaurantId),
        eq(branches.status, "active"),
    ];

    if (adminBranchId) {
        branchConditions.push(eq(branches.id, adminBranchId));
    }

    // 2. شروط المناطق (Zones)
    const zoneConditions: any[] = [
        eq(restaurantZoneDeliveryFees.restaurantId, adminRestaurantId),
        eq(restaurantZoneDeliveryFees.status, "active"),
        eq(zones.status, "active"),
    ];

    if (filterBranchId) {
        zoneConditions.push(
            or(
                eq(restaurantZoneDeliveryFees.branchId, filterBranchId),
                isNull(restaurantZoneDeliveryFees.branchId)
            )
        );
    }

    // 3. تنفيذ الـ Queries بالتوازي (Branches, Zones, Business Plans, Payment Methods, Discounts, Coupons, First Order Discounts)
    const [
        branchList,
        rawZones,
        businessPlans,
        dbPaymentMethods,
        rawDiscounts,
        rawCoupons,
        rawFirstOrderDiscounts,
    ] = await Promise.all([
        db
            .select({
                id: branches.id,
                name: branches.name,
                nameAr: branches.nameAr,
                nameFr: branches.nameFr,
                zoneId: branches.zoneId,
            })
            .from(branches)
            .where(and(...branchConditions)),

        db
            .select({
                id: zones.id,
                name: zones.name,
                nameAr: zones.nameAr,
                nameFr: zones.nameFr,
                displayName: zones.displayName,
                displayNameAr: zones.displayNameAr,
                displayNameFr: zones.displayNameFr,
                cityId: restaurantZoneDeliveryFees.cityId,
            })
            .from(restaurantZoneDeliveryFees)
            .innerJoin(zones, eq(restaurantZoneDeliveryFees.zoneId, zones.id))
            .where(and(...zoneConditions)),

        db
            .select({
                platformType: restaurantBusinessPlans.platformType,
                aggregatorStatus: restaurantBusinessPlans.aggregatorStatus,
                mykeetoStatus: restaurantBusinessPlans.mykeetoStatus,
            })
            .from(restaurantBusinessPlans)
            .where(eq(restaurantBusinessPlans.restaurantId, adminRestaurantId)),

        db
            .select({
                id: paymentMethods.id,
                name: paymentMethods.name,
                nameAr: paymentMethods.nameAr,
            })
            .from(paymentMethods)
            .where(eq(paymentMethods.isActive, true)),

        db
            .selectDistinct({
                id: discounts.id,
                name: discounts.name,
                nameAr: discounts.nameAr,
                nameFr: discounts.nameFr,
                discountType: discounts.discountType,
                discountValue: discounts.discountValue,
                isGlobal: discounts.isGlobal,
            })
            .from(discounts)
            .leftJoin(discountRestaurants, eq(discounts.id, discountRestaurants.discountId))
            .where(
                and(
                    eq(discounts.isActive, true),
                    or(
                        eq(discounts.isGlobal, true),
                        eq(discountRestaurants.restaurantId, adminRestaurantId)
                    )
                )
            ),

        db
            .selectDistinct({
                id: coupons.id,
                code: coupons.code,
                name: coupons.name,
                nameAr: coupons.nameAr,
                nameFr: coupons.nameFr,
                discountType: coupons.discountType,
                discountValue: coupons.discountValue,
                isGlobal: coupons.isGlobal,
            })
            .from(coupons)
            .leftJoin(couponRestaurants, eq(coupons.id, couponRestaurants.couponId))
            .where(
                and(
                    eq(coupons.isActive, true),
                    or(
                        eq(couponRestaurants.restaurantId, adminRestaurantId),
                        eq(coupons.isGlobal, true)
                    )
                )
            ),

        db
            .select({
                id: firstOrderDiscounts.id,
                name: firstOrderDiscounts.name,
                nameAr: firstOrderDiscounts.nameAr,
                nameFr: firstOrderDiscounts.nameFr,
                discountType: firstOrderDiscounts.discountType,
                discountValue: firstOrderDiscounts.discountValue,
            })
            .from(firstOrderDiscounts)
            .where(
                and(
                    eq(firstOrderDiscounts.restaurantId, adminRestaurantId),
                    eq(firstOrderDiscounts.status, "active")
                )
            ),
    ]);

    // Deduplicate zones in case multiple fee rules exist for the same zone
    const zoneMap = new Map<string, (typeof rawZones)[0]>();
    for (const z of rawZones) {
        if (!zoneMap.has(z.id)) {
            zoneMap.set(z.id, z);
        }
    }
    const zoneList = Array.from(zoneMap.values());

    // 4. جلب المدن المرتبطة بالمناطق
    const cityIds = [...new Set(zoneList.map((z) => z.cityId).filter(Boolean))];
    let cityList: any[] = [];
    if (cityIds.length > 0) {
        cityList = await db
            .select({
                id: cities.id,
                name: cities.name,
                nameAr: cities.nameAr,
                nameFr: cities.nameFr,
            })
            .from(cities)
            .where(and(inArray(cities.id, cityIds as string[]), eq(cities.status, "active")));
    }

    // 5. تصفية المصادر: إرجاع الكل، وإخفاء my_keeto / mykeeto_web / food_aggregator / food_aggregator_web لو خطتها inactive
    const planMap = new Map(businessPlans.map((p) => [p.platformType, p]));

    const allSources = [
        { id: "online_order_web", name: "Online Order Web", nameAr: "طلب أونلاين ويب", value: "online_order_web" },
        { id: "online_order_app", name: "Online Order App", nameAr: "طلب أونلاين تطبيق", value: "online_order_app" },
        { id: "food_aggregator", name: "Food Aggregator App", nameAr: "تطبيقات التوصيل", value: "food_aggregator" },
        { id: "food_aggregator_web", name: "Food Aggregator Web", nameAr: "تطبيقات التوصيل ويب", value: "food_aggregator_web" },
        { id: "my_keeto", name: "My Keeto", nameAr: "ماي كيتو", value: "my_keeto" },
        { id: "mykeeto_web", name: "My Keeto Web", nameAr: "ماي كيتو ويب", value: "mykeeto_web" },
    ];

    const sources = allSources.filter((source) => {
        // كل مصدر له خطة منفصلة — يرجع فقط إذا كانت خطته موجودة وحالتها active
        if (source.value === "food_aggregator" || source.value === "food_aggregator_web") {
            return planMap.get(source.value)?.aggregatorStatus === "active";
        }
        if (source.value === "my_keeto") {
            return planMap.get("mykeeto")?.mykeetoStatus === "active";
        }
        if (source.value === "mykeeto_web") {
            return planMap.get("mykeeto_web")?.mykeetoStatus === "active";
        }

        // باقي المصادر ترجع دائماً
        return true;
    });

    // 6. قائمة أنواع الخصومات المتاحة للفلترة
    const discountTypes = [
        { id: "product_discount", name: "Product Discount", nameAr: "خصم على منتج / وجبة", value: "product_discount" },
        { id: "discount_id", name: "Restaurant Discount", nameAr: "خصم المطعم", value: "discount_id" },
        { id: "coupon", name: "Coupon", nameAr: "كوبون خصم", value: "coupon" },
        { id: "first_order_discount", name: "First Order Discount", nameAr: "خصم أول طلب", value: "first_order_discount" },
        { id: "manual", name: "Manual Discount", nameAr: "خصم يدوي", value: "manual" },
        { id: "free_delivery", name: "Free Delivery", nameAr: "توصيل مجاني", value: "free_delivery" },
        { id: "points", name: "Points Redemption", nameAr: "استبدال نقاط", value: "points" },
    ];

    // 7. قائمة وسائل الدفع (الخيارات الأساسية + وسائل الدفع من قاعدة البيانات)
    const standardPaymentMethods = [
        { id: "cash", name: "Cash on Delivery", nameAr: "الدفع عند الاستلام", value: "cash" },
        { id: "visa", name: "Credit / Debit Card (Visa)", nameAr: "بطاقة بنكية (فيزا)", value: "visa" },
        // { id: "wallet", name: "Wallet", nameAr: "المحفظة", value: "wallet" },
    ];

    const paymentMethodsList = [
        ...standardPaymentMethods,
        ...dbPaymentMethods
            .filter((pm) => !["cash", "visa", "wallet"].includes(pm.id.toLowerCase()))
            .map((pm) => ({
                id: pm.id,
                name: pm.name,
                nameAr: pm.nameAr,
                value: pm.id,
            })),
    ];

    return SuccessResponse(res, {
        message: "Get select data success",
        data: {
            branches: branchList,
            zones: zoneList,
            cities: cityList,
            sources,
            paymentMethods: paymentMethodsList,
            discountTypes,
            discounts: rawDiscounts,
            coupons: rawCoupons,
            firstOrderDiscounts: rawFirstOrderDiscounts,
        },
    });
};

// select branches for transfer order
export const getSelectBranches = async (req: Request, res: Response) => {
    if (!req.user) {
        throw new UnauthorizedError("Not authenticated");
    }

    const adminRestaurantId = req.user.restaurantId || req.user.id;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    const branchList = await db
        .select({
            id: branches.id,
            name: branches.name,
            nameAr: branches.nameAr,
        })
        .from(branches)
        .where(and(eq(branches.restaurantId, adminRestaurantId), eq(branches.status, "active")))

    return SuccessResponse(res, {
        message: "Get select data success",
        data: {
            branches: branchList,
        },
    });
};

// ==========================================
// Transfer Order Branch
// ==========================================
export const transferOrderBranch = async (req: Request, res: Response) => {
    if (!req.user) {
        throw new UnauthorizedError("Not authenticated");
    }

    const adminRestaurantId = req.user.restaurantId || req.user.id;
    const adminBranchId = req.user.branchId;

    if (!adminRestaurantId) {
        throw new BadRequest("Restaurant ID not found");
    }

    const orderId = req.params.orderId || req.body?.orderId;
    const targetBranchId = req.body?.branchId || req.body?.targetBranchId;
    const note = req.body?.note;

    if (!orderId) {
        throw new BadRequest("orderId is required");
    }

    if (!targetBranchId) {
        throw new BadRequest("Target branchId is required");
    }

    // 1. Fetch the order
    const [existingOrder] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

    if (!existingOrder) {
        throw new NotFound("Order not found");
    }

    // 2. Authorization checks
    if (existingOrder.restaurantId !== adminRestaurantId) {
        throw new BadRequest("Unauthorized: Order does not belong to your restaurant");
    }

    if (adminBranchId && existingOrder.branchId !== adminBranchId) {
        throw new BadRequest("Unauthorized: You can only transfer orders belonging to your branch");
    }

    // 3. Verify order status can only be transferred if pending or accepted
    const transferableStatuses = ["pending", "accepted"];
    if (!transferableStatuses.includes(existingOrder.status as string)) {
        throw new BadRequest(`Cannot transfer order with status "${existingOrder.status}". Only pending and accepted orders can be transferred.`);
    }

    // 4. Check if target branch is different from current branch
    if (existingOrder.branchId === targetBranchId) {
        throw new BadRequest("Order is already assigned to this branch");
    }

    // 5. Verify target branch exists, is active, and belongs to this restaurant
    const [targetBranchData] = await db
        .select({
            branch: branches,
            zoneName: zones.name,
            zoneNameAr: zones.nameAr,
            cityId: zones.cityId,
            cityName: cities.name,
            cityNameAr: cities.nameAr,
        })
        .from(branches)
        .leftJoin(zones, eq(branches.zoneId, zones.id))
        .leftJoin(cities, eq(zones.cityId, cities.id))
        .where(
            and(
                eq(branches.id, targetBranchId),
                eq(branches.restaurantId, adminRestaurantId)
            )
        )
        .limit(1);

    if (!targetBranchData || !targetBranchData.branch) {
        throw new NotFound("Target branch not found or does not belong to your restaurant");
    }

    const targetBranch = targetBranchData.branch;

    if (targetBranch.status !== "active") {
        throw new BadRequest("Cannot transfer order to an inactive branch");
    }

    // كاش وجلسة طلب الـ POS مرتبطان بفرعه
    if (await isPosOrder(db, existingOrder.id)) throw new BadRequest("A POS order can't be transferred to another branch");

    // 6. Fetch previous branch details if exists
    let previousBranchName = "الفرع السابق";
    let oldBranchDetails: { id: string; name: string; nameAr: string | null; nameFr: string | null } | null = null;

    if (existingOrder.branchId) {
        const [oldBranch] = await db
            .select({
                id: branches.id,
                name: branches.name,
                nameAr: branches.nameAr,
                nameFr: branches.nameFr,
            })
            .from(branches)
            .where(eq(branches.id, existingOrder.branchId))
            .limit(1);

        if (oldBranch) {
            previousBranchName = oldBranch.nameAr || oldBranch.name;
            oldBranchDetails = {
                id: oldBranch.id,
                name: oldBranch.name,
                nameAr: oldBranch.nameAr ?? null,
                nameFr: oldBranch.nameFr ?? null,
            };
        }
    }

    // Check if existingOrder already had a branchSnapshot
    let existingBranchSnapshot: any = existingOrder.branchSnapshot;
    if (typeof existingBranchSnapshot === "string") {
        try {
            existingBranchSnapshot = JSON.parse(existingBranchSnapshot);
            if (typeof existingBranchSnapshot === "string") {
                existingBranchSnapshot = JSON.parse(existingBranchSnapshot);
            }
        } catch {
            existingBranchSnapshot = null;
        }
    }

    // Determine oldBranch object containing only { id, name, nameAr, nameFr }
    let oldBranchSnapshot: { id: string; name: string; nameAr: string | null; nameFr: string | null } | null = null;
    if (existingBranchSnapshot && (existingBranchSnapshot.id || existingBranchSnapshot.name)) {
        oldBranchSnapshot = {
            id: existingBranchSnapshot.id || existingOrder.branchId || "",
            name: existingBranchSnapshot.name || previousBranchName,
            nameAr: existingBranchSnapshot.nameAr ?? null,
            nameFr: existingBranchSnapshot.nameFr ?? null,
        };
    } else if (oldBranchDetails) {
        oldBranchSnapshot = oldBranchDetails;
    } else if (existingOrder.branchId) {
        oldBranchSnapshot = {
            id: existingOrder.branchId,
            name: previousBranchName,
            nameAr: null,
            nameFr: null,
        };
    }

    const previousDeliveryManId = existingOrder.deliveryManId;
    const newBranchName = targetBranch.nameAr || targetBranch.name;

    // Build updated branchSnapshot with target branch data, oldBranch, and note
    const updatedBranchSnapshot = {
        id: targetBranch.id,
        name: targetBranch.name,
        nameAr: targetBranch.nameAr ?? null,
        nameFr: targetBranch.nameFr ?? null,
        address: targetBranch.address,
        addressAr: targetBranch.addressAr ?? null,
        addressFr: targetBranch.addressFr ?? null,
        phone: targetBranch.phoneNumber ?? null,
        status: targetBranch.status ?? null,
        zoneId: targetBranch.zoneId ?? null,
        zoneName: targetBranchData.zoneName ?? null,
        zoneNameAr: targetBranchData.zoneNameAr ?? null,
        cityId: targetBranchData.cityId ?? null,
        cityName: targetBranchData.cityName ?? null,
        cityNameAr: targetBranchData.cityNameAr ?? null,
        note: `تم تحويل الطلب من ${previousBranchName} إلى ${newBranchName}`,
        oldBranch: oldBranchSnapshot,
    };

    await db
        .update(orders)
        .set({
            branchId: targetBranchId,
            branchSnapshot: updatedBranchSnapshot,
            updatedAt: new Date(),
        })
        .where(eq(orders.id, orderId));

    // 8. Send notification to the SELECTED (TARGET) branch
    const now = new Date();
    const cairoTimeFormatted = new Intl.DateTimeFormat("ar-EG", {
        timeZone: "Africa/Cairo",
        hour: "numeric",
        minute: "numeric",
        hour12: true,
    }).format(now);

    const orderDisplayNumber = existingOrder.dailyOrderNumber || existingOrder.orderNumber;
    const notifTitle = "طلب محوّل إلى فرعكم 🔄";
    const notifBody = `تم تحويل الطلب #${orderDisplayNumber} بقيمة ${existingOrder.totalAmount} ج.م إلى فرعكم (${newBranchName}) من ${previousBranchName} الساعة ${cairoTimeFormatted}.`;

    try {
        await sendPushNotification({
            recipientType: "restaurant",
            recipientId: adminRestaurantId,
            branchId: targetBranchId,
            title: notifTitle,
            body: notifBody,
            data: {
                type: "order_transferred",
                orderId: existingOrder.id,
                orderNumber: existingOrder.orderNumber,
                dailyOrderNumber: existingOrder.dailyOrderNumber,
                fromBranchId: existingOrder.branchId || null,
                fromBranchName: previousBranchName,
                toBranchId: targetBranchId,
                toBranchName: newBranchName,
                status: existingOrder.status,
                restaurantId: adminRestaurantId,
                branchId: targetBranchId,
            },
        });
    } catch (notifErr) {
        console.error("[TRANSFER_ORDER] Error sending push notification to new branch:", notifErr);
    }

    // 9. Notify customer (user) about the transfer if user exists
    // if (existingOrder.userId) {
    //     try {
    //         await sendPushNotification({
    //             recipientType: "user",
    //             recipientId: existingOrder.userId,
    //             branchId: targetBranchId,
    //             title: "تحديث بشأن طلبك | Order Update",
    //             body: `طلبك رقم #${orderDisplayNumber} جاري متابعته وتجهيزه من فرع (${newBranchName}).`,
    //             data: {
    //                 type: "order_transferred",
    //                 orderId: existingOrder.id,
    //                 orderNumber: existingOrder.orderNumber,
    //                 dailyOrderNumber: existingOrder.dailyOrderNumber,
    //                 status: existingOrder.status,
    //                 branchId: targetBranchId,
    //                 restaurantId: adminRestaurantId,
    //             },
    //         });
    //     } catch (userNotifErr) {
    //         console.error("[TRANSFER_ORDER] Error sending push notification to user:", userNotifErr);
    //     }
    // }

    // 10. Notify previous delivery man if order had an assigned delivery man
    if (previousDeliveryManId) {
        try {
            await sendPushNotification({
                recipientType: "delivery_man",
                recipientId: previousDeliveryManId,
                branchId: existingOrder.branchId || null,
                title: "إلغاء إسناد الطلب",
                body: `تم تحويل الطلب رقم #${orderDisplayNumber} إلى فرع آخر وإلغاء إسناده لك.`,
                data: {
                    type: "order_unassigned",
                    orderId: existingOrder.id,
                    orderNumber: existingOrder.orderNumber,
                },
            });
        } catch (dmNotifErr) {
            console.error("[TRANSFER_ORDER] Error sending push notification to delivery man:", dmNotifErr);
        }
    }

    return SuccessResponse(res, {
        message: "Order transferred to selected branch successfully",
        data: {
            orderId: existingOrder.id,
            orderNumber: existingOrder.orderNumber,
            dailyOrderNumber: existingOrder.dailyOrderNumber,
            previousBranchId: existingOrder.branchId || null,
            previousBranchName,
            oldBranch: oldBranchSnapshot,
            newBranchId: targetBranchId,
            newBranchName,
            branchId: targetBranchId,
            branch: {
                id: targetBranch.id,
                name: targetBranch.name,
                nameAr: targetBranch.nameAr ?? null,
            },
            branchSnapshot: updatedBranchSnapshot,
            status: existingOrder.status,
        },
    });
};
