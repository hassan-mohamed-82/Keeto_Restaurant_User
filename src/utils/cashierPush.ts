import { and, eq } from "drizzle-orm";
import { db } from "../models/connection";
import { cashierMen } from "../models/schema";
import { getMessaging, POS_PROJECT } from "./firebase";

/**
 * Firebase push to the device a cashier logged in on, for when the POS app is closed or in the background.
 * The socket is still the main channel. Never throws: a failed push must not stop the caller.
 */
export const pushToCashier = async (cashierManId: string, message: { type: string; title: string; body: string; data: object }) => {
    try {
        const [cashier] = await db.select({ token: cashierMen.fcmToken }).from(cashierMen)
            .where(and(eq(cashierMen.id, cashierManId), eq(cashierMen.status, true))).limit(1);
        const token = cashier?.token;
        if (!token) return;

        try {
            await getMessaging(POS_PROJECT).send({
                token,
                notification: { title: message.title, body: message.body },
                // FCM يقبل قيم نصية فقط
                data: { type: message.type, payload: JSON.stringify(message.data) },
                android: { priority: "high", notification: { sound: "default" } },
                apns: { payload: { aps: { sound: "default" } } },
            });
        } catch (error: any) {
            if (error?.code !== "messaging/registration-token-not-registered") throw error;
            // التطبيق اتمسح أو التوكن اتغير. الشرط على التوكن حتى لا نمسح توكن أحدث
            await db.update(cashierMen).set({ fcmToken: null })
                .where(and(eq(cashierMen.id, cashierManId), eq(cashierMen.fcmToken, token)));
        }
    } catch (error: any) {
        console.error(`[FCM] ${POS_PROJECT} failed (${error?.code ?? error?.message}) for cashier ${cashierManId}`);
    }
};
