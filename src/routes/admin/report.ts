import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { 
    getMyRestaurantReport,
    downloadSavedInvoicePDF,
    getMyInvoices, 
    getDashboardReports, 
    getOrdersByPaymentMethod,
    getVisaReport,
    getDeliveryManReport,
    getFoodReport,
} from "../../controllers/admin/Report";
import { getCompareReport, exportCompareReport } from "../../controllers/admin/compareReport";
import { getCashReport } from "../../controllers/admin/financialLedger";
import { getPosReport } from "../../controllers/admin/posReport";
import { posReportQuerySchema } from "../../validation/pos/reports";
import { getPointsReport, getPointsReportTransactions, exportPointsReport } from "../../controllers/admin/pointsReport";
import { hasPermission } from "../../middlewares/hasPermission";
import { cashReportQuerySchema } from "../../validation/admin/financialLedger";
import { validate } from "../../middlewares/validation";
import {
    reportVisaQuerySchema,
    deliveryManReportQuerySchema,
    foodReportQuerySchema,
    pointsReportQuerySchema,
    pointsTransactionsQuerySchema,
    compareReportQuerySchema,
} from "../../validation/admin/report";

const router = Router();

// تقرير المطعم الخاص بيّا (للأدمن بتاع المطعم)
// GET /report/my-restaurant?startDate=2026-01-01&endDate=2026-05-19&branchId=xxx
router.get("/my-restaurant", catchAsync(getMyRestaurantReport));

router.get("/payment-method", catchAsync(getOrdersByPaymentMethod));

// تقرير الفيزا (جميع طلبات الفيزا نجاح وفشل افتراضياً، مع إمكانية الفلترة بـ success أو failed)
// GET /report/visa?status=success|failed&startDate=...&endDate=...&branchId=...
router.get("/visa", validate(reportVisaQuerySchema, "query"), catchAsync(getVisaReport));

// GET /report/delivery-man?deliveryManId=...&startDate=...&endDate=...&branchId=...&status=...
router.get("/delivery-man", validate(deliveryManReportQuerySchema, "query"), catchAsync(getDeliveryManReport));

// تقرير مبيعات الأكلات وخيارات الفارييشن (Food & Variations Sales Report)
// GET /report/food?startDate=...&endDate=...&branchId=...&arrangedType=desc|asc|ascn
router.get("/food", validate(foodReportQuerySchema, "query"), catchAsync(getFoodReport));

// تقرير الكاش: المطعم ← الفرع ← الـ POS ← الحساب
// GET /report/cash?startDate=2026-12-01&endDate=2026-12-31&branchId=...&cashierId=...
router.get("/cash", hasPermission("report", "read"), validate(cashReportQuerySchema, "query"), catchAsync(getCashReport));

// تقرير مبيعات الـ POS: حسب النوع والحساب والمنصة والفرع والكاشير واليوم
// GET /report/pos?startDate=2026-12-01&endDate=2026-12-31&branchId=...&cashierId=...&cashierManId=...&shiftId=...
router.get("/pos", hasPermission("report", "read"), validate(posReportQuerySchema, "query"), catchAsync(getPosReport));

// تقرير النقاط: أرصدة العملاء، تكلفة النقاط، المنتجات، والحركة اليومية
// GET /report/points?startDate=2026-12-01&endDate=2026-12-31&branchId=...&search=...&sortBy=balance&sortOrder=desc&page=1&limit=20
router.get("/points", hasPermission("report", "read"), validate(pointsReportQuerySchema, "query"), catchAsync(getPointsReport));

// كل حركات النقاط
// GET /report/points/transactions?type=earn|redeem|manual_adjust&userId=...&startDate=...&endDate=...&branchId=...&search=...
router.get("/points/transactions", hasPermission("report", "read"), validate(pointsTransactionsQuerySchema, "query"), catchAsync(getPointsReportTransactions));

// نفس تقرير النقاط كملف Excel
router.get("/points/export", hasPermission("report", "read"), validate(pointsReportQuerySchema, "query"), catchAsync(exportPointsReport));

// تقرير مقارنة فترتين: العملاء، متوسط الإيراد، إيرادات ووحدات العروض، الأصناف
// GET /report/compare?startDate=2026-12-01&endDate=2026-12-31&compareStartDate=...&compareEndDate=...&branchId=...&foodIds=a,b&groupBy=day|weekday
router.get("/compare", hasPermission("report", "read"), validate(compareReportQuerySchema, "query"), catchAsync(getCompareReport));

// نفس تقرير المقارنة كملف Excel (lang=ar|en)
router.get("/compare/export", hasPermission("report", "read"), validate(compareReportQuerySchema, "query"), catchAsync(exportCompareReport));

// تحميل كشف حساب المطعم كـ PDF
//GET /report/my-restaurant/invoice?startDate=2026-01-01&endDate=2026-05-19

router.get("/my-restaurant/:invoiceId/invoice", catchAsync(downloadSavedInvoicePDF));

router.get("/my-invoices", catchAsync(getMyInvoices));

// Dashboard Analytics
// GET /report/dashboard?startDate=2026-01-01&endDate=2026-05-19&branchId=xxx
router.get("/dashboard", catchAsync(getDashboardReports));
// // تقرير تفصيلي لكل المطاعم (للسوبر أدمن)
// // GET /report/all?startDate=2026-01-01&endDate=2026-05-19
// router.get("/all", catchAsync(getDetailedRestaurantReport));

export default router;
