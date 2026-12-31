import type { Hall, HallTable } from "../models/schema";
import type { HallElement, TableLayout } from "../types/hallLayout";

/** The floor of a hall. null = the admin didn't draw it yet, so the POS shows its tables as a list. */
export const presentFloor = (hall: Pick<Hall, "floorWidth" | "floorHeight" | "floorElements">) =>
    hall.floorWidth === null || hall.floorHeight === null ? null
        // MariaDB returns a json column as text
        : { width: hall.floorWidth, height: hall.floorHeight, elements: parseElements(hall.floorElements) };

const parseElements = (value: unknown): HallElement[] => (typeof value === "string" ? JSON.parse(value) : value) ?? [];

/** Where a table stands. null = not placed on the drawing. */
export const presentTableLayout = (
    t: Pick<HallTable, "shape" | "posX" | "posY" | "width" | "height" | "rotation">
): TableLayout | null =>
    t.posX === null || t.posY === null || t.width === null || t.height === null ? null
        : { shape: t.shape, x: t.posX, y: t.posY, width: t.width, height: t.height, rotation: t.rotation };
