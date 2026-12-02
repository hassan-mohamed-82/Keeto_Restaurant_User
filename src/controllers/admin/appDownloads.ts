import { Request, Response } from "express";
import { and, eq, gte, lte, sql, SQL } from "drizzle-orm";
import { db } from "../../models/connection";
import { restaurantAppDownloads, restaurants } from "../../models/schema";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, NotFound, UnauthorizedError } from "../../Errors";
import { resolveAndroidPackageName, resolveAppleAppId } from "../../utils/appStoreIdentifiers";
import { restaurantAppDownloadsQuerySchema } from "../../validation/admin/appDownloads";

// ==========================================
// GET /admin/app-downloads
// Downloads over time for the authenticated restaurant (grouped by day / month / year).
// ==========================================
export const getRestaurantAppDownloads = async (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError("Unauthenticated");

    const restaurantId = req.user.restaurantId || req.user.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID not found");

    const { from, to, groupBy } = restaurantAppDownloadsQuerySchema.parse(req.query);

    const [restaurant] = await db
        .select({
            id: restaurants.id,
            name: restaurants.name,
            nameAr: restaurants.nameAr,
            logo: restaurants.logo,
            iosApp: restaurants.iosApp,
            androidApp: restaurants.androidApp,
            appBundleId: restaurants.appBundleId,
            androidPackageName: restaurants.androidPackageName,
            appleAppId: restaurants.appleAppId,
        })
        .from(restaurants)
        .where(eq(restaurants.id, restaurantId))
        .limit(1);
    if (!restaurant) throw new NotFound("Restaurant not found");

    const conditions: SQL[] = [eq(restaurantAppDownloads.restaurantId, restaurantId)];
    if (from) conditions.push(gte(restaurantAppDownloads.date, from));
    if (to) conditions.push(lte(restaurantAppDownloads.date, to));

    const format = groupBy === "day" ? "%Y-%m-%d" : groupBy === "month" ? "%Y-%m" : "%Y";
    const period = sql<string>`DATE_FORMAT(${restaurantAppDownloads.date}, ${format})`;

    const series = await db
        .select({
            period,
            android: sql<number>`COALESCE(SUM(CASE WHEN ${restaurantAppDownloads.platform} = 'android' THEN ${restaurantAppDownloads.downloads} ELSE 0 END), 0)`,
            ios: sql<number>`COALESCE(SUM(CASE WHEN ${restaurantAppDownloads.platform} = 'ios' THEN ${restaurantAppDownloads.downloads} ELSE 0 END), 0)`,
            hasMonthlyRows: sql<number>`MAX(${restaurantAppDownloads.granularity} = 'month')`,
        })
        .from(restaurantAppDownloads)
        .where(and(...conditions))
        .groupBy(period)
        .orderBy(period);

    const points = series.map((s) => ({
        period: s.period,
        android: Number(s.android),
        ios: Number(s.ios),
        total: Number(s.android) + Number(s.ios),
        // true = iOS count for this period is a whole-month total (data older than 365 days)
        monthlyOnly: Number(s.hasMonthlyRows) === 1,
    }));

    const totals = points.reduce(
        (acc, p) => ({ android: acc.android + p.android, ios: acc.ios + p.ios, total: acc.total + p.total }),
        { android: 0, ios: 0, total: 0 }
    );

    SuccessResponse(res, {
        restaurant: {
            ...restaurant,
            androidPackageName: resolveAndroidPackageName(restaurant),
            appleAppId: resolveAppleAppId(restaurant),
        },
        range: { from: from ?? null, to: to ?? null },
        groupBy,
        totals,
        series: points,
    });
};
