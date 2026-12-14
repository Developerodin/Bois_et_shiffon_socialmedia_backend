import { strToU8, zipSync } from "fflate";

/**
 * A one-sheet .xlsx (Office Open XML) built by hand on fflate: column widths, a bold frozen header with filters, and
 * wrapped, top-aligned text, which a CSV can't carry. Strings are inline (no formulas are ever written, so a cell
 * starting with "=" stays text).
 * toXlsxBook writes several sheets into one file, sharing the styles; toXlsx is the one-sheet case.
 * ponytail: plain styles; a real library (exceljs) if exports need colours, links or formulas.
 */
/**
 * `format` (optional; without it a cell is written as before): `date` a "YYYY-MM-DD" string written as an Excel date
 * (serial day, shown yyyy-mm-dd), `money` #,##0.00 (the currency goes in its own column), `int` #,##0, `decimal`
 * General (fractional purchases: 6 and 9.58; "#,##0.##" would show "6."), `ratio` 0.00 (ROAS), `percent` 0.00% (a ratio such as CTR).
 */
export type XlsxFormat = "date" | "money" | "int" | "decimal" | "ratio" | "percent";
export type XlsxColumn = { key: string; label: string; width: number; format?: XlsxFormat };

// Style ids 0–2 are the plain ones below; each format gets its own cellXfs entry after them (custom numFmt ids from 164).
const FORMATS: XlsxFormat[] = ["date", "money", "int", "decimal", "ratio", "percent"];
const FORMAT_CODE: Record<XlsxFormat, string> = { date: "yyyy-mm-dd", money: "#,##0.00", int: "#,##0", decimal: "General", ratio: "0.00", percent: "0.00%" };
const styleOf = (f: XlsxFormat | undefined) => (f ? 3 + FORMATS.indexOf(f) : 2);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Days since 1899-12-30, Excel's day 0 (its 1900 leap-year quirk is before any day we write). */
const serialDay = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000 + 25_569;

// XML 1.0 forbids most control characters; drop them, then escape.
const esc = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colName = (i: number): string => (i < 26 ? "" : colName(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));

function cell(ref: string, v: unknown, style: number) {
  if (typeof v === "number" && Number.isFinite(v)) return `<c r="${ref}" s="${style}"><v>${v}</v></c>`;
  const s = v == null ? "" : v instanceof Date ? v.toISOString() : String(v);
  // Excel's cell limit is 32,767 characters.
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${esc(s.slice(0, 32_767))}</t></is></c>`;
}

export type XlsxSheet = { name: string; columns: XlsxColumn[]; rows: Record<string, unknown>[] };

export function toXlsx(sheetName: string, columns: XlsxColumn[], rows: Record<string, unknown>[]): Uint8Array {
  return toXlsxBook([{ name: sheetName, columns, rows }]);
}

function sheetXml({ columns, rows }: XlsxSheet) {
  const last = colName(columns.length - 1);
  const header = `<row r="1">${columns.map((c, i) => cell(`${colName(i)}1`, c.label, 1)).join("")}</row>`;
  const value = (c: XlsxColumn, v: unknown) => (c.format === "date" && typeof v === "string" && DAY.test(v) ? serialDay(v) : v);
  const body = rows.map((r, n) => `<row r="${n + 2}">${columns.map((c, i) => cell(`${colName(i)}${n + 2}`, value(c, r[c.key]), styleOf(c.format))).join("")}</row>`).join("");
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1"/>`).join("")}</cols>
<sheetData>${header}${body}</sheetData>
<autoFilter ref="A1:${last}${rows.length + 1}"/>
</worksheet>`;
  return sheet;
}

/** Sheets in order (Excel's 31-character names: callers keep them unique within that). */
export function toXlsxBook(sheets: XlsxSheet[]): Uint8Array {
  const columns = sheets.flatMap((s) => s.columns);
  const name = (s: XlsxSheet) => esc(s.name.slice(0, 31));
  const filter = (s: XlsxSheet) => `$A$1:$${colName(s.columns.length - 1)}$${s.rows.length + 1}`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
${numFmts(columns)}<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${columns.some((c) => c.format) ? 3 + FORMATS.length : 3}">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>${columns.some((c) => c.format) ? FORMATS.map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf>`).join("") : ""}
</cellXfs>
</styleSheet>`;
  return zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>\n`).join("")}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`),
    "_rels/.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    "xl/workbook.xml": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets>${sheets.map((s, i) => `<sheet name="${name(s)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>
<definedNames>${sheets.map((s, i) => `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${name(s).replace(/'/g, "''")}'!${filter(s)}</definedName>`).join("")}</definedNames>
</workbook>`),
    "xl/_rels/workbook.xml.rels": strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>\n`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`),
    ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, strToU8(sheetXml(s))])),
    "xl/styles.xml": strToU8(styles),
  });
}

/** The custom number formats, only when a column uses one (so a sheet without formats is written exactly as before). */
function numFmts(columns: XlsxColumn[]) {
  if (!columns.some((c) => c.format)) return "";
  return `<numFmts count="${FORMATS.length}">${FORMATS.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${esc(FORMAT_CODE[f])}"/>`).join("")}</numFmts>`;
}

/** A download that is never cached and never sniffed into something other than a spreadsheet. */
export function xlsxResponse(data: Uint8Array, filename: string) {
  return new Response(data as unknown as BodyInit, {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
