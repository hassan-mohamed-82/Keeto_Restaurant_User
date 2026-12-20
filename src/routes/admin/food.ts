import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { bulkApplyFoodDiscountSchema } from "../../validation/admin/food";
import {
    createFood,
    getAllFoods,
    getFoodById,
    updateFood,
    deleteFood,
    restoreFoodById,
    getFoodSelectData,
    toggleVariationStatus,
    toggleVariationOptionStatus,
    changeFoodStatus,
    getOutOfStockFoods,
    toggleFoodOutOfStock,
    getActiveInStockFoods,
    bulkApplyFoodDiscount,
    changeFoodOrderLevel,
} from "../../controllers/admin/food";
import { toggleFoodWeightRequest } from "../../controllers/admin/weightRequestClosures";
import {
    assignIngredientsToFood,
    getFoodRecipe,
} from "../../controllers/admin/foodIngredients";

const router = Router();

// ✅ Select data - يحتاج صلاحية read فقط
router.get("/select", hasPermission("food", "read"), catchAsync(getFoodSelectData));

// ✅ Create food - يحتاج صلاحية create
router.post("/", hasPermission("food", "create"), catchAsync(createFood));

// ✅ Bulk apply discount to food items (by foodIds, subcategoryIds, categoryIds, or all foods when empty)
router.put("/discount", hasPermission("food", "update"), validate(bulkApplyFoodDiscountSchema), catchAsync(bulkApplyFoodDiscount));

// ✅ Get all foods - يحتاج صلاحية read
router.get("/", hasPermission("food", "read"), catchAsync(getAllFoods));

// ✅ Get out-of-stock foods - restaurant sees all OOS foods + unavailable branches; branch sees only its own OOS
router.get("/out-of-stock", hasPermission("food", "read"), catchAsync(getOutOfStockFoods));

// ✅ Get active and in-stock foods with variations and addons for ordering / weighing
router.get("/available", hasPermission("food", "read"), catchAsync(getActiveInStockFoods));

// ✅ Get food by id - يحتاج صلاحية read
router.get("/:id", hasPermission("food", "read"), catchAsync(getFoodById));

// ✅ Update food - يحتاج صلاحية update
router.put("/:id", hasPermission("food", "update"), catchAsync(updateFood));

// ✅ Delete food - يحتاج صلاحية delete
router.delete("/:id", hasPermission("food", "delete"), catchAsync(deleteFood));

// Restore a soft-deleted food
router.put("/:id/restore", hasPermission("food", "delete"), catchAsync(restoreFoodById));

// ✅ Assign ingredients - يحتاج صلاحية update
router.post("/assign-ingredients/:id", hasPermission("food", "update"), catchAsync(assignIngredientsToFood));

// ✅ Get recipe - يحتاج صلاحية read
router.get("/recipe/:id", hasPermission("food", "read"), catchAsync(getFoodRecipe));

// ✅ Toggle variation status - يحتاج صلاحية update
router.put("/variation/:id/status", hasPermission("food", "update"), catchAsync(toggleVariationStatus));

// ✅ Toggle option status - يحتاج صلاحية update
router.put("/option/:id/status", hasPermission("food", "update"), catchAsync(toggleVariationOptionStatus));

// ✅ Change food status (global) - يحتاج صلاحية update
router.put("/status/:id", hasPermission("food", "update"), catchAsync(changeFoodStatus));
// ✅ Change food status for a specific branch
router.put("/:id/branch/:branchId/status", hasPermission("food", "update"), catchAsync(changeFoodStatus));
// ✅ Toggle food out-of-stock (global, with optional branchId for subcategory cascade)
router.put("/:id/branch/:branchId/out-of-stock", hasPermission("food", "update"), catchAsync(toggleFoodOutOfStock));

// Open / close weight requests for a food (one branch, or all branches when no branch is given)
router.put("/:id/branch/:branchId/weight-request", hasPermission("food", "update"), catchAsync(toggleFoodWeightRequest));
router.put("/:id/weight-request", hasPermission("food", "update"), catchAsync(toggleFoodWeightRequest));

// ✅ Change food order level
router.put("/:id/order-level", hasPermission("food", "update"), catchAsync(changeFoodOrderLevel));

export default router;
