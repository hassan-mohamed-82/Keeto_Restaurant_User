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
        summary: "Summary", items: "Food items", offers: "Offers", title: "Comparison report",
        branch: "Branch", allBranches: "All branches", 
        metric: "Metric", difference: "Difference", percent: "Change %", 
        name: "Name", quantity: "Quantity", units: "Offer units", revenue: "Revenue",
        unattributed: "Offer orders whose offer could not be identified (not in offer revenue)",
        newUsers: "New customers", orders: "Orders", guestOrders: "Guest orders (no account)", grossRevenue: "Gross revenue",
        averageOrderGross: "Average gross per order", averageNewUserGross: "Average gross per new customer",
        offerOrders: "Orders with offers", offerUnits: "Offer units",
        offerRevenue: "Offer revenue", offerRevenueShare: "Offer revenue / gross revenue %", totalDiscount: "Total discounts",
        sunday: "Sunday", monday: "Monday", tuesday: "Tuesday", wednesday: "Wednesday", thursday: "Thursday", friday: "Friday", saturday: "Saturday",
    },
    ar: {
        summary: "الملخص", items: "الأصناف", offers: "العروض", title: "تقرير المقارنة",
        branch: "الفرع", allBranches: "كل الفروع", 
        metric: "المؤشر", difference: "الفرق", percent: "نسبة التغير %", 
        name: "الاسم", quantity: "الكمية", units: "وحدات العروض", revenue: "الإيرادات",
        unattributed: "طلبات عروض لم يمكن تحديد العرض فيها (غير محسوبة في إيرادات العروض)",
        newUsers: "العملاء الجدد", orders: "عدد الطلبات", guestOrders: "طلبات بدون حساب", grossRevenue: "الإيرادات العامة",
        averageOrderGross: "متوسط إيراد الطلب", averageNewUserGross: "متوسط إيراد العميل الجديد",
        offerOrders: "طلبات بها عروض", offerUnits: "وحدات العروض",
        offerRevenue: "إيرادات العروض", offerRevenueShare: "نسبة إيرادات العروض من الإيرادات العامة %", totalDiscount: "إجمالي الخصومات",
        sunday: "الأحد", monday: "الاثنين", tuesday: "الثلاثاء", wednesday: "الأربعاء", thursday: "الخميس", friday: "الجمعة", saturday: "السبت",
    },
};

const METRICS: [keyof CompareSummary, string][] = [
    ["newUsers", INTEGER], ["orders", INTEGER], ["guestOrders", INTEGER],
    ["grossRevenue", MONEY], ["averageOrderGross", MONEY], ["averageNewUserGross", MONEY],
    ["offerOrders", INTEGER], ["offerUnits", INTEGER], ["offerRevenue", MONEY], ["offerRevenueShare", PERCENT], ["totalDiscount", MONEY],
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
    // Column title of a day: "السبت 2026-12-19"
    const [first, second] = [report.startDate, report.endDate].map((d) => `${t[d.weekday]} ${d.date}`);
    const label = (row: { name: string; nameAr: string | null }) => (rtl ? row.nameAr || row.name : row.name);

    const sheet = workbook.addWorksheet(t.summary, { views: [{ rightToLeft: rtl }] });
    sheet.columns = [{ width: 46 }, { width: 24 }, { width: 24 }, { width: 16 }, { width: 14 }];
    sheet.addRow([`${t.title} - ${report.restaurant.name}`]).font = { bold: true, size: 16 };
    sheet.addRow([t.branch, report.branch?.name ?? t.allBranches]);
    sheet.addRow([]);
    styleHeader(sheet.addRow([t.metric, first, second, t.difference, t.percent]));
    for (const [key, format] of METRICS) {
        const row = sheet.addRow([
            t[key], Number(report.startDate.summary[key]), Number(report.endDate.summary[key]),
            report.changes[key].difference, report.changes[key].percent ?? "—",
        ]);
        [2, 3, 4].forEach((i) => { row.getCell(i).numFmt = format; });
        row.getCell(5).numFmt = PERCENT;
    }
    const missing = [report.startDate.unattributedOfferOrders, report.endDate.unattributedOfferOrders];
    if (missing.some(Boolean)) {
        sheet.addRow([]);
        sheet.addRow([t.unattributed, ...missing]).getCell(1).alignment = { wrapText: true };
    }

    const compared = (quantity: string) => [
        { header: t.name, width: 36 },
        { header: `${quantity} - ${first}`, width: 22, format: INTEGER },
        { header: `${quantity} - ${second}`, width: 22, format: INTEGER },
        { header: `${t.revenue} - ${first}`, width: 22, format: MONEY },
        { header: `${t.revenue} - ${second}`, width: 22, format: MONEY },
        { header: t.percent, width: 16, format: PERCENT },
    ];
    addTable(workbook, t.items, rtl, compared(t.quantity), report.items.map((i) => [
        label(i), i.startDate.quantity, i.endDate.quantity, Number(i.startDate.revenue), Number(i.endDate.revenue), i.change.revenue.percent ?? "—",
    ]));
    addTable(workbook, t.offers, rtl, compared(t.units), report.offers.map((o) => [
        label(o), o.startDate.units, o.endDate.units, Number(o.startDate.revenue), Number(o.endDate.revenue), o.change.revenue.percent ?? "—",
    ]));

    return Buffer.from(await workbook.xlsx.writeBuffer());
};
