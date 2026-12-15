import { Request, Response } from "express";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { and, count, desc, eq, gte, lte, SQL, sql } from "drizzle-orm";
import { v4 as uuidv4 } from "uuid";
import { db } from "../../models/connection";
import { branches, cashiers, FinancialAccounts, financialTransactions, restaurants, restrauntadmin } from "../../models/schema";
import type { FinancialTransactionType } from "../../models/schema/admin/financialTransactions";
import { BadRequest, ForbiddenError, NotFound, UnauthorizedError } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { FinancialAccount, lockAccounts, postLedgerEntry } from "../../helpers/financialLedger.helper";
import { fromCents, toCents, toPositiveCents } from "../../helpers/money.helper";
import { buildCashReport } from "../../helpers/cashReport.helper";

dayjs.extend(utc);
dayjs.extend(timezone);
const TIMEZONE = "Africa/Cairo";

const getRestaurantId = (req: Request): string => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    return restaurantId;
};

/** مستخدم مربوط بفرع يشوف فرعه فقط. الـ owner يشوف كل الفروع */
const userBranch = (req: Request): string | undefined =>
    req.user?.type === "owner" ? undefined : req.user?.branchId || undefined;

const resolveBranch = (req: Request): string | undefined => {
    const own = userBranch(req);
    const requested = req.query.branchId as string | undefined;
    if (own && requested && requested !== own) {
        throw new ForbiddenError("You can only access resources in your branch");
    }
    return own ?? requested;
};

const assertAccountBranch = (req: Request, account: FinancialAccount) => {
    const own = userBranch(req);
    if (own && account.branchId !== own) {
        throw new ForbiddenError("You can only access resources in your branch");
    }
};

const periodConditions = (req: Request): SQL[] => {
    const { startDate, endDate } = req.query as Record<string, string | undefined>;
    const parse = (value: string, field: string) => {
        const date = dayjs.tz(value, TIMEZONE);
        if (!date.isValid() || date.format("YYYY-MM-DD") !== value) throw new BadRequest(`${field} is not a valid date`);
        return date;
    };
    const conditions: SQL[] = [];
    if (startDate) conditions.push(gte(financialTransactions.createdAt, parse(startDate, "startDate").startOf("day").toDate()));
    if (endDate) conditions.push(lte(financialTransactions.createdAt, parse(endDate, "endDate").endOf("day").toDate()));
    if (startDate && endDate && startDate > endDate) throw new BadRequest("startDate must be before endDate");
    return conditions;
};

// ==========================================
// POST /FinancialAccount/:id/adjust  { countedBalance, reason }
// تصحيح الرصيد بعد العد الفعلي، والفرق يُسجل كحركة
// ==========================================
export const adjustFinancialAccount = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { id } = req.params;
    const counted = toCents(req.body.countedBalance, "countedBalance");
    if (counted < 0) throw new BadRequest("countedBalance can't be negative");

    const data = await db.transaction(async (tx) => {
        const account = (await lockAccounts(tx, restaurantId, [id])).get(id)!;
        assertAccountBranch(req, account);

        const difference = counted - toCents(account.balance ?? "0", "balance");
        if (difference !== 0) {
            await postLedgerEntry(tx, {
                restaurantId, accountId: id, cents: difference, type: "adjustment",
                note: req.body.reason, createdBy: req.user?.id,
            });
        }
        return {
            id,
            previousBalance: account.balance ?? "0.00",
            balance: fromCents(counted),
            difference: fromCents(difference),
        };
    });

    return SuccessResponse(res, { message: "Balance adjusted successfully", data });
};

// ==========================================
// POST /FinancialAccount/transfer  { fromAccountId, toAccountId, amount, note }
// توريد كاش الـ POS لخزنة الفرع مثلاً
// ==========================================
export const transferBetweenAccounts = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { fromAccountId, toAccountId, amount, note } = req.body;
    const cents = toPositiveCents(amount);
    const transferId = uuidv4();

    const data = await db.transaction(async (tx) => {
        const accounts = await lockAccounts(tx, restaurantId, [fromAccountId, toAccountId]);
        accounts.forEach((account) => assertAccountBranch(req, account));
        if (!accounts.get(toAccountId)!.isActive) throw new BadRequest("The receiving account is inactive");

        const common = {
            restaurantId, referenceType: "transfer", referenceId: transferId, note, createdBy: req.user?.id,
        };
        const from = await postLedgerEntry(tx, {
            ...common, accountId: fromAccountId, cents: -cents, type: "transfer_out", requireFunds: true,
        });
        const to = await postLedgerEntry(tx, { ...common, accountId: toAccountId, cents, type: "transfer_in" });
        return {
            transferId,
            amount: fromCents(cents),
            from: { id: fromAccountId, balance: from.balance },
            to: { id: toAccountId, balance: to.balance },
        };
    });

    return SuccessResponse(res, { message: "Transfer completed successfully", data }, 201);
};

// ==========================================
// GET /FinancialAccount/transactions
// ==========================================
export const getFinancialTransactions = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { cashierId, financialAccountId, type } = req.query as Record<string, string | undefined>;
    const branchId = resolveBranch(req);
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit as string) || 20));

    const conditions: SQL[] = [eq(financialTransactions.restaurantId, restaurantId), ...periodConditions(req)];
    if (branchId) conditions.push(eq(financialTransactions.branchId, branchId));
    if (cashierId) conditions.push(eq(financialTransactions.cashierId, cashierId));
    if (financialAccountId) conditions.push(eq(financialTransactions.financialAccountId, financialAccountId));
    if (type) conditions.push(eq(financialTransactions.type, type as FinancialTransactionType));
    const where = and(...conditions);

    const [{ total }] = await db.select({ total: count() }).from(financialTransactions).where(where);
    const rows = await db
        .select({
            transaction: financialTransactions,
            accountName: FinancialAccounts.name,
            accountType: FinancialAccounts.type,
            branchName: branches.name,
            cashierName: cashiers.name,
            createdByName: restrauntadmin.name,
        })
        .from(financialTransactions)
        .innerJoin(FinancialAccounts, eq(financialTransactions.financialAccountId, FinancialAccounts.id))
        .innerJoin(branches, eq(financialTransactions.branchId, branches.id))
        .leftJoin(cashiers, eq(financialTransactions.cashierId, cashiers.id))
        .leftJoin(restrauntadmin, eq(financialTransactions.createdBy, restrauntadmin.id))
        .where(where)
        .orderBy(desc(financialTransactions.createdAt), desc(financialTransactions.id))
        .limit(limit)
        .offset((page - 1) * limit);

    return SuccessResponse(res, {
        message: "Transactions fetched successfully",
        data: rows.map(({ transaction, ...names }) => ({ ...transaction, ...names })),
        pagination: { page, limit, totalItems: total, totalPages: Math.ceil(total / limit) },
    });
};

// ==========================================
// GET /report/cash?startDate=&endDate=&branchId=&cashierId=
// كاش المطعم ← الفرع ← الـ POS ← الحساب
// ==========================================
export const getCashReport = async (req: Request, res: Response) => {
    const restaurantId = getRestaurantId(req);
    const { startDate, endDate, cashierId } = req.query as Record<string, string | undefined>;
    let branchId = resolveBranch(req);
    const conditions = periodConditions(req);
    const period = { startDate: startDate ?? null, endDate: endDate ?? null };

    const [restaurant] = await db.select({ id: restaurants.id, name: restaurants.name }).from(restaurants)
        .where(eq(restaurants.id, restaurantId)).limit(1);
    if (!restaurant) throw new NotFound("Restaurant not found");

    const allPos = await db.select({
        id: cashiers.id, name: cashiers.name, status: cashiers.status,
        branchId: cashiers.branchid, financialAccountId: cashiers.financialAccountId,
    }).from(cashiers).where(eq(cashiers.restaurantid, restaurantId));

    if (cashierId) {
        const pos = allPos.find((p) => p.id === cashierId);
        if (!pos || (branchId && pos.branchId !== branchId)) throw new NotFound("Cashier not found");
        branchId = pos.branchId;
    }

    const branchRows = await db.select({ id: branches.id, name: branches.name }).from(branches)
        .where(and(eq(branches.restaurantId, restaurantId), branchId ? eq(branches.id, branchId) : undefined));
    if (branchId && !branchRows.length) throw new NotFound("Branch not found");

    const accounts = await db.select({
        id: FinancialAccounts.id, name: FinancialAccounts.name, branchId: FinancialAccounts.branchId,
        type: FinancialAccounts.type, isActive: FinancialAccounts.isActive, balance: FinancialAccounts.balance,
    }).from(FinancialAccounts).where(eq(FinancialAccounts.restaurantId, restaurantId));

    const movements = await db.select({
        financialAccountId: financialTransactions.financialAccountId,
        cashierId: financialTransactions.cashierId,
        type: financialTransactions.type,
        direction: financialTransactions.direction,
        total: sql<string>`SUM(${financialTransactions.amount})`,
    }).from(financialTransactions)
        .where(and(eq(financialTransactions.restaurantId, restaurantId), ...conditions))
        .groupBy(
            financialTransactions.financialAccountId, financialTransactions.cashierId,
            financialTransactions.type, financialTransactions.direction,
        );

    const report = buildCashReport(branchRows, allPos, accounts, movements);

    if (cashierId) {
        const [branch] = report.branches;
        return SuccessResponse(res, {
            message: "Cash report fetched successfully",
            data: {
                restaurant, period,
                branch: { id: branch.id, name: branch.name },
                pos: branch.pos.find((p) => p.id === cashierId),
            },
        });
    }
    return SuccessResponse(res, {
        message: "Cash report fetched successfully",
        data: { restaurant, period, ...report },
    });
};
