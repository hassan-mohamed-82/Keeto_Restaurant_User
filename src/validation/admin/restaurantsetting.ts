import { z } from "zod";

export const updateBusyStatusSchema = z.object({
    isBusy: z.boolean().optional(),
    busy: z.boolean().optional(),
    status: z.enum(["busy", "available"]).optional(),
}).refine(
    (data) => data.isBusy !== undefined || data.busy !== undefined || data.status !== undefined,
    {
        message: "You must provide either 'isBusy' (boolean), 'busy' (boolean), or 'status' ('busy' | 'available')",
    }
);

export const orderNowSettingFieldsSchema = z.object({
    hotline: z.boolean().optional(),
    branches: z.boolean().optional(),
    name: z.boolean().optional(),
    orderNow: z.boolean().optional(),
    eMenu: z.boolean().optional(),
    socialMedia: z.boolean().optional(),
    menuPdf: z.boolean().optional(),
    iosIcon: z.boolean().optional(),
    androidIcon: z.boolean().optional(),
});

export const orderNowSettingSchema = orderNowSettingFieldsSchema.optional();

export const updateOrderNowSettingSchema = z.union([
    z.object({
        orderNowSetting: orderNowSettingFieldsSchema.optional(),
    }).passthrough(),
    orderNowSettingFieldsSchema.passthrough(),
]);

// ✅ Zod schema for updating general restaurant settings
// Enforces: cashEnabled and enableOnlinePayment cannot both be false at the same time
export const updateSettingsSchema = z.object({
    settings: z.object({
        cashEnabled: z.boolean().optional(),
        enableOnlinePayment: z.boolean().optional(),
        autoDeliverEnabled: z.boolean().optional(),
        isTemporarilyClosed: z.boolean().optional(),
        orderNowSetting: orderNowSettingSchema,
        // Meta Pixel ID: digits only; null or "" removes the pixel
        metaPixelId: z.preprocess(
            (v) => (typeof v === "string" ? v.trim() : v) || null,
            z.string().regex(/^\d{10,20}$/, "metaPixelId must be the Pixel ID number from Meta Events Manager (10 to 20 digits)").nullable()
        ).optional(),
    }).passthrough().optional(),
    schedules: z.array(z.any()).optional(),
}).superRefine((data, ctx) => {
    const s = data.settings;
    if (!s) return;

    // Both-off guard: if the request is disabling one, make sure the other isn't already disabled
    // We check the values being sent in this request only; the controller will merge with DB values
    const cashDisabled = s.cashEnabled === false;
    const onlineDisabled = s.enableOnlinePayment === false;

    if (cashDisabled && onlineDisabled) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["settings", "cashEnabled"],
            message: "At least one payment method must be active. You cannot disable both cash and online payment.",
        });
    }
});
