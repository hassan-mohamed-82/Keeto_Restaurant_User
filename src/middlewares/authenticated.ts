import { Request, Response, NextFunction } from "express";
import { verifyToken } from "../utils/auth";
import { UnauthorizedError } from "../Errors";
import { AppUser } from "../types/custom";

export const authenticated = (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
        throw new UnauthorizedError("No token provided");
    }

    const token = authHeader.split(" ")[1];

    let decoded;

    try {
        decoded = verifyToken(token);
    } catch (err) {
        // details.code = "TOKEN_EXPIRED" tells the frontend to call /auth/refresh
        const details = err instanceof UnauthorizedError ? err.details : undefined;
        throw new UnauthorizedError("Invalid token", details ?? { code: "TOKEN_INVALID" });
    }

    if (!decoded?.id || !decoded?.role) {
        throw new UnauthorizedError("Unauthenticated");
    }

    req.user = {
        id: decoded.id,
        name: decoded.name,
        role: decoded.role,
        type: decoded.type as AppUser["type"],
        restaurantId: decoded.restaurantId,
        branchId: decoded.branchId,
        isGuest: Boolean(decoded.isGuest),
        shippingCompanyId: decoded.shippingCompanyId,
        deliveryManId: decoded.deliveryManId,
    };

    next();
};