import { Request, Response } from "express";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../../models/connection";
import {
    branches, BRANCH_MODULES, captainOrders, cashierFinancialAccounts, cashiers, FinancialAccounts, groupModules, posSessions, printers, shifts,
} from "../../models/schema";
import { NotFound } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { formatBranchModules } from "../../helpers/branchModules.helper";
import { findShiftForNow, presentShiftTimes } from "../../helpers/shiftTime.helper";
import { findClosedShiftIds } from "../../helpers/shiftClosing.helper";
import { parseJsonArray } from "../../helpers/localization.helper";
import { getCashier } from "../../middlewares/cashierAuth";

// GET /bootstrap — كل ما تحتاجه الشاشة قبل بدء الوردية وفتح الدرج
export const getBootstrap = async (_req: Request, res: Response) => {
    const { restaurantId, branchId } = getCashier(res);
    const now = new Date();

    const [[branch], posRows, platforms, shiftRows, captains, printerRows] = await Promise.all([
        db.select({ id: branches.id, name: branches.name, nameAr: branches.nameAr, nameFr: branches.nameFr, modules: branches.modules })
            .from(branches).where(eq(branches.id, branchId)).limit(1),
        db.select({ pos: cashiers, sessionId: posSessions.id }).from(cashiers)
            .leftJoin(posSessions, eq(posSessions.openCashierId, cashiers.id))
            .where(and(eq(cashiers.branchid, branchId), eq(cashiers.status, "active"), eq(cashiers.cashier_active, true)))
            .orderBy(asc(cashiers.name)),
        db.select().from(groupModules)
            .where(and(eq(groupModules.restaurantId, restaurantId), eq(groupModules.status, "active")))
            .orderBy(asc(groupModules.groupName)),
        db.select().from(shifts).where(and(eq(shifts.branchId, branchId), eq(shifts.status, "active"))).orderBy(asc(shifts.from)),
        db.select({ id: captainOrders.id, name: captainOrders.name, hallIds: captainOrders.hallIds }).from(captainOrders)
            .where(and(eq(captainOrders.branchId, branchId), eq(captainOrders.status, true))).orderBy(asc(captainOrders.name)),
        // طابعة بدون فرع = لكل فروع المطعم
        db.select({ id: printers.id, name: printers.name, type: printers.type, role: printers.role, ip: printers.ip, port: printers.port }).from(printers)
            .where(and(eq(printers.restaurantId, restaurantId), or(eq(printers.branchId, branchId), isNull(printers.branchId))))
            .orderBy(asc(printers.name)),
    ]);
    if (!branch) throw new NotFound("Branch not found");

    const links = posRows.length
        ? await db.select().from(cashierFinancialAccounts)
            .where(inArray(cashierFinancialAccounts.cashierId, posRows.map((r) => r.pos.id)))
            .orderBy(asc(cashierFinancialAccounts.createdAt), asc(cashierFinancialAccounts.financialAccountId))
        : [];
    const accountIds = [...new Set([...posRows.map((r) => r.pos.financialAccountId), ...links.map((l) => l.financialAccountId)])];
    // حساب موقوف (مثل الكاش المقفول) لا يظهر كطريقة دفع
    const accounts = accountIds.length
        ? await db.select().from(FinancialAccounts)
            .where(and(inArray(FinancialAccounts.id, accountIds), eq(FinancialAccounts.isActive, true)))
        : [];
    const usable = new Set(accounts.map((a) => a.id));
    const active = formatBranchModules(branch.modules);
    const { modules: _modules, ...branchInfo } = branch;

    const closedIds = await findClosedShiftIds(db, shiftRows, now);
    const currentShiftId = findShiftForNow(shiftRows.filter((s) => !closedIds.has(s.id)), now)?.shift.id;
    return SuccessResponse(res, {
        message: "Bootstrap fetched successfully",
        data: {
            branch: { ...branchInfo, timezone: "Africa/Cairo" },
            settings: { orderTypes: Object.fromEntries(BRANCH_MODULES.map((m) => [m, { enabled: active.includes(m) }])) },
            cashPoints: posRows.map(({ pos, sessionId }) => ({
                id: pos.id,
                name: pos.name,
                nameAr: pos.ar_name,
                financialAccountIds: [
                    pos.financialAccountId, ...links.filter((l) => l.cashierId === pos.id).map((l) => l.financialAccountId),
                ].filter((id) => usable.has(id)),
                inUse: !!sessionId,
            })),
            groupModules: active.includes("takeaway")
                ? platforms.map((g) => ({
                    id: g.id, groupName: g.groupName, icon: g.icon, percentageType: g.percentageType,
                    percentage: Number(g.percentage), due: g.due,
                }))
                : [],
            financialAccounts: accounts.map((a) => ({
                id: a.id, name: a.name, imageUrl: a.imageUrl, type: a.type, requiresReference: !!a.type && a.type !== "cash",
            })),
            // hallIds فارغة = كل الصالات
            captains: active.includes("dine_in") ? captains.map((c) => ({ ...c, hallIds: parseJsonArray(c.hallIds) })) : [],
            // التطبيق يتصل بها بنفسه؛ السيرفر لا يصل إلى شبكة المطعم
            printers: printerRows,
            shifts: shiftRows.map((s) => ({
                id: s.id, name: s.name, nameAr: s.nameAr, nameFr: s.nameFr,
                // canStart: يقدر يختارها الآن (ممكن أكثر من واحدة لو ورديتين متقاربتين)
                ...presentShiftTimes(s, now, closedIds.has(s.id)),
                // التي ستبدأ لو لم يرسل shiftId (واحدة على الأكثر)
                isDefault: s.id === currentShiftId,
            })),
        },
    });
};
