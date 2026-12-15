import { fromCents, toCents } from "./money.helper";

export interface ReportBranch { id: string; name: string }
export interface ReportPos { id: string; name: string; status: string | null; branchId: string; financialAccountId: string }
export interface ReportAccount {
    id: string; name: string; branchId: string; type: string | null; isActive: boolean | null; balance: string | null;
}
/** Ledger rows of the period, already summed by the database. */
export interface ReportMovement {
    financialAccountId: string; cashierId: string | null; type: string; direction: "in" | "out"; total: string;
}

const sumOf = (movements: ReportMovement[]) => {
    const t = { opening: 0, in: 0, out: 0, transfersIn: 0, transfersOut: 0, adjustments: 0 };
    for (const m of movements) {
        const cents = Math.round(Number(m.total) * 100);
        const signed = m.direction === "in" ? cents : -cents;
        if (m.type === "opening_balance") t.opening += signed;
        else if (m.type === "adjustment") t.adjustments += signed;
        else if (m.type === "transfer_in") t.transfersIn += cents;
        else if (m.type === "transfer_out") t.transfersOut += cents;
        // إلغاء مصروف يقلل الخارج، وليس دخلاً جديداً
        else if (m.type === "expense_reversal") t.out -= signed;
        else if (m.direction === "in") t.in += cents;
        else t.out += cents;
    }
    return {
        opening: fromCents(t.opening),
        in: fromCents(t.in),
        out: fromCents(t.out),
        transfersIn: fromCents(t.transfersIn),
        transfersOut: fromCents(t.transfersOut),
        adjustments: fromCents(t.adjustments),
        net: fromCents(t.opening + t.in - t.out + t.transfersIn - t.transfersOut + t.adjustments),
    };
};

/** Balances of distinct accounts, so an account is never counted twice. */
const balancesOf = (accounts: ReportAccount[]) => {
    const sum = (match: (a: ReportAccount) => boolean) =>
        fromCents(accounts.filter(match).reduce((s, a) => s + toCents(a.balance ?? "0", "balance"), 0));
    return {
        cash: sum((a) => a.type === "cash"),
        nonCash: sum((a) => !!a.type && a.type !== "cash"),
        unclassified: sum((a) => !a.type),
        total: sum(() => true),
    };
};

/**
 * restaurant -> branch -> POS -> account.
 * Balances are the balances now; movements are those of the requested period.
 */
export const buildCashReport = (
    branches: ReportBranch[], posList: ReportPos[], accounts: ReportAccount[], movements: ReportMovement[]
) => {
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const drawerIds = new Set(posList.map((p) => p.financialAccountId));
    const cashOnly = (list: ReportMovement[]) => list.filter((m) => byId.get(m.financialAccountId)?.type === "cash");
    const accountJson = (a: ReportAccount) => ({
        id: a.id, name: a.name, type: a.type, isActive: a.isActive === true, balance: a.balance ?? "0.00",
    });

    const posJson = (p: ReportPos) => {
        const drawer = byId.get(p.financialAccountId);
        const isShared = posList.some((o) => o.id !== p.id && o.financialAccountId === p.financialAccountId);
        const own = movements.filter((m) => m.cashierId === p.id);
        const otherIds = [...new Set(own.map((m) => m.financialAccountId))]
            .filter((id) => id !== p.financialAccountId && byId.has(id));

        return {
            id: p.id,
            name: p.name,
            status: p.status,
            cash: drawer ? {
                accountId: drawer.id,
                accountName: drawer.name,
                cash_enabled: drawer.isActive === true,
                // حساب مشترك بين أكثر من POS: الرصيد لا يخص POS واحد
                isShared,
                balance: isShared ? null : drawer.balance ?? "0.00",
                // درج خاص: كل حركاته تخص هذا الـ POS
                movements: sumOf((isShared ? own : movements).filter((m) => m.financialAccountId === drawer.id)),
            } : null,
            otherAccounts: otherIds.map((id) => ({
                id, name: byId.get(id)!.name, type: byId.get(id)!.type,
                movements: sumOf(own.filter((m) => m.financialAccountId === id)),
            })),
        };
    };

    const movementsOf = (list: ReportAccount[]) => {
        const ids = new Set(list.map((a) => a.id));
        return movements.filter((m) => ids.has(m.financialAccountId));
    };

    const shownBranches = new Set(branches.map((b) => b.id));
    const shownAccounts = accounts.filter((a) => shownBranches.has(a.branchId));
    return {
        balances: balancesOf(shownAccounts),
        cashMovements: sumOf(cashOnly(movementsOf(shownAccounts))),
        branches: branches.map((branch) => {
            const branchAccounts = accounts.filter((a) => a.branchId === branch.id);
            return {
                id: branch.id,
                name: branch.name,
                balances: balancesOf(branchAccounts),
                cashMovements: sumOf(cashOnly(movementsOf(branchAccounts))),
                pos: posList.filter((p) => p.branchId === branch.id).map(posJson),
                // خزنة الفرع، ماكينة الفيزا، المحافظ ...
                branchAccounts: branchAccounts.filter((a) => !drawerIds.has(a.id)).map((a) => ({
                    ...accountJson(a),
                    movements: sumOf(movementsOf([a])),
                })),
            };
        }),
    };
};
