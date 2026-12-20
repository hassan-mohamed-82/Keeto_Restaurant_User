// Run: npx tsx test/weightRequestClosure.test.ts
import assert from "node:assert/strict";
import { buildClosures, isClosedForBranch, isClosedForScope, closedBranchesFor, describeUnavailableBranches, pickAutoAcceptedRows, SERVICE_MODULES, type ClosureModule, type ClosureRow } from "../src/helpers/weightRequestClosure.rules";

const branch = (id: string) => ({ id, name: id, nameAr: null, nameFr: null });
const active = new Map([["rest", ["A", "B"]]]);
const foods = [
    { id: "meat", foodId: "meat", subcategoryId: "grill", restaurantId: "rest" },
    { id: "fish", foodId: "fish", subcategoryId: "sea", restaurantId: "rest" },
    { id: "nuts", foodId: "nuts", subcategoryId: null, restaurantId: "rest" },
];
type Target = { foodId?: string; subcategoryId?: string };
const one = (b: string, t: Target, serviceModule: ClosureModule): ClosureRow => ({
    serviceModule,
    foodId: t.foodId ?? null, subcategoryId: t.subcategoryId ?? null, branch: branch(b),
});
const row = (b: string, t: Target) => SERVICE_MODULES.map((m) => one(b, t, m)); // all modules

// Closing one food in one branch affects neither other branches nor other foods
let c = buildClosures(foods, [...row("A", { foodId: "meat" })], active);
assert.equal(isClosedForBranch(c.get("meat"), "A"), true);
assert.equal(isClosedForBranch(c.get("meat"), "B"), false);
assert.equal(isClosedForBranch(c.get("meat"), null), false);
assert.equal(c.has("fish"), false);
assert.equal(c.has("nuts"), false); // a food without a subcategory must not match rows whose subcategory is null

// Subcategory closes its foods; food row + subcategory row of two branches = closed everywhere
c = buildClosures(foods, [...row("A", { subcategoryId: "grill" }), ...row("A", { foodId: "meat" }), ...row("B", { foodId: "meat" })], active);
assert.deepEqual(c.get("meat")!.closedBranches.map((b) => b.id), ["A", "B"]);
assert.equal(isClosedForBranch(c.get("meat"), null), true);

// The switch never makes a food unavailable
assert.equal(describeUnavailableBranches(null), null);
assert.deepEqual(describeUnavailableBranches([branch("B")]), [{ ...branch("B"), reason: "unavailable", serviceModules: [...SERVICE_MODULES] }]);

// Cart rows ordered directly, without weighing
c = buildClosures(foods, [...row("A", { foodId: "meat" })], active);
const auto = (r: object, target?: string, module?: string) =>
    pickAutoAcceptedRows([{ foodId: "meat", branchId: "A", ...r }], c, target, module).length === 1;
assert.equal(auto({}), true);
assert.equal(auto({}, "B"), false); // the requested branch wins over the stored one
assert.equal(auto({ branchId: "B" }, "A"), true);
assert.equal(auto({ offerId: "offer" }), false);
assert.equal(auto({ foodId: "fish" }), false);
assert.equal(auto({ foodId: null }), false);
assert.equal(auto({ weightRequestId: "req" }), false); // already inside a weight request: stays in it
assert.equal(auto({ addedBy: "restaurant" }), false);

// Closed for delivery only
c = buildClosures(foods, [one("A", { foodId: "meat" }, "delivery"), one("A", { subcategoryId: "grill" }, "delivery")], active);
assert.equal(isClosedForBranch(c.get("meat"), "A", "delivery"), true);
assert.equal(isClosedForBranch(c.get("meat"), "A", "takeaway"), false);
assert.equal(isClosedForBranch(c.get("meat"), "A"), false); // no module sent: only when all modules are closed
assert.equal(isClosedForBranch(c.get("meat"), null, "delivery"), false); // branch B is open
assert.deepEqual(closedBranchesFor(c.get("meat")).map((b) => b.serviceModules), [["delivery"]]);
assert.deepEqual(closedBranchesFor(c.get("meat"), "takeaway"), []);
assert.equal(isClosedForScope(c.get("meat"), ["A"], ["delivery"]), true);
assert.equal(isClosedForScope(c.get("meat"), ["A", "B"], ["delivery"]), false);
assert.equal(isClosedForScope(c.get("meat"), ["A"], ["delivery", "takeaway"]), false);
assert.equal(isClosedForScope(undefined, [], []), false);
assert.equal(auto({ serviceModule: "delivery" }), true);
assert.equal(auto({ serviceModule: "takeaway" }), false);
assert.equal(auto({ serviceModule: "delivery" }, "A", "takeaway"), false); // the requested module wins
assert.equal(auto({}), false); // no module known: only when all modules are closed

console.log("✓ weight request closure rules passed");
