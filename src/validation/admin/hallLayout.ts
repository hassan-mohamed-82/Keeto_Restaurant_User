import { z } from "zod";
import { HALL_ELEMENT_TYPES, TABLE_SHAPES } from "../../types/hallLayout";

// مكتبات الرسم ترسل أرقاماً بكسور
const whole = (min: number, max: number) => z.number().min(min).max(max).transform(Math.round);

const box = {
    x: whole(-10000, 10000),
    y: whole(-10000, 10000),
    width: whole(1, 10000),
    height: whole(1, 10000),
    rotation: z.number().min(-3600).max(3600).default(0).transform((v) => ((Math.round(v) % 360) + 360) % 360),
};

export const saveHallLayoutSchema = z.object({
    layout: z.object({
        width: whole(100, 10000),
        height: whole(100, 10000),
        elements: z.array(z.object({
            type: z.enum(HALL_ELEMENT_TYPES), label: z.string().trim().max(50).nullish().transform((v) => v || null), ...box,
        })).max(300).default([]),
    }),
    // layout: null takes the table off the drawing. A table that isn't sent keeps its place
    tables: z.array(z.object({
        id: z.string().min(1), layout: z.object({ shape: z.enum(TABLE_SHAPES), ...box }).nullable(),
    })).max(500).default([]),
}).superRefine(({ layout, tables }, ctx) => {
    // المركز لا يتأثر بالدوران
    const outside = (b: { x: number; y: number; width: number; height: number }) => {
        const cx = b.x + b.width / 2, cy = b.y + b.height / 2;
        return cx < 0 || cy < 0 || cx > layout.width || cy > layout.height;
    };
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    layout.elements.forEach((e, i) => { if (outside(e)) issue(["layout", "elements", i], "This element is outside the floor"); });
    tables.forEach((t, i) => {
        if (t.layout && outside(t.layout)) issue(["tables", i, "layout"], "This table is outside the floor");
        if (tables.findIndex((o) => o.id === t.id) !== i) issue(["tables", i, "id"], "This table is sent twice");
    });
});

export type SaveHallLayoutInput = z.infer<typeof saveHallLayoutSchema>;
