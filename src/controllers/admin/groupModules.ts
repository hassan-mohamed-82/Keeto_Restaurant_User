import { Request, Response } from "express";
import { and, count, desc, eq, gte, isNull, like, lte, ne, notInArray, or, sql, SQL } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { groupModulePayments, groupModules, orders, posOrderDetails, type GroupModule } from "../../models/schema";
import { BadRequest, ConflictError, ForbiddenError, NotFound, UnauthorizedError } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { parseFilterDate } from "../../utils/filterDate";
import { deleteImage, validateAndSaveLogo } from "../../utils/handleImages";
import { DbTx, lockAccounts, postLedgerEntry } from "../../helpers/financialLedger.helper";
import { fromCents, toCents, toPositiveCents } from "../../helpers/money.helper";
import { posDetailsJoin } from "../../helpers/posOrderDetails.helper";

type Db = DbTx | typeof db;

// ==========================================
// Helpers
// ==========================================
const getRestaurantId = (req: Request): string => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    return restaurantId;
};

/** المنصات تخص المطعم كله، فالمستخدم المربوط بفرع يشاهد القائمة فقط */
const assertRestaurantWide = (req: Request) => {
    if (req.user?.type !== "owner" && req.user?.branchId) {
        throw new ForbiddenError("Platforms are managed for the whole restaurant, not by one branch");
    }
};

const present = (g: GroupModule) => ({ ...g, percentage: Number(g.percentage) });

const findGroup = async (restaurantId: string, id: string) => {
    const [group] = await db.select().from(groupModules)
        .where(and(eq(groupModules.id, id), eq(groupModules.restaurantId, restaurantId))).limit(1);
    if (!group) throw new NotFound("Platform not found");
    return group;
};

const lockGroup = async (tx: DbTx, restaurantId: string, id: string) => {
    const [group] = await tx.select().from(groupModules)
        .where(and(eq(groupModules.id, id), eq(groupModules.restaurantId, restaurantId))).limit(1).for("update");
    if (!group) throw new NotFound("Platform not found");
    return group;
};

const assertNameFree = async (restaurantId: string, groupName: string, exceptId?: string) => {
    const [row] = await db.select({ id: groupModules.id }).from(groupModules).where(and(
        eq(groupModules.restaurantId, restaurantId),
        eq(groupModules.groupName, groupName),
        exceptId ? ne(groupModules.id, exceptId) : undefined,
    )).limit(1);
    if (row) throw new ConflictError("A platform with this name already exists", { reason: "NAME_EXISTS" });
};

const assertPercentage = (type: string, percentage: number) => {
    if (type === "decrease" && percentage > 100) throw new BadRequest("A decrease can't be more than 100%");
};

const saveIcon = async (req: Request, icon: string | null | undefined) =>
    !icon ? null : /^https?:\/\//i.test(icon) ? icon : validateAndSaveLogo(req, icon, "groupModules");

/** Orders the platform owes for. Cancelled and refunded orders are not owed. */
const dueOrders = (restaurantId: string, groupId: string) => and(
    eq(orders.restaurantId, restaurantId),
    eq(posOrderDetails.groupModuleId, groupId),
    eq(posOrderDetails.isPlatformDue, true),
    or(isNull(orders.status), notInArray(orders.status, ["cancelled", "refund", "failed"])),
)!;

const dueTotals = async (conn: Db, restaurantId: string, groupId: string) => {
    const [o] = await conn.select({
        n: count(), total: sql<string>`COALESCE(SUM(${orders.totalAmount}), 0)`,
    }).from(orders).innerJoin(posOrderDetails, posDetailsJoin).where(dueOrders(restaurantId, groupId));
    const [p] = await conn.select({
        total: sql<string>`COALESCE(SUM(${groupModulePayments.amount}), 0)`,
    }).from(groupModulePayments).where(eq(groupModulePayments.groupModuleId, groupId));

    const amount = toCents(o.total, "total");
    const paid = toCents(p.total, "total");
    return { totalOrders: Number(o.n), amount, paid, remaining: amount - paid };
};

const presentTotals = (t: Awaited<ReturnType<typeof dueTotals>>) => ({
    totalOrders: t.totalOrders,
    totalAmount: fromCents(t.amount),
    totalPaid: fromCents(t.paid),
    totalRemaining: fromCents(t.remaining),
});

const getPaging = (req: Request) => {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit as string) || 20));
    return { page, limit, offset: (page - 1) * limit };
};

const pagination = (page: number, limit: number, totalItems: number) => ({
    page, limit, totalItems, totalPages: Math.ceil(totalItems / limit),
});

// ==========================================
// CRUD
// ==========================================
export const createGroupModule = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    assertRestaurantWide(req);
    const { groupName, percentageType, percentage, icon, due, status } = req.body;

    assertPercentage(percentageType, percentage);
    await assertNameFree(restaurantId, groupName);

    const id = uuidv4();
    await db.insert(groupModules).values({
        id, restaurantId, groupName, percentageType, percentage: percentage.toFixed(2),
        icon: await saveIcon(req, icon), due, status,
    });
    return SuccessResponse(res, {
        message: "Platform created successfully", data: present(await findGroup(restaurantId, id)),
    }, 201);
};

export const getGroupModules = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { search, status } = req.query as Record<string, string | undefined>;
    const { page, limit, offset } = getPaging(req);

    const where = and(
        eq(groupModules.restaurantId, restaurantId),
        status ? eq(groupModules.status, status as "active" | "inactive") : undefined,
        search?.trim() ? like(groupModules.groupName, `%${search.trim()}%`) : undefined,
    );
    const [[total], rows] = await Promise.all([
        db.select({ n: count() }).from(groupModules).where(where),
        db.select().from(groupModules).where(where)
            .orderBy(desc(groupModules.createdAt), groupModules.id).limit(limit).offset(offset),
    ]);
    return SuccessResponse(res, {
        message: "Platforms fetched successfully",
        data: rows.map(present),
        pagination: pagination(page, limit, Number(total.n)),
    });
};

export const getGroupModuleById = async (req: Request, res: Response) => {
    const group = await findGroup(getRestaurantId(req), req.params.id);
    return SuccessResponse(res, { message: "Platform fetched successfully", data: present(group) });
};

export const updateGroupModule = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    assertRestaurantWide(req);
    const { id } = req.params;
    const existing = await findGroup(restaurantId, id);
    const { groupName, percentageType, percentage, icon, due, status } = req.body;

    assertPercentage(percentageType ?? existing.percentageType, percentage ?? Number(existing.percentage));
    if (groupName !== undefined) await assertNameFree(restaurantId, groupName, id);

    const changes: Partial<typeof groupModules.$inferInsert> = {};
    if (groupName !== undefined) changes.groupName = groupName;
    if (percentageType !== undefined) changes.percentageType = percentageType;
    if (percentage !== undefined) changes.percentage = percentage.toFixed(2);
    if (due !== undefined) changes.due = due;
    if (status !== undefined) changes.status = status;
    if (icon !== undefined && icon !== existing.icon) changes.icon = await saveIcon(req, icon);

    if (Object.keys(changes).length) {
        await db.update(groupModules).set(changes).where(eq(groupModules.id, id));
    }
    if (changes.icon !== undefined && existing.icon?.includes("/uploads/groupModules/")) await deleteImage(existing.icon);

    return SuccessResponse(res, {
        message: "Platform updated successfully", data: present(await findGroup(restaurantId, id)),
    });
};

export const deleteGroupModule = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    assertRestaurantWide(req);
    const { id } = req.params;

    const group = await db.transaction(async (tx) => {
        const locked = await lockGroup(tx, restaurantId, id);
        const [order] = await tx.select({ id: posOrderDetails.orderId }).from(posOrderDetails).where(eq(posOrderDetails.groupModuleId, id)).limit(1);
        const [payment] = await tx.select({ id: groupModulePayments.id }).from(groupModulePayments)
            .where(eq(groupModulePayments.groupModuleId, id)).limit(1);
        if (order || payment) {
            throw new ConflictError("This platform has orders or payments. Make it inactive instead", {
                reason: "GROUP_MODULE_IN_USE",
            });
        }
        await tx.delete(groupModules).where(eq(groupModules.id, id));
        return locked;
    });
    if (group.icon?.includes("/uploads/groupModules/")) await deleteImage(group.icon);

    return SuccessResponse(res, { message: "Platform deleted successfully" });
};

// ==========================================
// GET /group-modules/:id/due
// الإجماليات لكل الفترات، و from / to تفلتر قائمة الأوردرات فقط
// ==========================================
export const getGroupModuleDue = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    assertRestaurantWide(req);
    const group = await findGroup(restaurantId, req.params.id);
    const { from, to } = req.query as Record<string, string | undefined>;
    const { page, limit, offset } = getPaging(req);

    const start = from ? parseFilterDate(from, "start") : undefined;
    const end = to ? parseFilterDate(to, "end") : undefined;
    if (start && end && start > end) throw new BadRequest("from must be before to");

    const conditions: SQL[] = [dueOrders(restaurantId, group.id)];
    if (start) conditions.push(gte(orders.createdAt, start));
    if (end) conditions.push(lte(orders.createdAt, end));
    const where = and(...conditions);

    const [totals, [total], rows] = await Promise.all([
        dueTotals(db, restaurantId, group.id),
        db.select({ n: count() }).from(orders).innerJoin(posOrderDetails, posDetailsJoin).where(where),
        db.select({
            id: orders.id, orderNumber: orders.orderNumber, branchId: orders.branchId, status: orders.status,
            totalAmount: orders.totalAmount, createdAt: orders.createdAt,
        }).from(orders).innerJoin(posOrderDetails, posDetailsJoin).where(where).orderBy(desc(orders.createdAt), orders.id).limit(limit).offset(offset),
    ]);

    return SuccessResponse(res, {
        message: "Platform due fetched successfully",
        data: {
            id: group.id, groupName: group.groupName, due: group.due,
            ...presentTotals(totals),
            orders: rows.map((o) => ({ ...o, paymentStatus: "due" })),
        },
        pagination: pagination(page, limit, Number(total.n)),
    });
};

// ==========================================
// POST /group-modules/:id/payments
// تسجيل فلوس مستلمة من المنصة وإضافتها للحساب المالي
// ==========================================
export const addGroupModulePayment = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    assertRestaurantWide(req);
    const { financialAccountId, reference, note } = req.body;
    const cents = toPositiveCents(req.body.amount);

    const data = await db.transaction(async (tx) => {
        const group = await lockGroup(tx, restaurantId, req.params.id);
        const totals = await dueTotals(tx, restaurantId, group.id);
        if (cents > totals.remaining) {
            throw new ConflictError("The amount is more than what the platform still owes", {
                reason: "PAYMENT_EXCEEDS_DUE", totalRemaining: fromCents(totals.remaining),
            });
        }
        const account = (await lockAccounts(tx, restaurantId, [financialAccountId])).get(financialAccountId)!;
        if (!account.isActive) throw new BadRequest("This financial account is inactive");

        const id = uuidv4();
        await tx.insert(groupModulePayments).values({
            id, restaurantId, groupModuleId: group.id, financialAccountId, amount: fromCents(cents),
            reference: reference || null, note: note || null, createdBy: req.user?.id, createdAt: new Date(),
        });
        await postLedgerEntry(tx, {
            restaurantId, accountId: financialAccountId, cents, type: "platform_payment",
            referenceType: "group_module_payment", referenceId: id,
            note: note || `Payment from ${group.groupName}`.slice(0, 500), createdBy: req.user?.id,
        });
        return {
            id, amount: fromCents(cents), financialAccountId, reference: reference || null,
            ...presentTotals({ ...totals, paid: totals.paid + cents, remaining: totals.remaining - cents }),
        };
    });
    return SuccessResponse(res, { message: "Payment recorded successfully", data }, 201);
};
