import cron from "node-cron";
import { and, eq, isNull, lte } from "drizzle-orm";
import { db } from "../models/connection";
import { cashierShifts } from "../models/schema";
import { listOpenSessions, presentShift } from "../helpers/posSession.helper";
import { notifyCashier } from "./socket/socketService";
import { SOCKET_EVENTS } from "./socket/socketEvents";
import { pushToCashier } from "../utils/cashierPush";

/**
 * Tells each cashier once, over the socket and Firebase, that their shift time ended. The app shows a dialog:
 * continue on the same shift, or close it. A cashier who was offline gets the same state from
 * GET /auth/profile (shift.timeEnded).
 */
export const notifyEndedShifts = async (now: Date = new Date()) => {
    const due = and(eq(cashierShifts.status, "open"), isNull(cashierShifts.endNotifiedAt), lte(cashierShifts.expectedEndAt, now));
    for (const shift of await db.select().from(cashierShifts).where(due)) {
        try {
            // الشرط داخل الـ update يمنع إرسال الإشعار مرتين لو أكثر من سيرفر شغال
            const [claimed] = await db.update(cashierShifts).set({ endNotifiedAt: now })
                .where(and(eq(cashierShifts.id, shift.id), due));
            if (claimed.affectedRows !== 1) continue;

            const payload = { ...presentShift(shift, now), openSessions: await listOpenSessions(db, shift.cashierManId) };
            notifyCashier(shift.cashierManId, SOCKET_EVENTS.SHIFT_ENDED, payload);
            // بدون انتظار: بطء Firebase لا يؤخر باقي الكاشيرين
            void pushToCashier(shift.cashierManId, {
                type: SOCKET_EVENTS.SHIFT_ENDED,
                title: "وقت الوردية خلص",
                body: `وقت وردية ${shift.shiftName} انتهى. كمّل على نفس الوردية أو اقفلها.`,
                data: payload,
            });
        } catch (error) {
            console.error(`[ShiftEndCron] Failed to notify shift ${shift.id}:`, error);
        }
    }
};

export const initShiftEndCron = () => {
    cron.schedule("* * * * *", () => {
        notifyEndedShifts().catch((error) => console.error("[ShiftEndCron] Failed:", error));
    });
};
