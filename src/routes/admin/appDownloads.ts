import { Router } from "express";
import { getRestaurantAppDownloads } from "../../controllers/admin/appDownloads";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { catchAsync } from "../../utils/catchAsync";
import { restaurantAppDownloadsQuerySchema } from "../../validation/admin/appDownloads";

const router = Router();

// One restaurant over time (restaurantId from token)
router.get(
    "/",
    hasPermission("AppDownloads", "read"),
    validate(restaurantAppDownloadsQuerySchema, "query"),
    catchAsync(getRestaurantAppDownloads)
);

export default router;
