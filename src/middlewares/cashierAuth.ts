import { Request, Response, NextFunction, RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { db } from "../models/connection";
import { cashierMen } from "../models/schema";
import { ForbiddenError, UnauthorizedError } from "../Errors";
import { parseJsonArray } from "../helpers/localization.helper";
import { catchAsync } from "../utils/catchAsync";
import { authenticated } from "./authenticated";
import type { PosPermission } from "../types/posPermissions";

export type CashierMan = typeof cashierMen.$inferSelect;

/** The logged in cashier. Read from the DB on every call, so disabling a cashier works at once. */
export const getCashier = (res: Response): CashierMan => res.locals.cashier;

const loadCashier = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    if (req.user?.type !== "cashier") throw new ForbiddenError("Only a cashier can use this");

    const [cashier] = await db.select().from(cashierMen).where(eq(cashierMen.id, req.user.id)).limit(1);
    if (!cashier) {
        // حساب كاشير قديم من restrauntadmin: لا يمكن ربطه بوردية أو كاش
        throw new ForbiddenError("Create this cashier from the cashiers page to work on the POS", {
            reason: "CASHIER_NOT_LINKED",
        });
    }
    if (!cashier.status) throw new UnauthorizedError("Your account is deactivated. Please contact support.");

    res.locals.cashier = cashier;
    next();
}) as RequestHandler;

export const cashierOnly: RequestHandler[] = [authenticated, loadCashier];

export const assertCashierPermission = (cashier: CashierMan, permission: PosPermission) => {
    if (!parseJsonArray(cashier.roles).includes(permission)) {
        throw new ForbiddenError("You don't have permission for this", { reason: "PERMISSION_DENIED", permission });
    }
};

export const cashierPermission = (permission: PosPermission): RequestHandler => (_req, res, next) => {
    assertCashierPermission(getCashier(res), permission);
    next();
};
