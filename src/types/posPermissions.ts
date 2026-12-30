/** What a cashier needs permission for on the POS. Each name is checked in the code, so a new one needs new code. */
export const POS_PERMISSIONS = [
    { key: "pos.order.cancel", name: "Cancel an order", nameAr: "إلغاء طلب" },
    { key: "pos.order.void", name: "Remove an item sent to the kitchen", nameAr: "حذف صنف اتبعت للمطبخ" },
    { key: "pos.order.refund", name: "Refund money", nameAr: "استرجاع فلوس للعميل" },
    { key: "pos.drawer.cash_movement", name: "Put cash in or take it out of the drawer", nameAr: "إيداع أو سحب كاش من الدرج" },
    { key: "pos.reports.view", name: "See the day report of the branch", nameAr: "عرض تقرير اليوم للفرع" },
] as const;

export type PosPermission = (typeof POS_PERMISSIONS)[number]["key"];
export const POS_PERMISSION_KEYS = POS_PERMISSIONS.map((p) => p.key) as [PosPermission, ...PosPermission[]];
