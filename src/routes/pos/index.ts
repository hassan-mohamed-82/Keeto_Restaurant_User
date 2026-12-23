import { Router } from "express";
import { authenticated } from "../../middlewares/authenticated";
import { authorizeRoles } from "../../middlewares/authorized";
import { invalidateCache } from "../../middlewares/invalidateCache";
import authRouter from "./auth";
import CashierRouter from "./cashier";
import ShiftsRouter from "./shifts";
import OrdersRouter from "./orders";
import DeliveryRouter from "./delivery";
import DineInRouter from "./dineIn";
import ReportsRouter from "./reports";
import BundleRouter from "../admin/bundles";
import NotesRouter from "./notes";
import NotesItemsRouter from "./notesItems";
import OfferRouter from "./offers";

const router = Router();

router.use("/auth", authRouter);
router.use("/shifts", ShiftsRouter); // the cashier's own shift
router.use(CashierRouter);
router.use(OrdersRouter);
router.use(DeliveryRouter);
router.use(DineInRouter);
router.use(ReportsRouter);
router.use(authenticated, authorizeRoles("owner", "subadmin", "branch_manager", "staff"));

// أضفنا ميدل وير لمسح الكاش تلقائياً عند أي تعديل من الأدمن
router.use(invalidateCache);

// POS Routes
router.use("/bundles", BundleRouter);
router.use("/notes", NotesRouter);
router.use("/notes-items", NotesItemsRouter);
router.use("/offers", OfferRouter);

export default router;