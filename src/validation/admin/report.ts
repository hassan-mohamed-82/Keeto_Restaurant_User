import { z } from "zod";
import { filterDateString } from "../../utils/filterDate";

export const reportVisaQuerySchema = z.object({
    status: z.string().optional(),
    paymentStatus: z.string().optional(),
    payment_status: z.string().optional(),
    type: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    branchId: z.string().optional(),
    orderNumber: z.string().optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
}).passthrough();

export type ReportVisaQueryInput = z.infer<typeof reportVisaQuerySchema>;

export const deliveryManReportQuerySchema = z.object({
    deliveryManId: z.string().optional(),
    branchId: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    status: z.string().optional(),
    paymentMethod: z.string().optional(),
    search: z.string().optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
}).passthrough();

export type DeliveryManReportQueryInput = z.infer<typeof deliveryManReportQuerySchema>;

export const foodReportQuerySchema = z.object({
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    branchId: z.string().optional(),
    status: z.string().optional(),
    search: z.string().optional(),
    categoryId: z.string().optional(),
    arrangedType: z.string().optional(),
    sortOrder: z.string().optional(),
    sort: z.string().optional(),
    sortBy: z.string().optional(),
    onlySold: z.string().optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
}).passthrough();

export type FoodReportQueryInput = z.infer<typeof foodReportQuerySchema>;

const pointsReportFilters = z.object({
    startDate: filterDateString.optional(),
    endDate: filterDateString.optional(),
    branchId: z.string().optional(),
    search: z.string().optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
});

export const pointsReportQuerySchema = pointsReportFilters.extend({
    sortBy: z.enum(["balance", "earned", "redeemed", "redeemedCost", "lastActivity", "name"]).optional(),
    sortOrder: z.enum(["asc", "desc"]).optional(),
});

export type PointsReportQuery = z.infer<typeof pointsReportQuerySchema>;

export const pointsTransactionsQuerySchema = pointsReportFilters.extend({
    type: z.enum(["earn", "redeem", "manual_adjust"]).optional(),
    userId: z.string().optional(),
});

export type PointsTransactionsQuery = z.infer<typeof pointsTransactionsQuerySchema>;

export const compareReportQuerySchema = z.object({
    startDate: filterDateString.optional(),
    endDate: filterDateString.optional(),
    compareStartDate: filterDateString.optional(),
    compareEndDate: filterDateString.optional(),
    branchId: z.string().optional(),
    // comma separated food ids
    foodIds: z.string().optional(),
    groupBy: z.enum(["day", "weekday"]).optional(),
    lang: z.enum(["ar", "en"]).optional(),
});

export type CompareReportQuery = z.infer<typeof compareReportQuerySchema>;
