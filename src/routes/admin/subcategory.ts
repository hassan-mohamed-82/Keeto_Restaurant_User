import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import {
  createSubcategory,
  getAllSubcategories,
  getSubcategoryById,
  updateSubcategory,
  deleteSubcategory,
  restoreSubcategoryById,
  getallcategory,
  updateBranchSubcategoryStatus,
  updateBranchSubcategoryOutOfStock,
  getSubcategoryBranchAvailability,
  getActiveSubcategoriesByBranch,
} from "../../controllers/admin/subcategory";
import { toggleSubcategoryWeightRequest } from "../../controllers/admin/weightRequestClosures";

const router = Router();

// Dropdown / Active helpers
router.get("/select", catchAsync(getallcategory));
router.get("/branch/:branchId/active", catchAsync(getActiveSubcategoriesByBranch));

// Branch status & availability
router.get("/:id/branches-availability", catchAsync(getSubcategoryBranchAvailability));
router.put("/:id/branch/:branchId/status", catchAsync(updateBranchSubcategoryStatus));

// Subcategory out-of-stock
router.put("/:id/branch/:branchId/out-of-stock", catchAsync(updateBranchSubcategoryOutOfStock));
router.put("/:id/out-of-stock", catchAsync(updateBranchSubcategoryOutOfStock));

// Open / close weight requests for a subcategory (one branch, or all branches when no branch is given)
router.put("/:id/branch/:branchId/weight-request", catchAsync(toggleSubcategoryWeightRequest));
router.put("/:id/weight-request", catchAsync(toggleSubcategoryWeightRequest));

// Standard CRUD
router.post("/", catchAsync(createSubcategory));
router.get("/", catchAsync(getAllSubcategories));
router.get("/:id", catchAsync(getSubcategoryById));
router.put("/:id", catchAsync(updateSubcategory));
router.delete("/:id", catchAsync(deleteSubcategory));
router.put("/:id/restore", catchAsync(restoreSubcategoryById));

export default router;
