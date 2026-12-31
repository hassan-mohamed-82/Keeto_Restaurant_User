import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import {
    createHallSchema,
    updateHallSchema,
    hallQuerySchema,
} from "../../validation/pos/hall";
import {
    createHall,
    getAllHalls,
    getBranchesForHall,
    getHallById,
    updateHall,
    deleteHall,
    toggleHallStatus,
} from "../../controllers/admin/hall";
import { saveHallLayoutSchema } from "../../validation/admin/hallLayout";
import { getHallLayout, saveHallLayout } from "../../controllers/admin/hallLayout";

const router = Router();

router.post("/", validate(createHallSchema), catchAsync(createHall));
router.get("/", validate(hallQuerySchema, "query"), catchAsync(getAllHalls));
router.post("/list", validate(hallQuerySchema, "body"), catchAsync(getAllHalls));

// Branches selection endpoint for Hall
router.get("/branches", catchAsync(getBranchesForHall));
router.post("/branches", catchAsync(getBranchesForHall));

// رسم الصالة: أماكن الطاولات والأشياء الثابتة
router.get("/:id/layout", catchAsync(getHallLayout));
router.put("/:id/layout", validate(saveHallLayoutSchema), catchAsync(saveHallLayout));

router.get("/:id", catchAsync(getHallById));
router.put("/:id", validate(updateHallSchema), catchAsync(updateHall));
router.patch("/:id/toggle-status", catchAsync(toggleHallStatus));
router.delete("/:id", catchAsync(deleteHall));

export default router;
