/** Fixed things in a hall that are not tables. */
export const HALL_ELEMENT_TYPES = ["wall", "door", "window", "cashier", "kitchen", "bar", "stairs", "toilet", "plant", "other"] as const;
export const TABLE_SHAPES = ["round", "square", "rectangle"] as const;

/** Floor units, not pixels. x and y: top left corner before the rotation. rotation: degrees clockwise around the center. */
export type Box = { x: number; y: number; width: number; height: number; rotation: number };
export type HallElement = Box & { type: (typeof HALL_ELEMENT_TYPES)[number]; label: string | null };
export type TableLayout = Box & { shape: (typeof TABLE_SHAPES)[number] };
