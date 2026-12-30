import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { hasPermission } from "../../middlewares/hasPermission";
import { validate } from "../../middlewares/validation";
import { posOrdersQuerySchema } from "../../validation/admin/posOrder";
import { getPosOrder, getPosOrderInvoice, getPosOrderNumbers, getPosOrders } from "../../controllers/admin/posOrder";

/** /pos/orders: طلبات الـ POS للأدمن، عرض فقط. طلبات الأونلاين في /order، ونفس صلاحية order */
const router = Router();

router.get("/", hasPermission("order", "read", true), validate(posOrdersQuerySchema, "query"), catchAsync(getPosOrders));
router.get("/numbers", hasPermission("order", "read", true), validate(posOrdersQuerySchema, "query"), catchAsync(getPosOrderNumbers));
router.get("/:id", hasPermission("order", "read", true), catchAsync(getPosOrder));
router.get("/:id/invoice", hasPermission("order", "read", true), catchAsync(getPosOrderInvoice));

export default router;
