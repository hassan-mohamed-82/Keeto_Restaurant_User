import { Request, Response } from "express";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../../models/connection";
import { halls, hallTables } from "../../models/schema";
import { BadRequest, ForbiddenError, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { extractLang, getLocalizedName } from "../../helpers/localization.helper";
import { presentFloor, presentTableLayout } from "../../helpers/hallLayout.helper";
import { getRestaurantId, resolveBranch } from "./financialLedger";
import type { SaveHallLayoutInput } from "../../validation/admin/hallLayout";

/** What the editor opens with before the first save. */
const EMPTY_FLOOR = { width: 1000, height: 600, elements: [] };

const findHall = async (req: Request) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context is missing or unauthorized");
    const [hall] = await db.select().from(halls)
        .where(and(eq(halls.id, req.params.id), eq(halls.restaurantId, restaurantId))).limit(1);
    if (!hall) throw new NotFound("Hall not found");
    const ownBranch = resolveBranch(req);
    if (ownBranch && ownBranch !== hall.branchId) throw new ForbiddenError("You can only access resources in your branch");
    return hall;
};

const presentLayout = async (req: Request, hallId: string) => {
    const [[hall], tables] = await Promise.all([
        db.select().from(halls).where(eq(halls.id, hallId)).limit(1),
        db.select().from(hallTables).where(eq(hallTables.hallId, hallId)).orderBy(asc(hallTables.createdAt), asc(hallTables.id)),
    ]);
    const floor = presentFloor(hall);
    return {
        id: hall.id, name: getLocalizedName(hall, extractLang(req)), branchId: hall.branchId,
        isDrawn: floor !== null, layout: floor ?? EMPTY_FLOOR,
        tables: tables
            .sort((a, b) => a.tblNumber.localeCompare(b.tblNumber, undefined, { numeric: true }))
            .map((t) => ({ id: t.id, number: t.tblNumber, capacity: t.capacity, status: t.status, layout: presentTableLayout(t) })),
    };
};

// GET /halls/:id/layout
export const getHallLayout = async (req: Request, res: Response) => {
    const hall = await findHall(req);
    return SuccessResponse(res, { message: "Hall layout fetched successfully", data: await presentLayout(req, hall.id) });
};

// PUT /halls/:id/layout  — الرسمة كلها مرة واحدة: كله يتحفظ أو لا شيء
export const saveHallLayout = async (req: Request, res: Response) => {
    const hall = await findHall(req);
    const { layout, tables } = req.body as SaveHallLayoutInput;
    await db.transaction(async (tx) => {
        const own = new Set((await tx.select({ id: hallTables.id }).from(hallTables).where(eq(hallTables.hallId, hall.id)).for("update")).map((t) => t.id));
        const unknown = tables.filter((t) => !own.has(t.id)).map((t) => t.id);
        if (unknown.length) throw new BadRequest("Some tables are not in this hall. Load the layout again", { reason: "TABLE_NOT_IN_HALL", tableIds: unknown });

        await tx.update(halls).set({ floorWidth: layout.width, floorHeight: layout.height, floorElements: layout.elements }).where(eq(halls.id, hall.id));
        for (const { id, layout: at } of tables) {
            await tx.update(hallTables).set(at
                ? { shape: at.shape, posX: at.x, posY: at.y, width: at.width, height: at.height, rotation: at.rotation }
                : { posX: null, posY: null, width: null, height: null, rotation: 0 }).where(eq(hallTables.id, id));
        }
    });
    return SuccessResponse(res, { message: "Hall layout saved", data: await presentLayout(req, hall.id) });
};
