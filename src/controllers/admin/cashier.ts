import { Request, Response } from "express";
import { db } from "../../models/connection";
import { posSessions, branches, cashierFinancialAccounts, cashiers, FinancialAccounts, cashierMen } from "../../models/schema";
import { eq, and, ne, inArray } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { assertPosNotInUse } from "../../helpers/posSession.helper";
import { SuccessResponse } from "../../utils/response";
import { BadRequest, ConflictError, NotFound } from "../../Errors";
import { DbTx, hasMovements, lockAccounts, postLedgerEntry } from "../../helpers/financialLedger.helper";
import { fromCents, toCents } from "../../helpers/money.helper";

// ==========================================
// Helpers
// ==========================================
const assertBranch = async (tx: DbTx, restaurantId: string, branchId: string) => {
    const [branch] = await tx.select({ id: branches.id }).from(branches)
        .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId))).limit(1);
    if (!branch) throw new BadRequest("Branch not found or does not belong to your restaurant");
};

const getPos = async (tx: DbTx, restaurantId: string, id: string) => {
    const [pos] = await tx.select().from(cashiers)
        .where(and(eq(cashiers.id, id), eq(cashiers.restaurantid, restaurantId)))
        .limit(1)
        .for("update");
    if (!pos) throw new NotFound("Cashier not found");
    return pos;
};

const isShared = async (tx: DbTx, accountId: string, posId: string) => {
    const [other] = await tx.select({ id: cashiers.id }).from(cashiers)
        .where(and(eq(cashiers.financialAccountId, accountId), ne(cashiers.id, posId))).limit(1);
    return !!other;
};

/** كل POS له حساب كاش خاص به: نفس الفرع، نوعه cash، وغير مستخدم في POS آخر */
const useAsDrawer = async (tx: DbTx, restaurantId: string, accountId: string, branchId: string, posId: string) => {
    const account = (await lockAccounts(tx, restaurantId, [accountId])).get(accountId)!;
    if (account.branchId !== branchId) throw new BadRequest("Financial account belongs to another branch");
    if (account.type && account.type !== "cash") throw new BadRequest("The POS account must be a cash account");
    if (await isShared(tx, accountId, posId)) {
        throw new ConflictError("This financial account is already the cash account of another POS", {
            reason: "ACCOUNT_IN_USE",
        });
    }
    if (!account.type) {
        await tx.update(FinancialAccounts).set({ type: "cash" }).where(eq(FinancialAccounts.id, accountId));
    }
};

const createDrawer = async (tx: DbTx, restaurantId: string, branchId: string, posName: string) => {
    const id = uuidv4();
    await tx.insert(FinancialAccounts).values({
        id,
        name: `Cash - ${posName}`.slice(0, 255),
        restaurantId,
        branchId,
        isActive: true,
        in_POS: true,
        type: "cash",
        balance: "0.00",
    });
    return id;
};

/**
 * Replaces the card / wallet / bank accounts of a POS.
 * The POS's own cash account may be in the list (GET returns it) and is skipped.
 */
const setLinkedAccounts = async (
    tx: DbTx, restaurantId: string, posId: string, branchId: string, drawerId: string, accountIds: unknown
) => {
    if (!Array.isArray(accountIds) || accountIds.some((x) => typeof x !== "string" || !x)) {
        throw new BadRequest("financialAccountIds must be an array of account ids");
    }
    const ids = [...new Set(accountIds as string[])].filter((x) => x !== drawerId);
    const accounts = await lockAccounts(tx, restaurantId, ids);

    for (const account of accounts.values()) {
        if (account.branchId !== branchId) {
            throw new BadRequest(`"${account.name}" belongs to another branch`, { financialAccountId: account.id });
        }
        if (!account.type) {
            throw new BadRequest(`Set the type of "${account.name}" first (card, wallet or bank)`, {
                reason: "ACCOUNT_TYPE_MISSING", financialAccountId: account.id,
            });
        }
        if (account.type === "cash") {
            throw new ConflictError(`"${account.name}" is a cash account. A POS uses only its own cash account`, {
                reason: "CASH_ACCOUNT_NOT_SHAREABLE", financialAccountId: account.id,
            });
        }
    }

    await tx.delete(cashierFinancialAccounts).where(eq(cashierFinancialAccounts.cashierId, posId));
    if (ids.length) {
        await tx.insert(cashierFinancialAccounts)
            .values(ids.map((financialAccountId) => ({ cashierId: posId, financialAccountId })));
        await tx.update(FinancialAccounts).set({ in_POS: true }).where(inArray(FinancialAccounts.id, ids));
    }
};

/** Contract keys of each POS: cash, cashAccountId, financialAccountIds */
const describeAccounts = async (
    restaurantId: string, rows: { id: string; accountId: string; balance: string | null }[]
) => {
    const links = rows.length
        ? await db.select().from(cashierFinancialAccounts)
            .where(inArray(cashierFinancialAccounts.cashierId, rows.map((r) => r.id)))
            .orderBy(cashierFinancialAccounts.createdAt, cashierFinancialAccounts.financialAccountId)
        : [];
    const owners = await db.select({ accountId: cashiers.financialAccountId }).from(cashiers)
        .where(eq(cashiers.restaurantid, restaurantId));
    return new Map(rows.map((r) => [r.id, {
        // حساب قديم مشترك بين أكثر من POS: لا يمكن معرفة نصيب كل واحد
        cash: owners.filter((o) => o.accountId === r.accountId).length > 1 ? null : Number(r.balance ?? 0),
        cashAccountId: r.accountId,
        financialAccountIds: [
            r.accountId,
            ...links.filter((l) => l.cashierId === r.id).map((l) => l.financialAccountId),
        ],
    }]));
};

// ==========================================
// Controllers
// ==========================================
export const createCashier = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { name, ar_name, status, branchid, cashier_active, financialAccountId, financialAccountIds } = req.body;
    // cash = الكاش الافتتاحي. openingBalance هو الاسم القديم
    const openingBalance = req.body.cash ?? req.body.openingBalance;

    if (!name || !branchid) {
        throw new BadRequest("Missing required fields: name, branchid");
    }
    const openingCents = openingBalance === undefined || openingBalance === null || openingBalance === ""
        ? 0
        : toCents(openingBalance, "cash");
    if (openingCents < 0) throw new BadRequest("cash can't be negative");
    if (openingCents && financialAccountId) {
        throw new BadRequest("cash is only for a new cash account. Adjust the existing account instead");
    }

    const id = uuidv4();
    const accountId = await db.transaction(async (tx) => {
        await assertBranch(tx, restaurantId, branchid);

        // بدون financialAccountId يتم إنشاء حساب كاش خاص بالـ POS تلقائياً
        if (financialAccountId) await useAsDrawer(tx, restaurantId, financialAccountId, branchid, id);
        const drawerId: string = financialAccountId || await createDrawer(tx, restaurantId, branchid, name);

        await tx.insert(cashiers).values({
            id,
            restaurantid: restaurantId,
            name,
            ar_name,
            status: status || "active",
            branchid,
            cashier_active: cashier_active !== undefined ? cashier_active : true,
            financialAccountId: drawerId,
        });
        if (financialAccountIds !== undefined) {
            await setLinkedAccounts(tx, restaurantId, id, branchid, drawerId, financialAccountIds);
        }

        if (openingCents) {
            await postLedgerEntry(tx, {
                restaurantId, accountId: drawerId, cashierId: id, cents: openingCents,
                type: "opening_balance", note: "Opening balance", createdBy: req.user?.id,
            });
        }
        return drawerId;
    });

    const accounts = await describeAccounts(restaurantId, [{ id, accountId, balance: fromCents(openingCents) }]);
    return SuccessResponse(res, {
        message: "Cashier created successfully",
        data: { id, name, financialAccountId: accountId, ...accounts.get(id) },
    }, 201);
};

export const getCashiers = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const allCashiers = await db
        .select({
            cashiers: cashiers,
            financialAccount: FinancialAccounts,
            cashierManId: cashierMen.id,
            cashierManMyId: cashierMen.myId,
            cashierManName: cashierMen.name,
            cashierManUserName: cashierMen.userName,
        })
        .from(cashiers)
        .where(eq(cashiers.restaurantid, restaurantId))
        .innerJoin(FinancialAccounts, eq(cashiers.financialAccountId, FinancialAccounts.id))
        .leftJoin(cashierMen, eq(cashiers.cashierManId, cashierMen.id));

    const accounts = await describeAccounts(restaurantId, allCashiers.map((row) => ({
        id: row.cashiers.id, accountId: row.financialAccount.id, balance: row.financialAccount.balance,
    })));
    const formatted = allCashiers.map((row) => ({
        cashiers: row.cashiers,
        FinancialAccounts: row.financialAccount,
        cash_enabled: row.financialAccount.isActive === true,
        ...accounts.get(row.cashiers.id),
        cashier_man: row.cashierManId
            ? {
                  id: row.cashierManId,
                  my_id: row.cashierManMyId,
                  name: row.cashierManName || row.cashierManUserName,
              }
            : null,
    }));

    return SuccessResponse(res, { message: "Cashiers fetched successfully", data: formatted });
};

export const getCashierById = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;
    const [cashier] = await db.select().from(cashiers)
        .where(and(eq(cashiers.id, id), eq(cashiers.restaurantid, restaurantId)))
        .innerJoin(FinancialAccounts, eq(cashiers.financialAccountId, FinancialAccounts.id))
        .limit(1);

    if (!cashier) throw new NotFound("Cashier not found");

    const accounts = await describeAccounts(restaurantId, [{
        id, accountId: cashier.FinancialAccounts.id, balance: cashier.FinancialAccounts.balance,
    }]);
    return SuccessResponse(res, {
        message: "Cashier fetched successfully",
        data: {
            ...cashier,
            cash_enabled: cashier.FinancialAccounts.isActive === true,
            ...accounts.get(id),
        },
    });
};

export const updateCashier = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;
    const { name, ar_name, status, branchid, cashier_active, financialAccountId, financialAccountIds, cash } = req.body;

    await db.transaction(async (tx) => {
        const existing = await getPos(tx, restaurantId, id);

        // الكاش يتغير بالحركات فقط. إرسال نفس القيمة مقبول لأن فورم التعديل قد يرسلها
        if (cash !== undefined && cash !== null && cash !== "") {
            const [drawer] = await tx.select({ balance: FinancialAccounts.balance }).from(FinancialAccounts)
                .where(eq(FinancialAccounts.id, existing.financialAccountId));
            if (toCents(cash, "cash") !== toCents(drawer?.balance ?? "0", "balance")) {
                throw new ConflictError("Cash can't be edited here. Use the balance adjustment with a reason", {
                    reason: "BALANCE_READ_ONLY", balance: drawer?.balance ?? "0.00",
                });
            }
        }

        const updateData: Partial<typeof cashiers.$inferInsert> = {};
        if (name !== undefined) updateData.name = name;
        if (ar_name !== undefined) updateData.ar_name = ar_name;
        if (status !== undefined) updateData.status = status;
        if (cashier_active !== undefined) updateData.cashier_active = cashier_active;

        const branchChanged = branchid !== undefined && branchid !== existing.branchid;
        const accountChanged = !!financialAccountId && financialAccountId !== existing.financialAccountId;
        const targetBranch: string = branchChanged ? branchid : existing.branchid;
        if (branchChanged || accountChanged || status === "inactive" || cashier_active === false) {
            await assertPosNotInUse(tx, id);
        }

        if (branchChanged) {
            await assertBranch(tx, restaurantId, branchid);
            // الحركات القديمة تخص الفرع القديم، فنقل الـ POS يخلط تقارير الفرعين
            if (await hasMovements(tx, { cashierId: id })
                || await hasMovements(tx, { accountId: existing.financialAccountId })) {
                throw new ConflictError("This POS has cash movements. Deactivate it and create a new POS in the other branch", {
                    reason: "POS_HAS_MOVEMENTS",
                });
            }
            updateData.branchid = branchid;
        }

        if (accountChanged) {
            await useAsDrawer(tx, restaurantId, financialAccountId, targetBranch, id);
            updateData.financialAccountId = financialAccountId;
        } else if (branchChanged) {
            // حساب الكاش يتنقل مع الـ POS، ولو مشترك مع POS آخر يتعمل حساب جديد
            if (await isShared(tx, existing.financialAccountId, id)) {
                updateData.financialAccountId = await createDrawer(tx, restaurantId, branchid, name ?? existing.name);
            } else {
                await tx.update(FinancialAccounts).set({ branchId: branchid })
                    .where(eq(FinancialAccounts.id, existing.financialAccountId));
            }
        }

        if (Object.keys(updateData).length) {
            await tx.update(cashiers).set(updateData).where(eq(cashiers.id, id));
        }

        // حسابات الفرع القديم لا تنتقل مع الـ POS
        if (financialAccountIds !== undefined || branchChanged) {
            await setLinkedAccounts(
                tx, restaurantId, id, targetBranch,
                updateData.financialAccountId ?? existing.financialAccountId, financialAccountIds ?? []
            );
        }
    });

    return SuccessResponse(res, { message: "Cashier updated successfully" });
};

// PUT /cashiers/:id/cash-status  { enabled: boolean }
// تشغيل / إيقاف الكاش في الـ POS. الرصيد والحركات السابقة لا تتأثر
export const updateCashierCashStatus = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;
    const { enabled } = req.body;

    const data = await db.transaction(async (tx) => {
        const pos = await getPos(tx, restaurantId, id);
        if (!enabled) await assertPosNotInUse(tx, id);
        const account = (await lockAccounts(tx, restaurantId, [pos.financialAccountId])).get(pos.financialAccountId)!;

        if (account.type && account.type !== "cash") throw new BadRequest("The POS account must be a cash account");
        if (await isShared(tx, account.id, id)) {
            throw new ConflictError("This POS shares its cash account with another POS. Give it its own cash account first", {
                reason: "ACCOUNT_SHARED",
            });
        }
        await tx.update(FinancialAccounts)
            .set(enabled ? { type: "cash", isActive: true, in_POS: true } : { type: "cash", isActive: false })
            .where(eq(FinancialAccounts.id, account.id));
        return { id, financialAccountId: account.id, cash_enabled: enabled, balance: account.balance ?? "0.00" };
    });

    return SuccessResponse(res, { message: enabled ? "Cash enabled for this POS" : "Cash disabled for this POS", data });
};

// POST /cashiers/:id/cash-account  { openingBalance?: "500.00" }
// للـ POS القديم الذي يشارك حسابه مع POS آخر: إنشاء حساب كاش خاص به
// openingBalance يُنقل من الحساب المشترك، فلا يُحسب الكاش مرتين
export const createCashierCashAccount = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;
    const cents = toCents(req.body.openingBalance ?? "0", "openingBalance");
    if (cents < 0) throw new BadRequest("openingBalance can't be negative");

    const data = await db.transaction(async (tx) => {
        const pos = await getPos(tx, restaurantId, id);
        const oldAccountId = pos.financialAccountId;
        const oldAccount = (await lockAccounts(tx, restaurantId, [oldAccountId])).get(oldAccountId)!;

        if (!(await isShared(tx, oldAccountId, id))) {
            throw new ConflictError("This POS already has its own cash account", { reason: "ALREADY_OWN_ACCOUNT" });
        }

        const accountId = await createDrawer(tx, restaurantId, pos.branchid, pos.name);
        await tx.update(cashiers).set({ financialAccountId: accountId }).where(eq(cashiers.id, id));

        // الحساب القديم يبقى درج كاش للـ POS الآخر
        if (!oldAccount.type) {
            await tx.update(FinancialAccounts).set({ type: "cash" }).where(eq(FinancialAccounts.id, oldAccountId));
        }

        if (cents) {
            const transferId = uuidv4();
            const common = {
                restaurantId, referenceType: "transfer", referenceId: transferId,
                note: "Split from shared cash account", createdBy: req.user?.id,
            };
            await postLedgerEntry(tx, {
                ...common, accountId: oldAccountId, cashierId: null, cents: -cents, type: "transfer_out", requireFunds: true,
            });
            await postLedgerEntry(tx, { ...common, accountId, cashierId: id, cents, type: "transfer_in" });
        }
        return { id, financialAccountId: accountId, balance: fromCents(cents) };
    });

    return SuccessResponse(res, { message: "Cash account created successfully", data }, 201);
};

export const deleteCashier = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;

    await db.transaction(async (tx) => {
        const existing = await getPos(tx, restaurantId, id);

        const [session] = await tx.select({ id: posSessions.id }).from(posSessions).where(eq(posSessions.cashierId, id)).limit(1);
        if (session || await hasMovements(tx, { cashierId: id })) {
            throw new ConflictError("This POS has cash movements and can't be deleted. Deactivate it instead", {
                reason: "POS_HAS_MOVEMENTS",
            });
        }

        const accountId = existing.financialAccountId;
        const shared = await isShared(tx, accountId, id);
        await tx.delete(cashiers).where(eq(cashiers.id, id));

        // حساب الكاش لا يُحذف، لكن لا يظهر في الـ POS بعد حذف صاحبه
        if (!shared) {
            await tx.update(FinancialAccounts).set({ isActive: false })
                .where(and(eq(FinancialAccounts.id, accountId), eq(FinancialAccounts.type, "cash")));
        }
    });

    return SuccessResponse(res, { message: "Cashier deleted successfully" });
};


export const getActiveCashiers = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const allCashiers = await db.select().from(cashiers)
        .where(and(eq(cashiers.restaurantid, restaurantId), eq(cashiers.status, "active")));

    const activefinicialaccounts=await db.select().from(FinancialAccounts)
        .where(and(eq(FinancialAccounts.restaurantId, restaurantId), eq(FinancialAccounts.isActive, true)));
    return SuccessResponse(res, { message: "Cashiers fetched successfully", data: {allCashiers,activefinicialaccounts} });
};
