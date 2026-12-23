import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { serviceModulesQuerySchema, updateServiceModuleSchema } from "../../validation/admin/groupModules";
import { getServiceModules, updateServiceModule } from "../../controllers/admin/serviceModules";

const router = Router();

router.get("/", hasPermission("branches", "read"), validate(serviceModulesQuerySchema, "query"), catchAsync(getServiceModules));
router.put("/:type", hasPermission("branches", "update"), validate(updateServiceModuleSchema), catchAsync(updateServiceModule));

export default router;
