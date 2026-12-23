import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import {
    createGroupModuleSchema,
    groupModuleDueQuerySchema,
    groupModulePaymentSchema,
    groupModulesQuerySchema,
    updateGroupModuleSchema,
} from "../../validation/admin/groupModules";
import {
    addGroupModulePayment,
    createGroupModule,
    deleteGroupModule,
    getGroupModuleById,
    getGroupModuleDue,
    getGroupModules,
    updateGroupModule,
} from "../../controllers/admin/groupModules";

const router = Router();

router.get("/", hasPermission("groupModules", "read"), validate(groupModulesQuerySchema, "query"), catchAsync(getGroupModules));
router.post("/", hasPermission("groupModules", "create"), validate(createGroupModuleSchema), catchAsync(createGroupModule));
router.get("/:id/due", hasPermission("groupModules", "read"), validate(groupModuleDueQuerySchema, "query"), catchAsync(getGroupModuleDue));
router.post("/:id/payments", hasPermission("groupModules", "update"), validate(groupModulePaymentSchema), catchAsync(addGroupModulePayment));
router.get("/:id", hasPermission("groupModules", "read"), catchAsync(getGroupModuleById));
router.put("/:id", hasPermission("groupModules", "update"), validate(updateGroupModuleSchema), catchAsync(updateGroupModule));
router.delete("/:id", hasPermission("groupModules", "delete"), catchAsync(deleteGroupModule));

export default router;
