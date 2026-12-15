import { Request, Response, NextFunction } from "express";
import { db } from "../../models/connection";
import { cashiers, expenss, expensscategory, FinancialAccounts } from "../../models/schema";
import { eq, and } from "drizzle-orm";
import { BadRequest, NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { v4 as uuidv4 } from "uuid";
import { DbTx, postLedgerEntry, reverseExpense } from "../../helpers/financialLedger.helper";
import { fromCents, toCents, toPositiveCents } from "../../helpers/money.helper";

/** المصروف يخصم من رصيد الحساب المالي ويُسجل كحركة */
const postExpense = async (
    tx: DbTx, restaurantId: string, createdBy: string | undefined,
    expense: { id: string; name: string; cents: number; financialAccountId: string; cashierId?: string | null }
) => {
    const [pos] = expense.cashierId
        ? await tx.select({ id: cashiers.id }).from(cashiers)
            .where(and(eq(cashiers.id, expense.cashierId), eq(cashiers.restaurantid, restaurantId))).limit(1)
        : [];
    await postLedgerEntry(tx, {
        restaurantId, accountId: expense.financialAccountId, cashierId: pos?.id, cents: -expense.cents,
        type: "expense", referenceType: "expense", referenceId: expense.id,
        note: expense.name, createdBy,
    });
};

export const createExpense = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { name, amount, categoryId, shiftId, cashierId, note, financialAccountId } = req.body;
    const cashiermanId = req.user?.id;

    if (!cashiermanId) throw new BadRequest("User context missing");

    // === التعديل هنا: إضافة سطر الحماية للتأكد من وجود الحقول الإجبارية ===
    if (!name || !amount || !categoryId) {
        throw new BadRequest("Missing required fields: name, amount, or categoryId");
    }

    const cents = toPositiveCents(amount);
    const id = uuidv4();

    await db.transaction(async (tx) => {
        await tx.insert(expenss).values({
            id,
            restrauntid: restaurantId,
            name,
            amount: fromCents(cents),
            categoryId,
            shiftId,
            cashierId,
            cashiermanId,
            note,
            financialAccountId: financialAccountId || null
        });
        if (financialAccountId) {
            await postExpense(tx, restaurantId, cashiermanId, { id, name, cents, financialAccountId, cashierId });
        }
    });

    return SuccessResponse(res, { message: "Expense created successfully" }, 201);
};
export const getAllExpenses = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const expenses = await db.select().from(expenss)
        .where(eq(expenss.restrauntid, restaurantId))
        .innerJoin(FinancialAccounts, eq(expenss.financialAccountId, FinancialAccounts.id))

    return SuccessResponse(res, { message: "Expenses fetched successfully", data: expenses });
};

export const getExpenseById = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;
    const [expense] = await db.select().from(expenss)
        .where(and(eq(expenss.id, id), eq(expenss.restrauntid, restaurantId)))
        .innerJoin(FinancialAccounts, eq(expenss.financialAccountId, FinancialAccounts.id))
        .limit(1);

    if (!expense) throw new NotFound("Expense not found");

    return SuccessResponse(res, { message: "Expense fetched successfully", data: expense });
};

export const updateExpense = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;
    const { name, amount, categoryId, shiftId, cashierId, note, financialAccountId } = req.body;

    const updateData: Partial<typeof expenss.$inferInsert> = {};
    if (name !== undefined) updateData.name = name;
    if (amount !== undefined) updateData.amount = fromCents(toPositiveCents(amount));
    if (categoryId !== undefined) updateData.categoryId = categoryId;
    if (shiftId !== undefined) updateData.shiftId = shiftId;
    if (cashierId !== undefined) updateData.cashierId = cashierId;
    if (note !== undefined) updateData.note = note;
    if (financialAccountId) updateData.financialAccountId = financialAccountId;

    await db.transaction(async (tx) => {
        const [existing] = await tx.select().from(expenss)
            .where(and(eq(expenss.id, id), eq(expenss.restrauntid, restaurantId)))
            .limit(1)
            .for("update");
        if (!existing) throw new NotFound("Expense not found");

        const next = { ...existing, ...updateData };
        const moneyChanged = next.financialAccountId !== existing.financialAccountId
            || next.cashierId !== existing.cashierId
            || toCents(next.amount) !== toCents(existing.amount);

        if (Object.keys(updateData).length) {
            await tx.update(expenss).set(updateData).where(eq(expenss.id, id));
        }
        if (moneyChanged && next.financialAccountId) {
            const wasPosted = await reverseExpense(
                tx, restaurantId, id, req.user?.id, "Expense edited", next.financialAccountId
            );
            // مصروفات ما قبل سجل الحركات لم تُخصم من الرصيد أصلاً، فلا نخصمها عند التعديل
            if (wasPosted || !existing.financialAccountId) {
                await postExpense(tx, restaurantId, req.user?.id, {
                    id, name: next.name, cents: toPositiveCents(next.amount),
                    financialAccountId: next.financialAccountId, cashierId: next.cashierId,
                });
            }
        }
    });

    return SuccessResponse(res, { message: "Expense updated successfully" });
};

export const deleteExpense = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const { id } = req.params;

    await db.transaction(async (tx) => {
        const [existing] = await tx.select().from(expenss)
            .where(and(eq(expenss.id, id), eq(expenss.restrauntid, restaurantId)))
            .limit(1)
            .for("update");
        if (!existing) throw new NotFound("Expense not found");

        await reverseExpense(tx, restaurantId, id, req.user?.id, "Expense deleted");
        await tx.delete(expenss).where(eq(expenss.id, id));
    });

    return SuccessResponse(res, { message: "Expense deleted successfully" });
};


export const selectdata =async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new BadRequest("Restaurant context missing");

    const expensecategories = await db.select().from(expensscategory).where(eq(expensscategory.restaurantid, restaurantId));
    const financialAccounts = await db.select().from(FinancialAccounts).where(eq(FinancialAccounts.restaurantId, restaurantId));
    
    return SuccessResponse(res, { message: "Data selected successfully", data: { expensecategories, financialAccounts } });
}