import * as ExcelJS from "exceljs";
import type { CompareReport } from "../controllers/admin/compareReport";
import type { CompareSummary } from "../helpers/compareReport.helper";

type Lang = "ar" | "en";
type Cell = string | number | null;

const HEADER_COLOR = "FF1F4E78";
const MONEY = "#,##0.00";
const INTEGER = "#,##0";
const PERCENT = '0.00"%"';

const TEXT = {
    en: {
        summary: "Summary", daily: "Daily", items: "Food items", offers: "Offers", title: "Comparison report",
        branch: "Branch", allBranches: "All branches", current: "Current period", previous: "Compared period",
        metric: "Metric", difference: "Difference", percent: "Change %", day: "Day", period: "Period",
        name: "Name", quantity: "Quantity", units: "Offer units", revenue: "Revenue",
        unattributed: "Offer orders whose offer could not be identified (not in offer revenue)",
        users: "Customers", orders: "Orders", guestOrders: "Guest orders (no account)", grossRevenue: "Gross revenue",
        averageOrderGross: "Average gross per order", averageUserGross: "Average gross per customer",
        averageDailyGross: "Average gross per day", offerOrders: "Orders with offers", offerUnits: "Offer units",
        offerRevenue: "Offer revenue", offerRevenueShare: "Offer revenue / gross revenue %",
        sunday: "Sunday", monday: "Monday", tuesday: "Tuesday", wednesday: "Wednesday", thursday: "Thursday", friday: "Friday", saturday: "Saturday",
    },
    ar: {
        summary: "الملخص", daily: "اليومي", items: "الأصناف", offers: "العروض", title: "تقرير المقارنة",
        branch: "الفرع", allBranches: "كل الفروع", current: "الفترة الحالية", previous: "فترة المقارنة",
        metric: "المؤشر", difference: "الفرق", percent: "نسبة التغير %", day: "اليوم", period: "الفترة",
        name: "الاسم", quantity: "الكمية", units: "وحدات العروض", revenue: "الإيرادات",
        unattributed: "طلبات عروض لم يمكن تحديد العرض فيها (غير محسوبة في إيرادات العروض)",
        users: "عدد العملاء", orders: "عدد الطلبات", guestOrders: "طلبات بدون حساب", grossRevenue: "الإيرادات العامة",
        averageOrderGross: "متوسط إيراد الطلب", averageUserGross: "متوسط إيراد العميل",
        averageDailyGross: "متوسط الإيراد اليومي", offerOrders: "طلبات بها عروض", offerUnits: "وحدات العروض",
        offerRevenue: "إيرادات العروض", offerRevenueShare: "نسبة إيرادات العروض من الإيرادات العامة %",
        sunday: "الأحد", monday: "الاثنين", tuesday: "الثلاثاء", wednesday: "الأربعاء", thursday: "الخميس", friday: "الجمعة", saturday: "السبت",
    },
};

const METRICS: [keyof CompareSummary, string][] = [
    ["users", INTEGER], ["orders", INTEGER], ["guestOrders", INTEGER],
    ["grossRevenue", MONEY], ["averageOrderGross", MONEY], ["averageUserGross", MONEY], ["averageDailyGross", MONEY],
    ["offerOrders", INTEGER], ["offerUnits", INTEGER], ["offerRevenue", MONEY], ["offerRevenueShare", PERCENT],
];

const styleHeader = (row: ExcelJS.Row) => row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_COLOR } };
    cell.alignment = { vertical: "middle", wrapText: true };
});

const addTable = (
    workbook: ExcelJS.Workbook, name: string, rtl: boolean,
    columns: { header: string; width: number; format?: string }[], rows: Cell[][],
) => {
    const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1, rightToLeft: rtl }] });
    sheet.columns = columns.map((c) => ({ header: c.header, width: c.width, style: c.format ? { numFmt: c.format } : {} }));
    sheet.addRows(rows);
    styleHeader(sheet.getRow(1));
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
};

export const buildCompareReportWorkbook = async (report: CompareReport, lang: Lang) => {
    const t = TEXT[lang];
    const rtl = lang === "ar";
    const workbook = new ExcelJS.Workbook();
    const range = (p: { startDate: string; endDate: string }) => `${p.startDate} → ${p.endDate}`;
    const label = (row: { name: string; nameAr: string | null }) => (rtl ? row.nameAr || row.name : row.name);

    const sheet = workbook.addWorksheet(t.summary, { views: [{ rightToLeft: rtl }] });
    sheet.columns = [{ width: 46 }, { width: 24 }, { width: 24 }, { width: 16 }, { width: 14 }];
    sheet.addRow([`${t.title} - ${report.restaurant.name}`]).font = { bold: true, size: 16 };
    sheet.addRow([t.branch, report.branch?.name ?? t.allBranches]);
    sheet.addRow([t.current, range(report.current.period)]);
    sheet.addRow([t.previous, range(report.previous.period)]);
    sheet.addRow([]);
    styleHeader(sheet.addRow([t.metric, t.current, t.previous, t.difference, t.percent]));
    for (const [key, format] of METRICS) {
        const row = sheet.addRow([
            t[key], Number(report.current.summary[key]), Number(report.previous.summary[key]),
            report.changes[key].difference, report.changes[key].percent ?? "—",
        ]);
        [2, 3, 4].forEach((i) => { row.getCell(i).numFmt = format; });
        row.getCell(5).numFmt = PERCENT;
    }
    const { unattributedOfferOrders: missing } = report;
    if (missing.current || missing.previous) {
        sheet.addRow([]);
        sheet.addRow([t.unattributed, missing.current, missing.previous]).getCell(1).alignment = { wrapText: true };
    }

    const periods = [[t.current, report.current], [t.previous, report.previous]] as const;
    addTable(workbook, t.daily, rtl, [
        { header: t.period, width: 18 },
        { header: t.day, width: 14 },
        { header: t.users, width: 14, format: INTEGER },
        { header: t.orders, width: 14, format: INTEGER },
        { header: t.grossRevenue, width: 18, format: MONEY },
        { header: t.averageOrderGross, width: 20, format: MONEY },
        { header: t.offerUnits, width: 14, format: INTEGER },
        { header: t.offerRevenue, width: 18, format: MONEY },
        { header: t.offerRevenueShare, width: 22, format: PERCENT },
    ], periods.flatMap(([name, data]) => data.breakdown.map((d) => [
        name, t[d.key as keyof typeof t] ?? d.key, d.users, d.orders, Number(d.grossRevenue),
        Number(d.averageOrderGross), d.offerUnits, Number(d.offerRevenue), d.offerRevenueShare,
    ])));

    const compared = (quantity: string) => [
        { header: t.name, width: 36 },
        { header: `${quantity} - ${t.current}`, width: 22, format: INTEGER },
        { header: `${quantity} - ${t.previous}`, width: 22, format: INTEGER },
        { header: `${t.revenue} - ${t.current}`, width: 22, format: MONEY },
        { header: `${t.revenue} - ${t.previous}`, width: 22, format: MONEY },
        { header: t.percent, width: 16, format: PERCENT },
    ];
    addTable(workbook, t.items, rtl, compared(t.quantity), report.items.map((i) => [
        label(i), i.current.quantity, i.previous.quantity, Number(i.current.revenue), Number(i.previous.revenue), i.change.revenue.percent ?? "—",
    ]));
    addTable(workbook, t.offers, rtl, compared(t.units), report.offers.map((o) => [
        label(o), o.current.units, o.previous.units, Number(o.current.revenue), Number(o.previous.revenue), o.change.revenue.percent ?? "—",
    ]));

    return Buffer.from(await workbook.xlsx.writeBuffer());
};
