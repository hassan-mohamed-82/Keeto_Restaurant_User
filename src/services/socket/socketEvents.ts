export const SOCKET_EVENTS = {
    // Courier events
    COURIER_ONLINE: "courier:online",
    COURIER_LOCATION: "courier:location",
    COURIER_OFFLINE: "courier:offline",
    COURIER_ASSIGNED: "order:assigned",
    COURIER_REJECT: "order:reject",

    // Shipping company events
    ORDER_ASSIGNED: "order:assigned",
    ORDER_MANUAL_REQUIRED: "order:manual_required",
    ORDER_STATUS_CHANGED: "order:status_changed",
    ORDER_EDITED: "order:edited",
    DELIVERY_LOCATION_CHANGED: "delivery:location_changed",
    DELIVERY_SHIFT_CHANGED: "delivery:shift_changed",

    // Tracking / Room events
    ORDER_TRACK: "order:track",
    ORDER_COURIER_ASSIGNED: "order:courier_assigned",
    ORDER_COURIER_LOCATION: "order:courier_location",
    ORDER_PICKED_UP: "order:picked_up",
    ORDER_DELIVERED: "order:delivered",

    // POS cashier: the shift time ended, continue or close
    SHIFT_ENDED: "shift.ended",
    // POS terminals of one branch
    POS_CART_UPDATED: "cart.updated",
    POS_ORDER_CREATED: "order.created",
    POS_ORDER_ASSIGNED: "order.assigned",
    POS_ORDER_UPDATED: "order.updated",
    POS_TABLE_UPDATED: "table.updated",
    // Halls, tables or their drawing were edited by the admin: load GET /tables again
    POS_LAYOUT_UPDATED: "layout.updated",
    POS_KITCHEN_ROUND: "kitchen.round",
    POS_SESSION_CLOSED: "session.closed",
    // The menu may have changed: load GET /menu again
    POS_MENU_UPDATED: "menu.updated",
    // The POS setup may have changed (shifts, POS, accounts, order types, platforms, captains): load GET /bootstrap again
    POS_BOOTSTRAP_UPDATED: "bootstrap.updated",

    // System notifications
    NOTIFICATION: "notification",
} as const;
