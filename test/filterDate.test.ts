import test from "node:test";
import assert from "node:assert/strict";
import { cairoDayEdge, filterDateString, parseFilterDate } from "../src/utils/filterDate";
import { restaurantAppDownloadsQuerySchema } from "../src/validation/admin/appDownloads";
import { transactionsQuerySchema } from "../src/validation/admin/financialLedger";
import { pointsReportQuerySchema } from "../src/validation/admin/report";

const iso = (...args: Parameters<typeof parseFilterDate>) => parseFilterDate(...args).toISOString();

test("date only covers the whole Cairo day", () => {
    assert.equal(iso("2026-12-23", "start"), "2026-12-22T22:00:00.000Z");
    assert.equal(iso("2026-12-23", "end"), "2026-12-23T21:59:59.999Z");
    assert.equal(iso("2026-07-01", "start"), "2026-06-30T21:00:00.000Z"); // summer time
    assert.equal(iso("2026-07-01", "end"), "2026-07-01T20:59:59.999Z");
});

test("date with time is that Cairo time", () => {
    assert.equal(iso("2026-12-23T10:00", "start"), "2026-12-23T08:00:00.000Z");
    assert.equal(iso("2026-12-23T10:00", "end"), "2026-12-23T08:00:59.999Z");
    assert.equal(iso("2026-12-23T10:00:30", "end"), "2026-12-23T08:00:30.000Z");
    assert.equal(iso("2026-07-01T10:00", "start"), "2026-07-01T07:00:00.000Z");
});

test("explicit offset and separate time still work", () => {
    assert.equal(iso("2026-12-23T10:00:00Z", "end"), "2026-12-23T10:00:00.000Z");
    assert.equal(iso("2026-12-23T10:00+02:00", "start"), "2026-12-23T08:00:00.000Z");
    assert.equal(iso("2026-12-23", "end", "22:30"), "2026-12-23T20:30:59.999Z");
});

test("invalid values are rejected", () => {
    for (const bad of ["abc", "2026-02-30", "2026-13-01T10:00", "2026-12-23T25:00", "2026-12-23T10:75", "23/12/2026", "2026-12-23T"]) {
        assert.throws(() => parseFilterDate(bad, "start"), /format is invalid/, bad);
        assert.equal(filterDateString.safeParse(bad).success, false, bad);
    }
});

test("query validators accept both formats", () => {
    for (const startDate of ["2026-12-23", "2026-12-23T10:00"]) {
        assert.ok(transactionsQuerySchema.safeParse({ startDate }).success);
        assert.ok(pointsReportQuerySchema.safeParse({ startDate }).success);
    }
    const range = restaurantAppDownloadsQuerySchema.parse({ from: "2026-12-23T10:00", to: "2026-12-24" });
    assert.deepEqual([range.from, range.to], ["2026-12-23", "2026-12-24"]);
    assert.equal(restaurantAppDownloadsQuerySchema.parse({ from: "" }).from, undefined);
});

test("cairoDayEdge", () => {
    const late = new Date("2026-12-22T22:30:00Z"); // 00:30 on the 23rd in Cairo
    assert.equal(cairoDayEdge(late, "start").toISOString(), "2026-12-22T22:00:00.000Z");
    assert.equal(cairoDayEdge(late, "end").toISOString(), "2026-12-23T21:59:59.999Z");
});
