import { Request, Response } from "express";
import { UnauthorizedError } from "../../Errors";
import { previewEdit, saveEdit, type OrderEditor } from "../../services/orderEdit.service";
import { SOCKET_EVENTS } from "../../services/socket/socketEvents";
import {
    notifyAdmins,
    notifyDeliveryMan,
    notifyOrderTracking,
    notifyRestaurant,
    notifyRestaurantAdmins,
    notifyShippingCompany,
} from "../../services/socket/socketService";
import { sendPushNotification } from "../../utils/notifications";
import { SuccessResponse } from "../../utils/response";

const getEditor = (req: Request): OrderEditor => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Not authenticated");
    return { restaurantId, branchId: req.user?.branchId };
};

/** The edit is already saved: a failed notification must not fail the request. */
const notifyOrderEdited = async ({ order, result }: Awaited<ReturnType<typeof saveEdit>>) => {
    const number = order.dailyOrderNumber || order.orderNumber;
    const total = result.after.totalAmount.toFixed(2);
    const payload = {
        type: "ORDER_EDITED",
        restaurantId: order.restaurantId,
        branchId: order.branchId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        dailyOrderNumber: order.dailyOrderNumber,
        status: order.status,
        totalAmount: total,
    };

    try {
        notifyRestaurant(order.restaurantId, SOCKET_EVENTS.ORDER_EDITED, payload);
        notifyRestaurantAdmins(order.restaurantId, order.branchId, SOCKET_EVENTS.ORDER_EDITED, payload);
        notifyOrderTracking(order.id, SOCKET_EVENTS.ORDER_EDITED, payload);
        notifyAdmins(SOCKET_EVENTS.ORDER_EDITED, payload);
        if (order.shippingCompanyId) notifyShippingCompany(order.shippingCompanyId, SOCKET_EVENTS.ORDER_EDITED, payload);
        if (order.deliveryManId) notifyDeliveryMan(order.deliveryManId, SOCKET_EVENTS.ORDER_EDITED, payload);
    } catch (err) {
        console.error("[ORDER_EDIT] socket notification failed:", err);
    }

    const pushes = [
        order.userId && sendPushNotification({
            recipientType: "user", recipientId: order.userId, branchId: order.branchId,
            title: "تم تعديل طلبك | Order Updated",
            body: `تم تعديل طلبك رقم #${number}. الإجمالي الجديد ${total} ج.م.`,
            data: payload,
        }),
        order.deliveryManId && sendPushNotification({
            recipientType: "delivery_man", recipientId: order.deliveryManId, branchId: order.branchId,
            title: "تم تعديل الطلب",
            body: `تم تعديل الطلب رقم #${number}. الإجمالي الجديد ${total} ج.م.`,
            data: payload,
        }),
    ];
    for (const push of await Promise.allSettled(pushes)) {
        if (push.status === "rejected") console.error("[ORDER_EDIT] push notification failed:", push.reason);
    }
};

// ==========================================
// معاينة تعديل الأوردر (بدون حفظ)
// ==========================================
export const previewOrderEdit = async (req: Request, res: Response) => {
    const data = await previewEdit(req.params.orderId, req.body, getEditor(req));
    return SuccessResponse(res, { message: "Order edit preview", data });
};

// ==========================================
// حفظ تعديل الأوردر
// ==========================================
export const editOrder = async (req: Request, res: Response) => {
    const saved = await saveEdit(req.params.orderId, req.body, getEditor(req));
    await notifyOrderEdited(saved);
    return SuccessResponse(res, { message: "Order updated successfully", data: saved.result });
};
