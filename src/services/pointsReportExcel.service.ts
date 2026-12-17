import * as ExcelJS from "exceljs";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import type { PointsSummary } from "../helpers/pointsReport.helper";
import type {
    PointsCustomerRow, PointsDailyRow, PointsProductRow, PointsRequestCounts, PointsTransactionRow,
} from "../controllers/admin/pointsReport";

dayjs.extend(utc);
dayjs.extend(timezone);
const TIMEZONE = "Africa/Cairo";
const HEADER_COLOR = "FF1F4E78";
const MONEY = "#,##0.00";
const INTEGER = "#,##0";

export interface PointsReportFile {
    restaurantName: string;
    branchName: string | null;
    period: { startDate: string | null; endDate: string | null };
    summary: PointsSummary & { redeemRequests: PointsRequestCounts };
    customers: PointsCustomerRow[];
    products: PointsProductRow[];
    daily: PointsDailyRow[];
    transactions: PointsTransactionRow[];
}

interface Column<T> { header: string; width: number; format?: string; value: (row: T) => ExcelJS.CellValue }

const num = (value: string | number | null | undefined) => (value === null || value === undefined ? null : Number(value));
const localTime = (date: Date | null) => (date ? dayjs(date).tz(TIMEZONE).format("YYYY-MM-DD HH:mm") : null);
const yesNo = (value: boolean) => (value ? "Yes" : "No");

const styleHeader = (row: ExcelJS.Row) => row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_COLOR } };
    cell.alignment = { vertical: "middle", wrapText: true };
});

const addTable = <T>(workbook: ExcelJS.Workbook, name: string, columns: Column<T>[], rows: T[]) => {
    const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    sheet.columns = columns.map((c) => ({ header: c.header, width: c.width, style: c.format ? { numFmt: c.format } : {} }));
    for (const row of rows) sheet.addRow(columns.map((c) => c.value(row)));
    styleHeader(sheet.getRow(1));
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
};

const addSummary = (workbook: ExcelJS.Workbook, report: PointsReportFile) => {
    const sheet = workbook.addWorksheet("Summary");
    sheet.columns = [{ width: 46 }, { width: 24 }];
    const { points, cost, customers, orders, redeemRequests } = report.summary;

    sheet.addRow([`Points report - ${report.restaurantName}`]).font = { bold: true, size: 16 };
    sheet.addRow(["Branch", report.branchName ?? "All branches"]);
    sheet.addRow(["From", report.period.startDate ?? "Beginning"]);
    sheet.addRow(["To", report.period.endDate ?? "Now"]);
    sheet.addRow(["Generated at", localTime(new Date())]);

    const section = (title: string, rows: [string, string | number | null, string][]) => {
        sheet.addRow([]);
        styleHeader(sheet.addRow([title, ""]));
        for (const [label, value, format] of rows) {
            const cell = sheet.addRow([label, value ?? "N/A"]).getCell(2);
            cell.alignment = { horizontal: "right" };
            cell.numFmt = format;
        }
    };
    section("Points", [
        ["Earned", points.earned, INTEGER],
        ["Redeemed", points.redeemed, INTEGER],
        ["Manual adjustments", points.adjusted, INTEGER],
        ["Net change", points.netChange, INTEGER],
        ["Redemption rate %", points.redemptionRate, MONEY],
        ["Customers' balance now", points.outstandingBalance, INTEGER],
    ]);
    section("Cost (estimated, current menu prices)", [
        ["Average value of one point", num(cost.averagePointValue), "0.0000"],
        ["Cost of redeemed meals", num(cost.redeemedCost), MONEY],
        ["Cost if all balances are redeemed", num(cost.outstandingCost), MONEY],
        ["Revenue of orders that earned points", num(cost.earningOrdersRevenue), MONEY],
        ["Redeemed cost / revenue %", cost.costToRevenueRate, MONEY],
    ]);
    section("Customers and orders", [
        ["Customers with points now", customers.withBalance, INTEGER],
        ["Customers who earned", customers.earned, INTEGER],
        ["Customers who redeemed", customers.redeemed, INTEGER],
        ["Orders that earned points", orders.earningOrders, INTEGER],
        ["Redemptions", orders.redemptions, INTEGER],
        ["Redemptions cancelled after deduction", orders.voidedRedemptions, INTEGER],
        ["Points of cancelled redemptions", orders.voidedPoints, INTEGER],
        ["Redemptions with unknown product", orders.unpricedRedemptions, INTEGER],
    ]);
    if (redeemRequests) {
        section("Redeem codes", [
            ["Generated", redeemRequests.total, INTEGER],
            ["Used", redeemRequests.used, INTEGER],
            ["Pending", redeemRequests.pending, INTEGER],
            ["Expired", redeemRequests.expired, INTEGER],
            ["Rejected", redeemRequests.cancelled, INTEGER],
        ]);
    }
};

export const buildPointsReportWorkbook = async (report: PointsReportFile): Promise<Buffer> => {
    const workbook = new ExcelJS.Workbook();
    addSummary(workbook, report);

    addTable<PointsCustomerRow>(workbook, "Customers", [
        { header: "Customer", width: 28, value: (r) => r.name },
        { header: "Phone", width: 18, value: (r) => r.phone },
        { header: "Email", width: 30, value: (r) => r.email },
        { header: "Total orders", width: 13, format: INTEGER, value: (r) => r.totalOrders },
        { header: "Balance now", width: 13, format: INTEGER, value: (r) => r.balance },
        { header: "Balance cost", width: 13, format: MONEY, value: (r) => num(r.balanceCost) },
        { header: "Earned", width: 12, format: INTEGER, value: (r) => r.earned },
        { header: "Redeemed", width: 12, format: INTEGER, value: (r) => r.redeemed },
        { header: "Adjusted", width: 12, format: INTEGER, value: (r) => r.adjusted },
        { header: "Redemptions", width: 13, format: INTEGER, value: (r) => r.redemptions },
        { header: "Redeemed cost", width: 14, format: MONEY, value: (r) => num(r.redeemedCost) },
        { header: "Last activity", width: 18, value: (r) => localTime(r.lastActivityAt) },
    ], report.customers);

    addTable<PointsProductRow>(workbook, "Products", [
        { header: "Product", width: 30, value: (r) => r.name },
        { header: "Product (Arabic)", width: 30, value: (r) => r.nameAr },
        { header: "Price", width: 12, format: MONEY, value: (r) => num(r.price) },
        { header: "Points earned per item", width: 14, format: INTEGER, value: (r) => r.pointsEarnedPerItem },
        { header: "Points to redeem", width: 14, format: INTEGER, value: (r) => r.pointsRequired },
        { header: "Value of one point", width: 14, format: "0.0000", value: (r) => num(r.pointValue) },
        { header: "Redeemable now", width: 14, value: (r) => yesNo(r.isRedeemable) },
        { header: "Times redeemed", width: 14, format: INTEGER, value: (r) => r.timesRedeemed },
        { header: "Points spent", width: 13, format: INTEGER, value: (r) => r.pointsSpent },
        { header: "Redeemed cost", width: 14, format: MONEY, value: (r) => num(r.redeemedCost) },
    ], report.products);

    addTable<PointsDailyRow>(workbook, "Daily", [
        { header: "Date", width: 14, value: (r) => r.date },
        { header: "Earned", width: 12, format: INTEGER, value: (r) => r.earned },
        { header: "Redeemed", width: 12, format: INTEGER, value: (r) => r.redeemed },
        { header: "Adjusted", width: 12, format: INTEGER, value: (r) => r.adjusted },
    ], report.daily);

    addTable<PointsTransactionRow>(workbook, "Transactions", [
        { header: "Date", width: 18, value: (r) => localTime(r.createdAt) },
        { header: "Customer", width: 28, value: (r) => r.customer.name },
        { header: "Phone", width: 18, value: (r) => r.customer.phone },
        { header: "Type", width: 15, value: (r) => r.type },
        { header: "Change", width: 11, format: INTEGER, value: (r) => r.change },
        { header: "Balance before", width: 13, format: INTEGER, value: (r) => r.balanceBefore },
        { header: "Balance after", width: 13, format: INTEGER, value: (r) => r.balanceAfter },
        { header: "Order", width: 22, value: (r) => r.order?.orderNumber ?? null },
        { header: "Branch", width: 22, value: (r) => r.branch?.name ?? null },
        { header: "Redeemed product", width: 28, value: (r) => r.redemption?.product?.name ?? null },
        { header: "Redeemed cost", width: 14, format: MONEY, value: (r) => num(r.redemption?.cost) },
        { header: "Cancelled redemption", width: 14, value: (r) => (r.redemption ? yesNo(r.redemption.isVoided) : null) },
        { header: "Note", width: 50, value: (r) => r.note },
    ], report.transactions);

    return Buffer.from(await workbook.xlsx.writeBuffer());
};
