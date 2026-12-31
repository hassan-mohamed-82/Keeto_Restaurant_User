import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly, cashierPermission } from "../../middlewares/cashierAuth";
import {
    cashMovementSchema, closeSessionSchema, openSessionSchema,
} from "../../validation/pos/sessions";
import {
    addCashMovement, closeSession, getCurrentSessions, getSessionReceipt, getSessionSummary, openSession,
} from "../../controllers/pos/sessions";
import { reportReceiptQuerySchema } from "../../validation/pos/reports";
import { getBootstrap } from "../../controllers/pos/bootstrap";

/** What the cashier uses on the POS. The guard is on each route, so other /pos paths pass through. */
const router = Router();

router.get("/bootstrap", cashierOnly, catchAsync(getBootstrap));

router.get("/sessions/current", cashierOnly, catchAsync(getCurrentSessions));
router.post("/sessions/open", cashierOnly, validate(openSessionSchema), catchAsync(openSession));
router.get("/sessions/:id/summary", cashierOnly, catchAsync(getSessionSummary));
router.get("/sessions/:id/receipt", cashierOnly, validate(reportReceiptQuerySchema, "query"), catchAsync(getSessionReceipt));
router.post("/sessions/:id/close", cashierOnly, validate(closeSessionSchema), catchAsync(closeSession));
router.post(
    "/sessions/:id/cash-movements", cashierOnly, cashierPermission("pos.drawer.cash_movement"),
    validate(cashMovementSchema), catchAsync(addCashMovement)
);

export default router;
