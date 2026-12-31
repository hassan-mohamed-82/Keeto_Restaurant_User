import type { Response } from "express";
import { eq } from "drizzle-orm";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "dayjs/plugin/timezone";
import { db } from "../models/connection";
import { posSessions } from "../models/schema";
import { buildReportReceiptPDF, type ReportPaper, type ReportRow } from "../services/reportReceiptPdfService";
import { toCents, type DifferenceType } from "./money.helper";
import { printHeader, type PrintLine } from "./posOrder.helper";
import { loadNames, orderTypeName, texts } from "./posReceipt.helper";
import { buildPosReport, sumSessions, type PosReport, type ReportSession } from "./posReport.helper";
import type { buildDailyReport, buildShiftsReport } from "./posAdminReport.helper";

dayjs.extend(utc);
dayjs.extend(timezone);

/*
 * The reports as a receipt. One paper gives both the text lines of printJobs (English)
 * and the PDF in the design of the order receipt (Arabic unless lang=en).
 */

export type Translate = (ar: string, en: string) => string;
const english: Translate = (_ar, en) => en;

const at = (d: Date) => dayjs(d).tz("Africa/Cairo").format("YYYY-MM-DD HH:mm");
const row = (label: string, value: string | number, style?: ReportRow["style"]): ReportRow => ({ label, value: String(value), style });
const heading = (label: string): ReportRow => ({ label, style: "heading" });
const sub = (label: string): ReportRow => ({ label, style: "sub" });
const has = (amount: string) => toCents(amount, "amount") !== 0;

const differenceRow = (t: Translate, amount: string | null, type: DifferenceType | null, style?: ReportRow["style"]) => row(
    type === "over" ? t("زيادة في الكاش", "Cash over") : type === "shortage" ? t("عجز في الكاش", "Cash shortage") : t("فرق الكاش", "Cash difference"),
    amount ?? "-", style,
);

// ─── The cashier's reports ───────────────────────────────────────────────

const salesRows = (r: PosReport["totals"], t: Translate): ReportRow[] => [
    heading(t("المبيعات", "SALES")), row(t("عدد الطلبات", "Orders"), r.sales.count), row(t("الإجمالي", "Total"), r.sales.gross),
    ...(has(r.sales.refunded) ? [row(t("مرتجع", "Refunded"), `-${r.sales.refunded}`)] : []),
    row(t("الصافي", "Net"), r.sales.net, "total"),
    ...(has(r.sales.tax) ? [row(t("الضريبة", "Tax"), r.sales.tax)] : []),
    ...(has(r.sales.discounts) ? [row(t("كوبونات", "Coupons"), r.sales.discounts)] : []),
    ...(has(r.sales.serviceCharges) ? [row(t("رسوم الخدمة", "Service fees"), r.sales.serviceCharges)] : []),
    ...(has(r.sales.deliveryFees) ? [row(t("رسوم التوصيل", "Delivery fees"), r.sales.deliveryFees)] : []),
    ...r.byOrderType.map((o) => row(`${orderTypeName(o.orderType, t)} (${o.count})`, o.net)),
    ...r.byPlatform.map((p) => row(`${p.name} (${p.count})`, p.net)),
    heading(t("المدفوعات", "PAYMENTS")), ...r.byFinancialAccount.map((a) => row(a.name, a.net)),
    ...(has(r.sales.platformDue) ? [row(t("مستحق على المنصات", "Owed by platforms"), r.sales.platformDue)] : []),
    ...(r.uncollectedDelivery.orders ? [row(`${t("مع السائقين", "With drivers")} (${r.uncollectedDelivery.orders})`, r.uncollectedDelivery.amount)] : []),
    ...(r.openTables.count ? [row(`${t("طاولات مفتوحة", "Open tables")} (${r.openTables.count})`, r.openTables.amount)] : []),
    ...(r.voids.count ? [row(`${t("أصناف محذوفة", "Voids")} (${r.voids.count})`, r.voids.amount)] : []),
    ...(r.cancelled.count ? [row(`${t("طلبات ملغية", "Cancelled")} (${r.cancelled.count})`, r.cancelled.amount)] : []),
];

export type SessionCash = {
    opening: string; cashSales: string; deliveryCashCollected: string; cashIn: string; cashOut: string; refunds: string; other: string; expected: string | null;
};

/** X report while the session is open, Z report after it closes. */
export const sessionPaper = (s: ReportSession, totals: PosReport["totals"], cash: SessionCash, t: Translate): ReportPaper => ({
    title: `${s.status === "open" ? t("تقرير X", "X REPORT") : t("تقرير Z", "Z REPORT")}  ${s.number}`,
    subtitle: `${s.cashPointName}  ${s.cashierName}`,
    rows: [
        row(t("الفتح", "Opened"), at(s.openedAt)), ...(s.closedAt ? [row(t("القفل", "Closed"), at(s.closedAt))] : []),
        ...salesRows(totals, t),
        heading(t("درج الكاش", "CASH DRAWER")), row(t("كاش البداية", "Opening"), cash.opening), row(t("مبيعات كاش", "Cash sales"), cash.cashSales),
        ...(has(cash.deliveryCashCollected) ? [row(t("من السائقين", "From drivers"), cash.deliveryCashCollected)] : []),
        ...(has(cash.cashIn) ? [row(t("إيداع", "Cash in"), cash.cashIn)] : []), ...(has(cash.cashOut) ? [row(t("سحب", "Cash out"), `-${cash.cashOut}`)] : []),
        ...(has(cash.refunds) ? [row(t("مرتجعات", "Refunds"), `-${cash.refunds}`)] : []), ...(has(cash.other) ? [row(t("أخرى", "Other"), cash.other)] : []),
        row(t("المتوقع", "Expected"), cash.expected ?? "0.00"),
        ...(s.countedCash !== null ? [row(t("المعدود", "Counted"), s.countedCash), differenceRow(t, s.cashDifference, s.cashDifferenceType, "total")] : []),
    ],
});

type Difference = { cashDifference: string | null; cashDifferenceType: DifferenceType | null };
type CashierTotals = Difference & { name: string; expectedCash: string; countedCash: string | null; sales: string };
const notFinal = (t: Translate, open: number) => (open ? t(`غير نهائي - ${open} جلسات مفتوحة`, `NOT FINAL - ${open} open sessions`) : undefined);

export const dayPaper = (
    r: { date: string; shiftName?: string; totals: PosReport["totals"]; openSessions: number; byCashier: CashierTotals[]; total: Difference }, t: Translate,
): ReportPaper => ({
    title: `${t("تقرير اليوم", "Z REPORT")}  ${r.date}`, subtitle: r.shiftName, notice: notFinal(t, r.openSessions),
    rows: [
        ...salesRows(r.totals, t), heading(t("الكاشيرين", "CASHIERS")),
        ...r.byCashier.flatMap((c) => [
            sub(c.name), row(t("المبيعات", "Sales"), c.sales), row(t("الكاش المتوقع", "Expected cash"), c.expectedCash),
            row(t("المعدود", "Counted"), c.countedCash ?? "-"), differenceRow(t, c.cashDifference, c.cashDifferenceType),
        ]),
        differenceRow(t, r.total.cashDifference, r.total.cashDifferenceType, "total"),
    ],
});

export const shiftPaper = ({ sessions, totals }: PosReport, t: Translate): ReportPaper => {
    const sum = sumSessions(sessions);
    return {
        title: t("تقرير الوردية", "SHIFT REPORT"), subtitle: [sessions[0]?.shiftName, sessions[0]?.cashierName].filter(Boolean).join("  "),
        notice: notFinal(t, sum.openSessions),
        rows: [
            ...salesRows(totals, t),
            ...sessions.flatMap((s) => [
                sub(`${s.number}  ${s.cashPointName}`), row(t("الكاش المتوقع", "Expected cash"), s.expectedCash),
                row(t("المعدود", "Counted"), s.countedCash ?? "-"), differenceRow(t, s.cashDifference, s.cashDifferenceType),
            ]),
            differenceRow(t, sum.cashDifference, sum.cashDifferenceType, "total"),
        ],
    };
};

/** The print job of a report: the text lines, and pdfUrl for the same paper as a PDF. */
export const reportJob = async (
    restaurantId: string, branchId: string, type: "session_report" | "shift_report" | "z_report", pdfUrl: string, build: (t: Translate) => ReportPaper,
) => {
    const { title, printerFor } = await printHeader(db, restaurantId, branchId);
    const paper = build(english);
    const lines: PrintLine[] = [
        ...title, { text: paper.title, bold: true, size: 2 },
        ...(paper.subtitle ? [{ text: paper.subtitle }] : []), ...(paper.notice ? [{ text: paper.notice, bold: true }] : []),
        ...paper.rows.map((r) => ({
            text: r.value === undefined ? r.label : `${r.label}  ${r.value}`,
            ...(r.style ? { bold: true } : {}), ...(r.style === "total" ? { size: 2 } : {}),
        })),
        { text: `Printed  ${at(new Date())}` },
    ];
    return { printerId: printerFor("receipt"), type, copies: 1, pdfUrl, lines };
};

/** What a cashier sold in the shift they just closed. */
export const buildShiftReport = async (restaurantId: string, branchId: string, cashierShiftId: string) => {
    const report = await buildPosReport(eq(posSessions.cashierShiftId, cashierShiftId));
    const job = await reportJob(restaurantId, branchId, "shift_report", `/api/pos/shifts/${cashierShiftId}/receipt`, (t) => shiftPaper(report, t));
    return { ...report.totals, printJobs: [job] };
};

// ─── The admin's reports ─────────────────────────────────────────────────

type Daily = Awaited<ReturnType<typeof buildDailyReport>>;
type Shift = Awaited<ReturnType<typeof buildShiftsReport>>["shifts"][number];
export type ReportFilters = { period: { from: Date; to: Date }; names: string[] };

const filterRows = ({ period, names }: ReportFilters, t: Translate): ReportRow[] => [
    row(t("من", "From"), at(period.from)), row(t("إلى", "To"), at(period.to)),
    ...(names.length ? [row(t("الفلتر", "Filter"), names.join(" + "), "strong")] : []),
];

const figureRows = (f: Daily["total"], t: Translate): ReportRow[] => {
    const bucket = (label: string, b: { ordersCount: number; amount: string }) => (b.ordersCount ? [row(`${label} (${b.ordersCount})`, b.amount)] : []);
    return [
        row(t("عدد الطلبات", "Orders"), f.ordersCount), row(t("الإجمالي", "Total"), f.totalSales),
        ...(has(f.refunds) ? [row(t("مرتجع", "Refunded"), `-${f.refunds}`)] : []),
        row(t("الصافي", "Net"), f.netSales, "total"),
        ...(has(f.tax) ? [row(t("الضريبة", "Tax"), f.tax)] : []), ...(has(f.discounts) ? [row(t("كوبونات", "Coupons"), f.discounts)] : []),
        ...(has(f.serviceCharges) ? [row(t("رسوم الخدمة", "Service fees"), f.serviceCharges)] : []),
        ...(has(f.deliveryFees) ? [row(t("رسوم التوصيل", "Delivery fees"), f.deliveryFees)] : []),
        ...f.orderTypes.map((o) => row(`${orderTypeName(o.orderType, t)} (${o.ordersCount})`, o.netSales)),
        ...f.platforms.map((p) => row(`${p.name} (${p.ordersCount})`, p.netSales)),
        sub(t("الفلوس المستلمة", "Money received")), ...f.financialAccounts.map((a) => row(a.name, a.net)), row(t("الإجمالي", "Total"), f.moneyReceived, "strong"),
        ...bucket(t("مستحق على المنصات", "Owed by platforms"), f.owedByPlatforms), ...bucket(t("كاش مع السائقين", "Cash with drivers"), f.cashWithDrivers),
        ...bucket(t("طلبات مفتوحة", "Open orders"), f.openOrders), ...bucket(t("طلبات ملغية", "Cancelled"), f.cancelledOrders),
    ];
};

export const dailyReportPaper = (r: Daily, filters: ReportFilters, t: Translate): ReportPaper => ({
    title: t("التقرير اليومي", "DAILY REPORT"),
    rows: [
        ...filterRows(filters, t), heading(t("إجمالي الفترة", "TOTAL")), ...figureRows(r.total, t),
        // يوم واحد هو نفسه الإجمالي
        ...(r.days.length > 1 ? [
            heading(t("كل يوم", "EACH DAY")),
            ...r.days.map((d) => ({ label: d.date, qty: String(d.ordersCount), value: d.netSales })),
        ] : []),
    ],
});

export const shiftsReportPaper = (shifts: Shift[], totalItems: number, filters: ReportFilters, t: Translate): ReportPaper => ({
    title: t("تقرير الورديات", "SHIFTS REPORT"),
    notice: shifts.length < totalItems ? t(`${shifts.length} من ${totalItems} وردية`, `${shifts.length} of ${totalItems} shifts`) : undefined,
    rows: [
        ...filterRows(filters, t),
        ...(shifts.length ? [] : [sub(t("لا توجد ورديات", "No shifts"))]),
        ...shifts.flatMap((s) => [
            heading([s.shiftName, s.date, s.branchName].filter(Boolean).join(" - ")),
            row(t("البداية", "Started"), at(s.startedAt)), row(t("النهاية", "Ended"), s.endedAt ? at(s.endedAt) : t("لسه مفتوحة", "Still open")),
            ...figureRows(s, t),
            sub(t("الكاشيرين", "Cashiers")), ...s.cashiers.map((c) => ({ label: c.name, qty: String(c.ordersCount), value: c.netSales })),
            ...s.drawers.flatMap((d) => [
                sub(`${d.sessionNumber}  ${d.cashPointName}  ${d.cashierName}`), row(t("كاش البداية", "Opening cash"), d.openingCash),
                row(t("الكاش المتوقع", "Expected cash"), d.expectedCash), row(t("المعدود", "Counted"), d.countedCash ?? "-"),
                differenceRow(t, d.difference, d.differenceType),
            ]),
            differenceRow(t, s.cash.difference, s.cash.differenceType, "total"),
        ]),
    ],
});

type Quantities = { netQuantity: number; netSales: string };
export const productsReportPaper = (
    r: { total: Quantities & { productsCount: number }; products: (Quantities & { name: string | null; nameAr: string | null })[] },
    filters: ReportFilters, t: Translate, isAr: boolean,
): ReportPaper => ({
    title: t("تقرير المنتجات", "PRODUCTS REPORT"),
    notice: r.products.length < r.total.productsCount
        ? t(`${r.products.length} من ${r.total.productsCount} منتج`, `${r.products.length} of ${r.total.productsCount} products`) : undefined,
    rows: [
        ...filterRows(filters, t), heading(t("المنتجات", "PRODUCTS")),
        { label: t("المنتج", "Product"), qty: t("الكمية", "Qty"), value: t("المبيعات", "Sales"), style: "strong" },
        ...r.products.map((p) => ({ label: (isAr ? p.nameAr || p.name : p.name || p.nameAr) ?? "", qty: String(p.netQuantity), value: p.netSales })),
        row(t("إجمالي الكمية", "Total quantity"), r.total.netQuantity, "strong"), row(t("إجمالي المبيعات", "Total sales"), r.total.netSales, "total"),
    ],
});

// ─── The PDF ─────────────────────────────────────────────────────────────

/** branchId null = all branches. */
export const sendReport = async (
    res: Response, scope: { restaurantId: string; branchId?: string | null }, lang: unknown, fileName: string,
    build: (t: Translate, isAr: boolean) => ReportPaper, disposition: "inline" | "attachment" = "inline",
) => {
    const { isAr, t } = texts(lang);
    const names = await loadNames(scope.restaurantId, scope.branchId ?? null, lang);
    const data = { ...build(t, isAr), ...names, isAr, printedAt: `${t("طُبع", "Printed")} ${at(new Date())}` };
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${disposition}; filename="${fileName.replace(/[^\w-]/g, "")}.pdf"`);
    buildReportReceiptPDF(data, res);
};
