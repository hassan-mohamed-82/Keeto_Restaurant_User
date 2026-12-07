// src/helpers/branchModules.helper.ts
// Branch service modules: which of delivery / takeaway / dine_in a branch offers.
import { BadRequest } from "../Errors/BadRequest";
import { BRANCH_MODULES, type BranchModule } from "../models/schema";

const ALIASES: Record<string, BranchModule> = {
    delivery: "delivery",
    takeaway: "takeaway",
    take_away: "takeaway",
    "take-away": "takeaway",
    dine_in: "dine_in",
    "dine-in": "dine_in",
    dine: "dine_in",
};

/**
 * Parses `modules` from a request body.
 *   - undefined / null / "" / "all" / ["all"] → all modules
 *   - ["delivery", "takeaway"] / "delivery,takeaway" / '["delivery"]' → those modules (deduped, fixed order)
 * Throws BadRequest on an unknown module or an empty array.
 */
export const parseBranchModules = (input: unknown): BranchModule[] => {
    if (input === undefined || input === null || input === "") return [...BRANCH_MODULES];

    let list: unknown = input;
    if (typeof list === "string") {
        const trimmed = list.trim();
        if (trimmed.startsWith("[")) {
            try {
                list = JSON.parse(trimmed);
            } catch {
                throw new BadRequest("modules must be an array of: delivery, takeaway, dine_in (or \"all\")");
            }
        } else {
            list = trimmed.split(",");
        }
    }
    if (!Array.isArray(list)) {
        throw new BadRequest("modules must be an array of: delivery, takeaway, dine_in (or \"all\")");
    }

    const values = list.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
    if (values.length === 0) throw new BadRequest("Select at least one module: delivery, takeaway, dine_in");
    if (values.includes("all")) return [...BRANCH_MODULES];

    const picked = new Set<BranchModule>();
    for (const v of values) {
        const m = ALIASES[v];
        if (!m) throw new BadRequest(`Invalid module "${v}". Allowed: delivery, takeaway, dine_in, all`);
        picked.add(m);
    }
    return BRANCH_MODULES.filter((m) => picked.has(m));
};

/** Value stored in DB → array for API responses. NULL (old rows) = all modules. */
export const formatBranchModules = (stored: unknown): BranchModule[] => {
    let value = stored;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return [...BRANCH_MODULES];
        }
    }
    if (!Array.isArray(value)) return [...BRANCH_MODULES];
    const picked = BRANCH_MODULES.filter((m) => (value as unknown[]).includes(m));
    return picked.length > 0 ? picked : [...BRANCH_MODULES];
};
