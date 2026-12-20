// Run: npx tsx test/weightRequestClosure.test.ts
import assert from "node:assert/strict";
import { buildClosures, isClosedForBranch, isClosedForScope, mergeUnavailableBranches, pickClosedRows, SERVICE_MODULES, type ClosureModule, type ClosureRow } from "../src/helpers/weightRequestClosure.rules";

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

// One unavailableBranches list, told apart by reason
assert.equal(mergeUnavailableBranches(null, c.get("meat")), null);
assert.deepEqual(mergeUnavailableBranches([branch("B")], undefined)!.map((b) => [b.id, b.reason]), [["B", "unavailable"]]);
assert.deepEqual(mergeUnavailableBranches([branch("B")], c.get("meat"))!.map((b) => [b.id, b.reason]), [["A", "weight_request_closed"], ["B", "unavailable"]]);

// Cart rows
c = buildClosures(foods, [...row("A", { foodId: "meat" })], active);
const requests = new Map<string, string | null>([["reqA", "A"], ["reqB", "B"], ["reqNull", null]]);
const blocked = (r: object, target?: string) =>
    pickClosedRows([{ foodId: "meat", branchId: "A", ...r }], c, requests, target).length === 1;
assert.equal(blocked({}), true);
assert.equal(blocked({}, "B"), false); // the requested branch wins over the stored one
assert.equal(blocked({ branchId: "B" }, "A"), true);
assert.equal(blocked({ offerId: "offer" }), false);
assert.equal(blocked({ foodId: "fish" }), false);
assert.equal(blocked({ isUnavailable: true }), false);
assert.equal(blocked({ weightRequestId: "reqA" }), false); // already received by this branch
assert.equal(blocked({ weightRequestId: "reqB" }, "A"), true); // accepted by another branch
assert.equal(blocked({ weightRequestId: "reqNull" }), true);

// Closed for delivery only
c = buildClosures(foods, [one("A", { foodId: "meat" }, "delivery"), one("A", { subcategoryId: "grill" }, "delivery")], active);
assert.equal(isClosedForBranch(c.get("meat"), "A", "delivery"), true);
assert.equal(isClosedForBranch(c.get("meat"), "A", "takeaway"), false);
assert.equal(isClosedForBranch(c.get("meat"), "A"), false); // no module sent: only when all modules are closed
assert.equal(isClosedForBranch(c.get("meat"), null, "delivery"), false); // branch B is open
assert.deepEqual(mergeUnavailableBranches([], c.get("meat"))!.map((b) => b.serviceModules), [["delivery"]]);
assert.deepEqual(mergeUnavailableBranches([], c.get("meat"), "takeaway"), []);
assert.equal(isClosedForScope(c.get("meat"), ["A"], ["delivery"]), true);
assert.equal(isClosedForScope(c.get("meat"), ["A", "B"], ["delivery"]), false);
assert.equal(isClosedForScope(c.get("meat"), ["A"], ["delivery", "takeaway"]), false);
assert.equal(isClosedForScope(undefined, [], []), false);
const blockedFor = (r: object, module?: string) =>
    pickClosedRows([{ foodId: "meat", branchId: "A", ...r }], c, requests, "A", module).length === 1;
assert.equal(blockedFor({ serviceModule: "delivery" }), true);
assert.equal(blockedFor({ serviceModule: "takeaway" }), false);
assert.equal(blockedFor({ serviceModule: "delivery" }, "takeaway"), false); // the requested module wins
assert.equal(blockedFor({ serviceModule: "delivery", weightRequestId: "reqA" }, "delivery"), false); // in flight
assert.equal(blockedFor({ serviceModule: "takeaway", weightRequestId: "reqA" }, "delivery"), true); // weighed for takeaway, not delivery

console.log("✓ weight request closure rules passed");
