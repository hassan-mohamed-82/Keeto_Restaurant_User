import { Request, Response } from "express";
import { db } from "../../models/connection";
import { users, restaurant_users, restaurants, userRestaurantPoints, userPointsTransactions, orders, orderItems, food } from "../../models/schema";
import { eq, and, or, sql, desc, inArray, like, gte, lte, ne } from "drizzle-orm";
import { SuccessResponse } from "../../utils/response";
import { BadRequest } from "../../Errors/BadRequest";
import { NotFound } from "../../Errors";
import { handleImageUpdate } from "../../utils/handleImages";
import { excludeUnpaidVisaOrders } from "../../helpers/order.helper";

// =======================================================
// 1. Get Restaurant Users (Supports ?status=active/blocked, filters, search & pagination)
// =======================================================
export const getRestaurantUsers = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id || req.user?.branchId;

    if (!restaurantId) {
        throw new BadRequest("Restaurant ID is required");
    }

    const {
        status,
        search,
        phone,
        name,
        email,
        startDate,
        endDate,
        startTime,
        endTime,
        totalSpending,
        page,
        limit,
        sortBy,
        sortOrder,
    } = req.query;

    const conditions: any[] = [
        eq(restaurant_users.restaurantId, restaurantId)
    ];

    // 1. Status Filter (active / blocked)
    if (status) {
        conditions.push(eq(restaurant_users.status, status as any));
    }

    // 2. Search by Phone, Name, Email, AlternatePhone
    if (search) {
        const searchPattern = `%${search}%`;
        conditions.push(
            or(
                like(users.name, searchPattern),
                like(users.phone, searchPattern),
                like(users.email, searchPattern),
                like(users.alternatePhone, searchPattern)
            )
        );
    }
    if (phone) {
        conditions.push(like(users.phone, `%${phone}%`));
    }
    if (name) {
        conditions.push(like(users.name, `%${name}%`));
    }
    if (email) {
        conditions.push(like(users.email, `%${email}%`));
    }

    // 3. Date & Time Filter (restaurant_users.createdAt)
    // Accepts:
    //   startDate=2024-01-01  (defaults time to 00:00:00 if startTime not provided)
    //   endDate=2024-01-31    (defaults time to 23:59:59 if endTime not provided)
    //   startTime=08:00       (HH:mm – combined with startDate)
    //   endTime=22:30         (HH:mm – combined with endDate)
    if (startDate) {
        const [sh = "00", sm = "00", ss = "00"] = ((startTime as string) || "00:00:00").split(":");
        const start = new Date(`${startDate as string}T${sh.padStart(2,"0")}:${sm.padStart(2,"0")}:${ss.padStart(2,"0")}`);
        if (!isNaN(start.getTime())) {
            conditions.push(gte(restaurant_users.createdAt, start));
        }
    }
    if (endDate) {
        const [eh = "23", em = "59", es = "59"] = ((endTime as string) || "23:59:59").split(":");
        const end = new Date(`${endDate as string}T${eh.padStart(2,"0")}:${em.padStart(2,"0")}:${es.padStart(2,"0")}`);
        if (!isNaN(end.getTime())) {
            // include the full final second
            end.setMilliseconds(999);
            conditions.push(lte(restaurant_users.createdAt, end));
        }
    }

    // 4. Order Conditions for totalSpendings calculation
    const orderConditions = [
        eq(orders.userId, users.id),
        eq(orders.restaurantId, restaurant_users.restaurantId),
        ne(orders.status, "cancelled"),
        excludeUnpaidVisaOrders(),
    ];

    // 5. Total Spending Search (Having Condition)
    const havingConditions: any[] = [];
    if (totalSpending !== undefined && totalSpending !== "") {
        havingConditions.push(sql`COALESCE(SUM(${orders.totalAmount}), 0) >= ${Number(totalSpending)}`);
    }

    // 6. Pagination Setup
    const pageNum = page ? Math.max(1, parseInt(page as string, 10) || 1) : 1;
    const limitNum = limit ? Math.max(1, parseInt(limit as string, 10) || 20) : 20;
    const offset = (pageNum - 1) * limitNum;

    // 7. Base Query with totalSpendings
    let query = db
        .select({
            id: restaurant_users.id,
            userId: users.id,
            name: users.name,
            phone: users.phone,
            alternatePhone: users.alternatePhone,
            email: users.email,
            photo: users.photo,
            points: sql<number>`COALESCE(${userRestaurantPoints.points}, 0)`,
            totalOrders: sql<number>`COALESCE(${userRestaurantPoints.totalOrders}, 0)`,
            totalSpendings: sql<string>`COALESCE(SUM(${orders.totalAmount}), 0)`,
            status: restaurant_users.status,
            userStatus: users.status,
            createdAt: restaurant_users.createdAt,
            updatedAt: restaurant_users.updatedAt,
            restaurant: {
                id: restaurants.id,
                name: restaurants.name,
            }
        })
        .from(restaurant_users)
        .innerJoin(users, eq(restaurant_users.userId, users.id))
        .innerJoin(restaurants, eq(restaurant_users.restaurantId, restaurants.id))
        .leftJoin(
            userRestaurantPoints,
            and(
                eq(userRestaurantPoints.userId, users.id),
                eq(userRestaurantPoints.restaurantId, restaurant_users.restaurantId)
            )
        )
        .leftJoin(
            orders,
            and(...orderConditions)
        )
        .where(and(...conditions))
        .groupBy(
            restaurant_users.id,
            users.id,
            users.name,
            users.phone,
            users.alternatePhone,
            users.email,
            users.photo,
            users.status,
            userRestaurantPoints.points,
            userRestaurantPoints.totalOrders,
            restaurant_users.status,
            restaurant_users.createdAt,
            restaurant_users.updatedAt,
            restaurants.id,
            restaurants.name
        )
        .$dynamic();

    if (havingConditions.length > 0) {
        query = query.having(and(...havingConditions));
    }

    // Sorting
    const sortField = ((sortBy as string) || "createdAt").toLowerCase().trim();
    const isAsc = ((sortOrder as string) || "desc").toLowerCase().trim() === "asc";

    if (sortField === "totalspending" || sortField === "totalspendings") {
        query = query.orderBy(isAsc ? sql`COALESCE(SUM(${orders.totalAmount}), 0) ASC` : sql`COALESCE(SUM(${orders.totalAmount}), 0) DESC`);
    } else if (sortField === "points") {
        query = query.orderBy(isAsc ? sql`COALESCE(${userRestaurantPoints.points}, 0) ASC` : sql`COALESCE(${userRestaurantPoints.points}, 0) DESC`);
    } else if (sortField === "totalorders") {
        query = query.orderBy(isAsc ? sql`COALESCE(${userRestaurantPoints.totalOrders}, 0) ASC` : sql`COALESCE(${userRestaurantPoints.totalOrders}, 0) DESC`);
    } else if (sortField === "name") {
        query = query.orderBy(isAsc ? users.name : desc(users.name));
    } else {
        query = query.orderBy(isAsc ? restaurant_users.createdAt : desc(restaurant_users.createdAt));
    }

    // 8. Count query for total
    let total = 0;
    if (havingConditions.length > 0) {
        const countQuery = db
            .select({ id: restaurant_users.id })
            .from(restaurant_users)
            .innerJoin(users, eq(restaurant_users.userId, users.id))
            .leftJoin(orders, and(...orderConditions))
            .where(and(...conditions))
            .groupBy(restaurant_users.id)
            .having(and(...havingConditions));
        const countRows = await countQuery;
        total = countRows.length;
    } else {
        const countResult = await db
            .select({ total: sql<number>`count(distinct ${restaurant_users.id})` })
            .from(restaurant_users)
            .innerJoin(users, eq(restaurant_users.userId, users.id))
            .where(and(...conditions));
        total = Number(countResult[0]?.total || 0);
    }

    // Apply pagination
    if (limitNum) {
        query = query.limit(limitNum).offset(offset);
    }

    const data = await query;

    return SuccessResponse(res, {
        message: "Restaurant users fetched successfully",
        data,
        pagination: {
            page: pageNum,
            limit: limitNum || total,
            total,
            totalPages: limitNum ? Math.ceil(total / limitNum) : 1,
        }
    }, 200);
};

// =======================================================
// 2. Get Blocked Users specifically for this Restaurant
// Supports: ?search, ?startDate, ?endDate, ?startTime, ?endTime, ?page, ?limit
// =======================================================
export const getBlockedRestaurantUsers = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) {
        throw new BadRequest("Restaurant ID is required");
    }

    const {
        search,
        startDate,
        endDate,
        startTime,
        endTime,
        page,
        limit,
    } = req.query;

    // Base: blocked by restaurant OR globally by Keeto
    const conditions: any[] = [
        eq(restaurant_users.restaurantId, restaurantId),
        or(
            eq(restaurant_users.status, "blocked"),
            eq(users.status, "blocked")
        ),
    ];

    // Search by name, phone, email, alternatePhone
    if (search) {
        const sp = `%${search}%`;
        conditions.push(
            or(
                like(users.name, sp),
                like(users.phone, sp),
                like(users.email, sp),
                like(users.alternatePhone, sp)
            )
        );
    }

    // Date & Time filter on restaurant_users.createdAt
    if (startDate) {
        const [sh = "00", sm = "00", ss = "00"] = ((startTime as string) || "00:00:00").split(":");
        const start = new Date(`${startDate as string}T${sh.padStart(2,"0")}:${sm.padStart(2,"0")}:${ss.padStart(2,"0")}`);
        if (!isNaN(start.getTime())) {
            conditions.push(gte(restaurant_users.createdAt, start));
        }
    }
    if (endDate) {
        const [eh = "23", em = "59", es = "59"] = ((endTime as string) || "23:59:59").split(":");
        const end = new Date(`${endDate as string}T${eh.padStart(2,"0")}:${em.padStart(2,"0")}:${es.padStart(2,"0")}`);
        if (!isNaN(end.getTime())) {
            end.setMilliseconds(999);
            conditions.push(lte(restaurant_users.createdAt, end));
        }
    }

    // Pagination
    const pageNum = page ? Math.max(1, parseInt(page as string, 10) || 1) : 1;
    const limitNum = limit ? Math.max(1, parseInt(limit as string, 10) || 20) : 20;
    const offset = (pageNum - 1) * limitNum;

    // Count
    const countResult = await db
        .select({ total: sql<number>`count(distinct ${restaurant_users.id})` })
        .from(restaurant_users)
        .innerJoin(users, eq(restaurant_users.userId, users.id))
        .where(and(...conditions));
    const total = Number(countResult[0]?.total || 0);

    // Data
    const data = await db.select({
        id: restaurant_users.id,
        userId: users.id,
        name: users.name,
        phone: users.phone,
        alternatePhone: users.alternatePhone,
        email: users.email,
        photo: users.photo,
        points: sql<number>`COALESCE(${userRestaurantPoints.points}, 0)`,
        status: restaurant_users.status,
        userStatus: users.status,
        createdAt: restaurant_users.createdAt,
        updatedAt: restaurant_users.updatedAt,
        restaurant: {
            id: restaurants.id,
            name: restaurants.name,
        }
    })
        .from(restaurant_users)
        .innerJoin(users, eq(restaurant_users.userId, users.id))
        .innerJoin(restaurants, eq(restaurant_users.restaurantId, restaurants.id))
        .leftJoin(
            userRestaurantPoints,
            and(
                eq(userRestaurantPoints.userId, users.id),
                eq(userRestaurantPoints.restaurantId, restaurant_users.restaurantId)
            )
        )
        .where(and(...conditions))
        .orderBy(desc(restaurant_users.createdAt))
        .limit(limitNum)
        .offset(offset);

    return SuccessResponse(res, {
        message: "Blocked restaurant users fetched successfully",
        data,
        pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            totalPages: Math.ceil(total / limitNum),
        },
    }, 200);
};

// =======================================================
// 3. Update Restaurant User (Updates status in restaurant_users)
// =======================================================
export const updateRestaurantUser = async (req: Request, res: Response) => {
    const { id } = req.params; // userId or restaurant_users.id
    const { name, phone, status } = req.body;
    const photo = req.body.photo;
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) {
        throw new BadRequest("Restaurant ID is required");
    }

    // 1. Check if relation exists in restaurant_users
    const [existingLink] = await db
        .select()
        .from(restaurant_users)
        .where(
            and(
                eq(restaurant_users.restaurantId, restaurantId),
                or(
                    eq(restaurant_users.userId, id),
                    eq(restaurant_users.id, id)
                )
            )
        )
        .limit(1);

    const targetUserId = existingLink?.userId || id;
    const [existingUser] = await db.select().from(users).where(eq(users.id, targetUserId)).limit(1);

    if (!existingUser && !existingLink) {
        throw new NotFound("User not found");
    }

    // 2. Update status in restaurant_users for this restaurant
    if (status && (status === "active" || status === "blocked")) {
        // If trying to activate a user who is globally blocked by Keeto, reject it
        if (status === "active" && existingUser?.status === "blocked") {
            throw new BadRequest(
                "Cannot activate this user. Keeto has blocked this user globally and only Keeto admins can unblock them."
            );
        }

        if (existingLink) {
            await db.update(restaurant_users)
                .set({
                    status: status,
                    updatedAt: new Date()
                })
                .where(eq(restaurant_users.id, existingLink.id));
        } else if (existingUser) {
            await db.insert(restaurant_users).values({
                restaurantId,
                userId: existingUser.id,
                status: status
            });
        }
    }

    // 3. Optional user profile details update
    if (name || phone || photo) {
        let photoUrl = existingUser?.photo;
        if (photo && photo !== existingUser?.photo) {
            if (photo.startsWith("data:image")) {
                photoUrl = (await handleImageUpdate(req, existingUser?.photo, photo, "users")) || null;
            } else {
                photoUrl = photo as string || null;
            }
        }
        if (existingUser) {
            await db.update(users)
                .set({
                    name: name || existingUser.name,
                    phone: phone || existingUser.phone,
                    photo: photoUrl,
                })
                .where(eq(users.id, existingUser.id));
        }
    }

    return SuccessResponse(res, {
        message: status === "blocked" ? "User blocked successfully for this restaurant" : "User updated successfully",
        data: { id, status }
    }, 200);
};

// =======================================================
// 4. Delete / Unlink User from Restaurant
// =======================================================
export const deleteRestaurantUser = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) {
        throw new BadRequest("Restaurant ID is required");
    }

    await db.delete(restaurant_users)
        .where(
            and(
                eq(restaurant_users.restaurantId, restaurantId),
                or(
                    eq(restaurant_users.userId, id),
                    eq(restaurant_users.id, id)
                )
            )
        );

    return SuccessResponse(res, { message: "User removed from restaurant successfully", data: { id } }, 200);
};

// =======================================================
// 5. Get Restaurant User by ID
// =======================================================
export const getRestaurantUserById = async (req: Request, res: Response) => {
    const { id } = req.params;
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) {
        throw new BadRequest("Restaurant ID is required");
    }

    const [userRecord] = await db.select({
        id: restaurant_users.id,
        userId: users.id,
        name: users.name,
        phone: users.phone,
        alternatePhone: users.alternatePhone,
        email: users.email,
        photo: users.photo,
        points: sql<number>`COALESCE(${userRestaurantPoints.points}, 0)`,
        totalOrders: sql<number>`COALESCE(${userRestaurantPoints.totalOrders}, 0)`,
        status: restaurant_users.status,
        userStatus: users.status,
        createdAt: restaurant_users.createdAt,
        updatedAt: restaurant_users.updatedAt,
        restaurant: {
            id: restaurants.id,
            name: restaurants.name,
        }
    })
        .from(restaurant_users)
        .innerJoin(users, eq(restaurant_users.userId, users.id))
        .innerJoin(restaurants, eq(restaurant_users.restaurantId, restaurants.id))
        .leftJoin(
            userRestaurantPoints,
            and(
                eq(userRestaurantPoints.userId, users.id),
                eq(userRestaurantPoints.restaurantId, restaurant_users.restaurantId)
            )
        )
        .where(
            and(
                eq(restaurant_users.restaurantId, restaurantId),
                or(
                    eq(restaurant_users.userId, id),
                    eq(restaurant_users.id, id)
                )
            )
        )
        .limit(1);

    if (!userRecord) {
        throw new NotFound("User not found for this restaurant");
    }

    return SuccessResponse(res, { message: "User fetched successfully", data: userRecord }, 200);
};

// =======================================================
// Get Single User Stats (User Analytics Page)
// Returns: user info, points, total spendings, order source
// breakdown (pie chart), top-5 most ordered items, and a
// paginated recent orders list — all scoped to this restaurant.
// =======================================================
export const getRestaurantUserStats = async (req: Request, res: Response) => {
    const userId = req.params.id;
    const restaurantId = req.user?.restaurantId || req.user?.id;

    if (!restaurantId) throw new BadRequest("Restaurant ID is required");

    // ─── 1. Verify user exists ──────────────────────────────────────────────
    const [userRecord] = await db
        .select({
            id: users.id,
            name: users.name,
            email: users.email,
            phone: users.phone,
            alternatePhone: users.alternatePhone,
            photo: users.photo,
            status: users.status,
            isVerified: users.isVerified,
            createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

    if (!userRecord) throw new NotFound("User not found");

    // ─── 2. Run parallel queries ─────────────────────────────────────────────
    const baseCondition = and(
        eq(orders.userId, userId),
        eq(orders.restaurantId, restaurantId),
        // ✅ إخفاء طلبات الفيزا المعلقة أو الفاشلة
        excludeUnpaidVisaOrders()
    );

    const [pointsRows, aggregateRows, recentOrderRows, topItemRows] = await Promise.all([

        // Points for this restaurant
        db.select({ points: userRestaurantPoints.points })
            .from(userRestaurantPoints)
            .where(and(
                eq(userRestaurantPoints.userId, userId),
                eq(userRestaurantPoints.restaurantId, restaurantId)
            ))
            .limit(1),

        // Aggregate: total orders & total spendings (exclude cancelled)
        db.select({
            totalOrders: sql<number>`COUNT(*)`,
            totalSpendings: sql<string>`COALESCE(SUM(${orders.totalAmount}), 0)`,
        })
            .from(orders)
            .where(and(baseCondition, sql`${orders.status} != 'cancelled'`)),

        // Recent 50 orders
        db.select({
            orderNumber: orders.orderNumber,
            dailyOrderNumber: orders.dailyOrderNumber,
            totalAmount: orders.totalAmount,
            orderSource: orders.orderSource,
            orderType: orders.orderType,
            paymentMethod: orders.paymentMethod,
            status: orders.status,
            createdAt: orders.createdAt,
        })
            .from(orders)
            .where(baseCondition)
            .orderBy(desc(orders.createdAt))
            .limit(50),

        // Top 5 most ordered food items
        db.select({
            foodId: orderItems.foodId,
            name: food.name,
            nameAr: food.nameAr,
            image: food.image,
            totalQuantity: sql<number>`SUM(${orderItems.quantity})`,
            orderCount: sql<number>`COUNT(DISTINCT ${orderItems.orderId})`,
        })
            .from(orderItems)
            .innerJoin(orders, eq(orderItems.orderId, orders.id))
            .innerJoin(food, eq(orderItems.foodId, food.id))
            .where(baseCondition)
            .groupBy(orderItems.foodId, food.name, food.nameAr, food.image)
            .orderBy(sql`SUM(${orderItems.quantity}) DESC`)
            .limit(5),
    ]);

    // ─── 3. Build order-source breakdown (for pie chart) ────────────────────
    const sourceMap: Record<string, number> = {};
    for (const o of recentOrderRows) {
        const src = o.orderSource ?? "unknown";
        sourceMap[src] = (sourceMap[src] ?? 0) + 1;
    }
    const orderSourceBreakdown = Object.entries(sourceMap).map(([source, count]) => ({ source, count }));

    // ─── 4. Build response ──────────────────────────────────────────────────
    const aggregate = aggregateRows[0];

    return SuccessResponse(res, {
        message: "User stats fetched successfully",
        data: {
            user: userRecord,
            stats: {
                points: pointsRows[0]?.points ?? 0,
                totalOrders: Number(aggregate?.totalOrders ?? 0),
                totalSpendings: Number(aggregate?.totalSpendings ?? 0).toFixed(2),
            },
            orderSourceBreakdown,
            topItems: topItemRows,
            recentOrders: recentOrderRows,
        },
    }, 200);
};

// =======================================================
// 7. Get User Points Transactions (for a specific user in this restaurant)
// GET /:id/points-transactions?type=earn|redeem|manual_adjust&page=1&limit=20
// =======================================================
export const getRestaurantUserPointsTransactions = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant ID is required");

    const { id: userId } = req.params;
    const { type, page = "1", limit = "20" } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const offset = (pageNum - 1) * limitNum;

    // التحقق أن المستخدم فعلاً عميل لهذا المطعم
    const [userRecord] = await db
        .select({ id: users.id, name: users.name, phone: users.phone, alternatePhone: users.alternatePhone })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    if (!userRecord) throw new NotFound("User not found");

    // رصيد النقاط الحالي
    const [pointsRecord] = await db
        .select({ points: userRestaurantPoints.points })
        .from(userRestaurantPoints)
        .where(
            and(
                eq(userRestaurantPoints.userId, userId),
                eq(userRestaurantPoints.restaurantId, restaurantId)
            )
        )
        .limit(1);

    // بناء الشروط
    const conditions: any[] = [
        eq(userPointsTransactions.userId, userId),
        eq(userPointsTransactions.restaurantId, restaurantId),
    ];

    if (type && ["earn", "redeem", "manual_adjust"].includes(type as string)) {
        conditions.push(eq(userPointsTransactions.type, type as any));
    }

    const transactions = await db
        .select({
            id: userPointsTransactions.id,
            type: userPointsTransactions.type,
            points: userPointsTransactions.points,
            balanceBefore: userPointsTransactions.balanceBefore,
            balanceAfter: userPointsTransactions.balanceAfter,
            orderId: userPointsTransactions.orderId,
            note: userPointsTransactions.note,
            createdAt: userPointsTransactions.createdAt,
        })
        .from(userPointsTransactions)
        .where(and(...conditions))
        .orderBy(desc(userPointsTransactions.createdAt))
        .limit(limitNum)
        .offset(offset);

    return SuccessResponse(res, {
        message: "User points transactions fetched successfully",
        data: {
            user: userRecord,
            currentPoints: pointsRecord?.points ?? 0,
            transactions,
        },
        meta: {
            page: pageNum,
            limit: limitNum,
        },
    });
};
