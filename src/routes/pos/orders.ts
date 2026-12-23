import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly, cashierPermission } from "../../middlewares/cashierAuth";
import {
    abandonCartSchema, cancelOrderSchema, checkoutSchema, createCartSchema, heldCartsQuerySchema, holdCartSchema, menuQuerySchema, orderStatusSchema,
    ordersQuerySchema, printQuerySchema, refundOrderSchema, updateCartSchema,
} from "../../validation/pos/carts";
import { getMenu } from "../../controllers/pos/menu";
import {
    abandonCart, checkoutCart, createCart, getCart, getHeldCarts, holdCart, printCheck, updateCart,
} from "../../controllers/pos/carts";
import { cancelOrder, changeStatus, getOrder, getOrders, printOrder, refundOrder } from "../../controllers/pos/orders";

/** Menu, carts and orders of the cashier. The guard is on each route, so other /pos paths pass through. */
const router = Router();

router.get("/menu", cashierOnly, validate(menuQuerySchema, "query"), catchAsync(getMenu));

router.post("/carts", cashierOnly, validate(createCartSchema), catchAsync(createCart));
router.get("/carts/held", cashierOnly, validate(heldCartsQuerySchema, "query"), catchAsync(getHeldCarts));
router.get("/carts/:id", cashierOnly, catchAsync(getCart));
router.put("/carts/:id", cashierOnly, validate(updateCartSchema), catchAsync(updateCart));
router.delete("/carts/:id", cashierOnly, validate(abandonCartSchema), catchAsync(abandonCart));
router.post("/carts/:id/hold", cashierOnly, validate(holdCartSchema), catchAsync(holdCart));
router.post("/carts/:id/print-check", cashierOnly, catchAsync(printCheck));
router.post("/carts/:id/checkout", cashierOnly, validate(checkoutSchema), catchAsync(checkoutCart));

router.get("/orders", cashierOnly, validate(ordersQuerySchema, "query"), catchAsync(getOrders));
router.get("/orders/:id", cashierOnly, catchAsync(getOrder));
router.get("/orders/:id/print", cashierOnly, validate(printQuerySchema, "query"), catchAsync(printOrder));
router.patch("/orders/:id/status", cashierOnly, validate(orderStatusSchema), catchAsync(changeStatus));
router.post("/orders/:id/cancel", cashierOnly, validate(cancelOrderSchema), catchAsync(cancelOrder));
router.post("/orders/:id/refund", cashierOnly, cashierPermission("pos.order.refund"), validate(refundOrderSchema), catchAsync(refundOrder));

export default router;
