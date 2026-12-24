import { Request, Response, NextFunction } from "express";
import redis from "../config/redis";
import { refreshPosMenu } from "../helpers/posMenuCache.helper";

/** Changing an order never changes the menu, and it happens all day. */
const ORDER_ROUTES = /^\/api\/restaurant\/order(\/|\?|$)/;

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
                if (restaurantId && !ORDER_ROUTES.test(req.originalUrl)) await refreshPosMenu(restaurantId);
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
