import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import {
    transferOrderBranchSchema,
    getRestaurantOrdersQuerySchema,
    editOrderSchema,
    editOrderParamsSchema,
} from "../../validation/admin/order";
import { editOrder, previewOrderEdit } from "../../controllers/admin/orderEdit";
import {
    getRestaurantOrders,
    getRestaurantOrderById,
    updateOrderStatus,
    getPendingOrders,
    getAcceptedOrders,
    getPreparingOrders,
    getOutForDeliveryOrders,
    getDeliveredOrders,
    getCancelledOrders,
    getReasons,
    getRefundOrders,
    generateOrderInvoicePDF,
    generateOrdersReportPDF,
    getallnumbersoforders,
    assignDelivery,
    selectDeliveryMan,
    setOrderPreparingDuration,
    getSelectData,
    transferOrderBranch,
    getSelectBranches
} from "../../controllers/admin/order";

const router = Router();

// ✅ Get reasons - يحتاج صلاحية read
router.get("/reasons", hasPermission("order", "read"), catchAsync(getReasons));
router.get("/numbers", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getallnumbersoforders));
router.get("/select", hasPermission("order", "read", true), catchAsync(selectDeliveryMan))
router.get("/select-data", hasPermission("order", "read", true), catchAsync(getSelectData))
router.get("/select-branches", hasPermission("order", "read", true), catchAsync(getSelectBranches))

// ✅ كل الأوردرات - يحتاج صلاحية read + التحقق من الفرع
router.get("/", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getRestaurantOrders));

// ✅ أوردرات بحالة معينة - يحتاج صلاحية read + التحقق من الفرع
router.get("/pending", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getPendingOrders));
router.get("/accepted", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getAcceptedOrders));
router.get("/preparing", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getPreparingOrders));
router.get("/out-for-delivery", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getOutForDeliveryOrders));
router.get("/delivered", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getDeliveredOrders));
router.get("/cancelled", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getCancelledOrders));
router.get("/refund", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(getRefundOrders));

// ✅ بون تقرير الفواتير والمبيعات (Thermal Receipt) - يحتاج صلاحية read + التحقق من الفرع
router.get("/report-pdf", hasPermission("order", "read", true), validate(getRestaurantOrdersQuerySchema, "query"), catchAsync(generateOrdersReportPDF));

// ✅ تفاصيل أوردر بالـ ID - يحتاج صلاحية read + التحقق من الفرع
router.get("/:id", hasPermission("order", "read", true), catchAsync(getRestaurantOrderById));

// ✅ تحميل الفاتورة (Receipt PDF) للأوردر
router.get("/:orderId/invoice", hasPermission("order", "read", true), catchAsync(generateOrderInvoicePDF));

// ✅ تحويل الأوردر إلى فرع آخر - يحتاج صلاحية update
router.put("/:orderId/transfer-branch", hasPermission("order", "update"), validate(transferOrderBranchSchema), catchAsync(transferOrderBranch));

// ✅ تعديل أصناف الأوردر: معاينة الحساب الجديد بدون حفظ، ثم الحفظ - يحتاج صلاحية update
router.post("/:orderId/edit/preview", hasPermission("order", "update", true), validate(editOrderParamsSchema, "params"), validate(editOrderSchema), catchAsync(previewOrderEdit));
router.put("/:orderId/edit", hasPermission("order", "update", true), validate(editOrderParamsSchema, "params"), validate(editOrderSchema), catchAsync(editOrder));

// ✅ تحديث حالة الأوردر - يحتاج صلاحية status (مش update/edit) + التحقق من الفرع
router.put("/:orderId", hasPermission("order", "status", true), catchAsync(updateOrderStatus));

// ✅ تعيين مندوب توصيل لطلب - يحتاج صلاحية update
router.put("/:orderId/assign-delivery", hasPermission("order", "update", true), catchAsync(assignDelivery));

// ✅ تحديث مدة تحضير الأوردر (بـ دقائق) - يحتاج صلاحية update
router.put("/:orderId/duration", hasPermission("order", "update", true), catchAsync(setOrderPreparingDuration));

export default router;