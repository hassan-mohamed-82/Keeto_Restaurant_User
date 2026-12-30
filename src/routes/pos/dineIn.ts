import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly, cashierPermission } from "../../middlewares/cashierAuth";
import {
    addItemsSchema, mergeSchema, moveTableSchema, openTableSchema, payOrderSchema, printCheckSchema, releaseTableSchema, splitSchema, tablesQuerySchema,
    updateItemSchema, voidItemSchema,
} from "../../validation/pos/dineIn";
import {
    addItems, getTables, mergeOrders, moveTable, openTable, payOrder, printBill, releaseTable, splitOrder, updateItem, voidItem,
} from "../../controllers/pos/dineIn";

/** Tables and dine-in orders. The guard is on each route, so other /pos paths pass through. */
const router = Router();

router.get("/tables", cashierOnly, validate(tablesQuerySchema, "query"), catchAsync(getTables));

router.post("/orders", cashierOnly, validate(openTableSchema), catchAsync(openTable));
router.post("/orders/:id/items", cashierOnly, validate(addItemsSchema), catchAsync(addItems));
router.patch("/orders/:id/items/:itemId", cashierOnly, validate(updateItemSchema), catchAsync(updateItem));
router.post("/orders/:id/items/:itemId/void", cashierOnly, cashierPermission("pos.order.void"), validate(voidItemSchema), catchAsync(voidItem));

router.post("/orders/:id/move-table", cashierOnly, validate(moveTableSchema), catchAsync(moveTable));
router.post("/orders/:id/merge", cashierOnly, validate(mergeSchema), catchAsync(mergeOrders));
router.post("/orders/:id/release-table", cashierOnly, validate(releaseTableSchema), catchAsync(releaseTable));

router.post("/orders/:id/print-check", cashierOnly, validate(printCheckSchema), catchAsync(printBill));
router.post("/orders/:id/split", cashierOnly, validate(splitSchema), catchAsync(splitOrder));
router.post("/orders/:id/payments", cashierOnly, validate(payOrderSchema), catchAsync(payOrder));

export default router;
