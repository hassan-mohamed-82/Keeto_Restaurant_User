import { CONTENT, createReceiptPage, MARGIN, PAGE_WIDTH, writeText } from "./orderReceiptPdfService";

export type ReportRow = {
    label: string;
    value?: string;
    /** Middle column, for the products list. */
    qty?: string;
    /** heading: black bar. sub: bold name over its rows. total: black box with a big number. */
    style?: "heading" | "sub" | "strong" | "total";
};
export type ReportPaper = { title: string; subtitle?: string; notice?: string; rows: ReportRow[] };
export type ReportReceiptData = ReportPaper & { isAr: boolean; restaurantName: string; branchName: string; printedAt: string };

/** The longest page a PDF can have is 14400. A longer report continues on another page. */
const MAX_HEIGHT = 14000;

type Block = (doc: PDFKit.PDFDocument, y: number) => number;

/** Each block draws itself at y and returns where it ends. */
const reportBlocks = (data: ReportReceiptData): Block[] => {
    const { isAr } = data;
    const start = isAr ? "right" as const : "left" as const, end = isAr ? "left" as const : "right" as const;
    const colX = (offset: number, width: number) => (isAr ? PAGE_WIDTH - MARGIN - offset - width : MARGIN + offset);
    const center = (text: string, size: number, bold = false): Block => (doc, y) => y + writeText(doc, text, MARGIN, y, CONTENT, { size, bold, align: "center" });

    const bar = (text: string): Block => (doc, y) => {
        // the bar grows with a long name, so the height is measured first
        const height = writeText(doc, text, MARGIN, y + 5, CONTENT, { size: 9, bold: true, align: "center", color: "#ffffff" }) + 3;
        doc.rect(MARGIN, y + 4, CONTENT, height).fill("#000000");
        writeText(doc, text, MARGIN, y + 5, CONTENT, { size: 9, bold: true, align: "center", color: "#ffffff" });
        return y + height + 8;
    };
    const box = (row: ReportRow): Block => (doc, y) => {
        doc.roundedRect(MARGIN, y + 4, CONTENT, 28, 4).fill("#000000");
        writeText(doc, row.label, colX(8, 100), y + 9, 100, { size: 10.5, bold: true, color: "#ffffff", align: start });
        writeText(doc, row.value ?? "", colX(108, CONTENT - 116), y + 7, CONTENT - 116, { size: 13, bold: true, color: "#ffffff", align: end });
        return y + 38;
    };
    const line = (row: ReportRow): Block => (doc, y) => {
        const bold = row.style === "strong" || row.style === "sub";
        if (row.style === "sub") {
            doc.save().lineWidth(0.4).strokeColor("#000000").dash(2, { space: 2 }).moveTo(MARGIN, y + 2).lineTo(PAGE_WIDTH - MARGIN, y + 2).stroke().restore();
            y += 4;
        }
        if (row.value === undefined) return y + writeText(doc, row.label, MARGIN, y, CONTENT, { size: 9.5, bold, align: start });
        const labelWidth = row.qty === undefined ? 112 : 108, qtyWidth = row.qty === undefined ? 0 : 36, valueWidth = CONTENT - labelWidth - qtyWidth - 4;
        const heights = [
            writeText(doc, row.label, colX(0, labelWidth), y, labelWidth, { size: 9.5, bold, align: start }),
            row.qty === undefined ? 0 : writeText(doc, row.qty, colX(labelWidth, qtyWidth), y, qtyWidth, { size: 9.5, bold, align: "center" }),
            writeText(doc, row.value, colX(labelWidth + qtyWidth + 4, valueWidth), y, valueWidth, { size: 9.5, bold: true, align: end }),
        ];
        return y + Math.max(...heights);
    };

    return [
        center(data.restaurantName, 17, true),
        ...(data.branchName ? [center(data.branchName, 10)] : []),
        (doc, y) => {
            const height = 6 + writeText(doc, data.title, MARGIN, y + 7, CONTENT, { size: 13, bold: true, align: "center" });
            doc.lineWidth(1.2).strokeColor("#000000").roundedRect(MARGIN, y + 5, CONTENT, height, 5).stroke();
            return y + height + 9;
        },
        ...(data.subtitle ? [center(data.subtitle, 10, true)] : []),
        ...(data.notice ? [bar(data.notice)] : []),
        ...data.rows.map((row) => (row.style === "heading" ? bar(row.label) : row.style === "total" ? box(row) : line(row))),
        (_doc, y) => y + 6,
        center(data.printedAt, 8),
        center(isAr ? "مشغل بواسطة كيتو" : "Powered by Keeto", 7.5),
    ];
};

/** A report on the same 80mm paper as the order receipt. */
export function buildReportReceiptPDF(data: ReportReceiptData, output: NodeJS.WritableStream) {
    // First pass only measures; it is never written anywhere.
    const ruler = createReceiptPage(14400);
    const pages: { blocks: Block[]; height: number }[] = [{ blocks: [], height: MARGIN }];
    for (const block of reportBlocks(data)) {
        const height = block(ruler, 0);
        if (pages[pages.length - 1].height + height > MAX_HEIGHT) pages.push({ blocks: [], height: MARGIN });
        const page = pages[pages.length - 1];
        page.blocks.push(block);
        page.height += height;
    }

    const sizeOf = (page: { height: number }) => Math.ceil(page.height + MARGIN);
    const doc = createReceiptPage(sizeOf(pages[0]));
    doc.pipe(output);
    pages.forEach((page, i) => {
        if (i) doc.addPage({ margin: 0, size: [PAGE_WIDTH, sizeOf(page)] });
        page.blocks.reduce((y, block) => block(doc, y), MARGIN);
    });
    doc.end();
}
