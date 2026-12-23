import { Request, Response } from "express";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../../models/connection";
import { branches, BRANCH_MODULES, type BranchModule } from "../../models/schema";
import { BadRequest, ConflictError, ForbiddenError, NotFound, UnauthorizedError } from "../../Errors";
import { SuccessResponse } from "../../utils/response";
import { formatBranchModules } from "../../helpers/branchModules.helper";

const NAMES: Record<BranchModule, string> = { dine_in: "Dine In", takeaway: "Takeaway", delivery: "Delivery" };

/** One branch: active | inactive. Several: also "mixed" when the branches differ. */
const present = (lists: BranchModule[][]) => BRANCH_MODULES.map((type) => {
    const activeBranches = lists.filter((l) => l.includes(type)).length;
    return {
        type,
        name: NAMES[type],
        status: activeBranches === 0 ? "inactive" : activeBranches === lists.length ? "active" : "mixed",
        activeBranches,
        totalBranches: lists.length,
    };
});

/** branchId undefined = every branch of the restaurant */
const getScope = (req: Request, branchId?: string) => {
    const restaurantId = req.user?.restaurantId || req.user?.id;
    if (!restaurantId) throw new UnauthorizedError("Unauthorized");
    // مستخدم مربوط بفرع يتحكم في فرعه فقط
    if (req.user?.type !== "owner" && req.user?.branchId && req.user.branchId !== branchId) {
        throw new ForbiddenError("You can only access resources in your branch");
    }
    return and(eq(branches.restaurantId, restaurantId), branchId ? eq(branches.id, branchId) : undefined);
};

// GET /modules?branchId=
export const getServiceModules = async (req: Request, res: Response) => {
    const rows = await db.select({ modules: branches.modules }).from(branches)
        .where(getScope(req, req.query.branchId as string | undefined));
    if (!rows.length) throw new NotFound("Branch not found");

    return SuccessResponse(res, {
        message: "Modules fetched successfully",
        data: present(rows.map((r) => formatBranchModules(r.modules))),
    });
};

// PUT /modules/:type  { branchId, status }  or  { allBranches: true, status }
export const updateServiceModule = async (req: Request, res: Response) => {
    const type = req.params.type as BranchModule;
    if (!BRANCH_MODULES.includes(type)) {
        throw new BadRequest(`type must be one of: ${BRANCH_MODULES.join(", ")}`);
    }
    const { branchId, status } = req.body;
    const scope = getScope(req, branchId);

    const lists = await db.transaction(async (tx) => {
        const rows = await tx.select({ id: branches.id, name: branches.name, modules: branches.modules })
            .from(branches).where(scope).orderBy(asc(branches.id)).for("update");
        if (!rows.length) throw new NotFound("Branch not found");

        const next = rows.map((r) => {
            const current = formatBranchModules(r.modules);
            return { ...r, current, modules: BRANCH_MODULES.filter((m) => (m === type ? status === "active" : current.includes(m))) };
        });
        // قائمة فارغة معناها "كل الموديولات" في formatBranchModules، ولا يتغير أي فرع لو واحد منهم مرفوض
        const blocked = next.filter((r) => r.modules.length === 0);
        if (blocked.length) {
            throw new ConflictError(`At least one module must stay active in: ${blocked.map((r) => r.name).join(", ")}`, {
                reason: "LAST_ACTIVE_MODULE", branches: blocked.map((r) => ({ id: r.id, name: r.name })),
            });
        }
        for (const r of next) {
            if (r.modules.length !== r.current.length) {
                await tx.update(branches).set({ modules: r.modules }).where(eq(branches.id, r.id));
            }
        }
        return next.map((r) => r.modules);
    });

    return SuccessResponse(res, { message: "Module updated successfully", data: present(lists) });
};
