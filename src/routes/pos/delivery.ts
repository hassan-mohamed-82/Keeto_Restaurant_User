import { Router } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { validate } from "../../middlewares/validation";
import { cashierOnly } from "../../middlewares/cashierAuth";
import {
    assignSchema, collectCashSchema, createCustomerSchema, customersQuerySchema, driversQuerySchema, quoteSchema, updateCustomerSchema,
} from "../../validation/pos/delivery";
import {
    createCustomer, getCustomer, getCustomerAddresses, getCustomers, getDeliveryZones, quoteDelivery, updateCustomer,
} from "../../controllers/pos/customers";
import { assignDriver, collectCash, getDrivers } from "../../controllers/pos/delivery";

/** Customers, drivers and delivery cash. The guard is on each route, so other /pos paths pass through. */
const router = Router();

router.get("/customers", cashierOnly, validate(customersQuerySchema, "query"), catchAsync(getCustomers));
router.post("/customers", cashierOnly, validate(createCustomerSchema), catchAsync(createCustomer));
router.get("/customers/:id", cashierOnly, catchAsync(getCustomer));
router.put("/customers/:id", cashierOnly, validate(updateCustomerSchema), catchAsync(updateCustomer));
router.get("/customers/:id/addresses", cashierOnly, catchAsync(getCustomerAddresses));

router.get("/delivery/zones", cashierOnly, catchAsync(getDeliveryZones));
router.post("/delivery/quote", cashierOnly, validate(quoteSchema), catchAsync(quoteDelivery));

router.get("/delivery-men", cashierOnly, validate(driversQuerySchema, "query"), catchAsync(getDrivers));
router.post("/orders/:id/assign", cashierOnly, validate(assignSchema), catchAsync(assignDriver));
router.post("/orders/:id/collect-cash", cashierOnly, validate(collectCashSchema), catchAsync(collectCash));

export default router;
