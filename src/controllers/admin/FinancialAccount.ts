import { Request, Response } from "express";
import { FinancialAccounts, branches, cashierFinancialAccounts, cashiers, restaurants } from "../../models/schema";
import { db } from "../../models/connection";
import { eq, and } from "drizzle-orm"; // تم إضافة and هنا
import { NotFound } from "../../Errors";
import { BadRequest } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { saveBase64Image, handleImageUpdate } from "../../utils/handleImages";
import { ConflictError, UnauthorizedError } from "../../Errors";
import { v4 as uuidv4 } from "uuid";
import { hasMovements, lockAccounts, postLedgerEntry } from "../../helpers/financialLedger.helper";
import { toCents } from "../../helpers/money.helper";

const ACCOUNT_TYPES = ["cash", "card", "wallet", "bank"];

const assertType = (type: unknown) => {
    if (type !== undefined && type !== null && !ACCOUNT_TYPES.includes(type as string)) {
        throw new BadRequest(`type must be one of: ${ACCOUNT_TYPES.join(", ")}`);
    }
};

const assertBranch = async (restaurantId: string, branchId: string) => {
    const [branch] = await db.select({ id: branches.id }).from(branches)
        .where(and(eq(branches.id, branchId), eq(branches.restaurantId, restaurantId))).limit(1);
    if (!branch) throw new BadRequest("Branch not found or does not belong to your restaurant");
};

export const createFinancialAccount = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const { name, branchId, isActive, imageUrl, balance, in_POS, type } = req.body;

    if (!name || !restaurantId || !branchId) {
        throw new BadRequest("Missing required fields");
    }
    assertType(type);
    await assertBranch(restaurantId, branchId);
    const openingCents = toCents(balance || "0", "balance");
    
    let FinalImage = imageUrl;
    if (imageUrl && imageUrl.startsWith("data:image")) {
        FinalImage = await saveBase64Image(imageUrl, req, "financialAccounts");
    }

    const id = uuidv4();
    await db.transaction(async (tx) => {
        await tx.insert(FinancialAccounts).values({
            id,
            name,
            restaurantId,
            branchId,
            isActive: isActive ?? true,
            imageUrl: FinalImage,
            balance: "0.00",
            in_POS: in_POS ?? true,
            type
        });
        // الرصيد الافتتاحي يُسجل كحركة
        if (openingCents) {
            await postLedgerEntry(tx, {
                restaurantId, accountId: id, cents: openingCents, type: "opening_balance",
                note: "Opening balance", createdBy: req.user?.id,
            });
        }
    });

    SuccessResponse(res, { message: "Financial account created successfully", id });
}

export const updateFinancialAccount = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const { name, branchId, isActive, imageUrl, balance, in_POS, type } = req.body;
    const id = req.body.id || req.params.id;

    if (!id || !name || !branchId ) {
        throw new BadRequest("Missing required fields");
    }
    assertType(type);
    await assertBranch(restaurantId, branchId);
    
    let FinalImage = imageUrl;
    if (imageUrl && imageUrl.startsWith("data:image")) {
        FinalImage = await saveBase64Image(imageUrl, req, "financialAccounts");
    }

    await db.transaction(async (tx) => {
        const existing = (await lockAccounts(tx, restaurantId, [id])).get(id)!;

        // الرصيد يتغير بالحركات فقط. إرسال نفس الرصيد مقبول لأن فورم التعديل قد يرسله
        if (balance !== undefined && balance !== null && balance !== ""
            && toCents(balance, "balance") !== toCents(existing.balance ?? "0", "balance")) {
            throw new ConflictError("Balance can't be edited here. Use the balance adjustment with a reason", {
                reason: "BALANCE_READ_ONLY",
                balance: existing.balance ?? "0.00",
            });
        }

        const [pos] = await tx.select({ id: cashiers.id }).from(cashiers)
            .where(eq(cashiers.financialAccountId, id)).limit(1);
        if (pos && type !== undefined && type !== existing.type && type !== "cash") {
            throw new ConflictError("This is the cash account of a POS, so its type must be cash", {
                reason: "ACCOUNT_IN_USE",
            });
        }
        const [linked] = await tx.select({ id: cashierFinancialAccounts.cashierId }).from(cashierFinancialAccounts)
            .where(eq(cashierFinancialAccounts.financialAccountId, id)).limit(1);
        if (linked && (type === "cash" || type === null)) {
            throw new ConflictError("This account is linked to a POS, so its type must be card, wallet or bank", {
                reason: "ACCOUNT_IN_USE",
            });
        }
        if (branchId !== existing.branchId && (pos || linked || await hasMovements(tx, { accountId: id }))) {
            throw new ConflictError("This account is linked to a POS or has movements, so its branch can't change", {
                reason: "ACCOUNT_IN_USE",
            });
        }

        // الحقول غير المرسلة تبقى كما هي
        await tx.update(FinancialAccounts)
            .set({ name, branchId, isActive, imageUrl: FinalImage, in_POS, type })
            .where(eq(FinancialAccounts.id, id));
    });

    SuccessResponse(res, { message: "Financial account updated successfully", id });
}

export const updateFinancialAccountStatus = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const { id } = req.params;
    const { isActive } = req.body;

    if (isActive === undefined) {
        throw new BadRequest("Missing required field: isActive");
    }

    const financialAccount = await db.update(FinancialAccounts).set({
        isActive
    }).where(
        and(
            eq(FinancialAccounts.id, id),
            eq(FinancialAccounts.restaurantId, restaurantId)
        )
    );
    
    SuccessResponse(res, { message: "Status updated successfully", data: financialAccount });
}


export const getAllFinancialAccounts = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const financialAccounts = await db
        .select({
            account: FinancialAccounts,
            branch: branches,
            restaurant: restaurants
        })
        .from(FinancialAccounts)
        .leftJoin(branches, eq(FinancialAccounts.branchId, branches.id))
        .leftJoin(restaurants, eq(FinancialAccounts.restaurantId, restaurants.id))
        .where(eq(FinancialAccounts.restaurantId, restaurantId));
        
    SuccessResponse(res, financialAccounts);
}

export const getFinancialAccount = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const { id } = req.params;
    
    const financialAccount = await db
        .select({
            account: FinancialAccounts,
            branch: branches,
            restaurant: restaurants
        })
        .from(FinancialAccounts)
        .leftJoin(branches, eq(FinancialAccounts.branchId, branches.id))
        .leftJoin(restaurants, eq(FinancialAccounts.restaurantId, restaurants.id))
        .where(
            and(
                eq(FinancialAccounts.id, id),
                eq(FinancialAccounts.restaurantId, restaurantId)
            )
        );
    
    SuccessResponse(res, financialAccount);
}
export const deleteFinancialAccount = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const { id } = req.params;
    
    // تم إضافة شرط and للتأكد من ملكية المطعم
    const financialAccount = await db.delete(FinancialAccounts).where(
        and(
            eq(FinancialAccounts.id, id),
            eq(FinancialAccounts.restaurantId, restaurantId)
        )
    );
    
    SuccessResponse(res, financialAccount);
}

export const selectbranch = async (req: Request, res: Response) => {
    const restaurantId = req.user?.restaurantId || req.user?.id; 
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    
    const branch = await db.select().from(branches).where(eq(branches.restaurantId, restaurantId));
    SuccessResponse(res, branch);
}