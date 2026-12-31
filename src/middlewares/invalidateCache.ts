import { Request, Response, NextFunction } from "express";
import redis from "../config/redis";
import { announcePosBootstrap, announcePosLayout, announcePosMenu, refreshPosMenu } from "../helpers/posMenuCache.helper";

/** Changing an order never changes the menu, and it happens all day. */
const ORDER_ROUTES = /^\/api\/restaurant\/order(\/|\?|$)/;

/** Edits that change nothing in the menu or the setup of the POS: no notice for them. */
const NOT_ON_POS = new RegExp("^/api/restaurant/(" + [
    "order-delay-alerts", "restaurantadmin", "roles", "image", "wallets", "ratings", "slider", "restQR", "coupons", "policy",
    "popups", "report", "notifications", "pushed-notifications", "socialmedia", "profile", "restaurant-users", "expenses",
    "expense-categories", "points-products", "points-orders", "weight-requests", "delivery-men", "payment-transactions",
    "videos", "app-downloads", "suppliers", "stores", "store-men", "cashier-men", "hall-tables", "halls", "pos",
].join("|") + ")(/|\\?|$)");

/** What GET /pos/bootstrap shows, and the menu doesn't. */
const BOOTSTRAP_ONLY = /^\/api\/restaurant\/(cashiers|FinancialAccount|shifts|modules|captain-orders|printers)(\/|\?|$)/i;
/** Both: a platform has its own prices, and a branch its own menu. */
const BOOTSTRAP_TOO = /^\/api\/restaurant\/(group-modules|branches)(\/|\?|$)/i;

/** Halls and tables. /list, /branches and /halls only read, even as a POST. */
const TABLE_MAP = /^\/api\/restaurant\/(halls|hall-tables)(?!\/(list|branches|halls)(\/|\?|$))(\/|\?|$)/;

export const invalidateCache = (req: Request, res: Response, next: NextFunction) => {
    // Only intercept modifying requests
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        // Wait for the response to finish
        res.on('finish', async () => {
            // Read-only POSTs (e.g. the bulk import dry run) can opt out
            if (res.locals.skipCacheInvalidation) return;

            // Only invalidate if the request was successful
            if (res.statusCode >= 200 && res.statusCode < 300) {
                const restaurantId = req.user?.restaurantId || req.user?.id;
                if (restaurantId && !ORDER_ROUTES.test(req.originalUrl)) {
                    await refreshPosMenu(restaurantId);
                    const setupOnly = BOOTSTRAP_ONLY.test(req.originalUrl);
                    if (setupOnly || BOOTSTRAP_TOO.test(req.originalUrl)) announcePosBootstrap(restaurantId);
                    if (!setupOnly && !NOT_ON_POS.test(req.originalUrl)) announcePosMenu(restaurantId);
                    if (TABLE_MAP.test(req.originalUrl)) announcePosLayout(restaurantId);
                }
                try {
                    // Invalidate home screen
                    await redis.del('home_screen_data');

                    // Invalidate all dynamic cached data (restaurants by cuisine, foods by category, restaurant details)
                    const cuisineKeys = await redis.keys('restaurants_cuisine:*');
                    if (cuisineKeys.length > 0) await redis.del(...cuisineKeys);

                    const categoryKeys = await redis.keys('foods_category:*');
                    if (categoryKeys.length > 0) await redis.del(...categoryKeys);

                    const restaurantKeys = await redis.keys('restaurant_details:*');
                    if (restaurantKeys.length > 0) await redis.del(...restaurantKeys);

                    // Admin branch menu / food dropdowns (otherwise a deleted food stays listed until the cache expires)
                    const branchMenuKeys = await redis.keys('admin:branch_menu:*');
                    if (branchMenuKeys.length > 0) await redis.del(...branchMenuKeys);

                    const branchSelectKeys = await redis.keys('admin:branch_select:*');
                    if (branchSelectKeys.length > 0) await redis.del(...branchSelectKeys);

                    console.log("Admin modified data - Successfully invalidated Redis caches.");
                } catch (err) {
                    console.error("Redis Cache invalidation error:", err);
                }
            }
        });
    }
    
    next();
};
