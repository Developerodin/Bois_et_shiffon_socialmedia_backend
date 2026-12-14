import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { toXlsx, toXlsxBook } from "@/server/api/xlsx";

describe("toXlsx", () => {
  const files = unzipSync(toXlsx("SEO findings", [{ key: "a", label: "Title", width: 40 }, { key: "n", label: "Pages", width: 8 }], [{ a: '=HYPERLINK("x") & <b>\u0001', n: 3 }]));
  const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!);

  it("has every part Excel needs", () => {
    expect(Object.keys(files).sort()).toEqual(["[Content_Types].xml", "_rels/.rels", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/workbook.xml", "xl/worksheets/sheet1.xml"]);
  });

  it("sets widths, freezes the header and filters it", () => {
    expect(sheet).toContain('<col min="1" max="1" width="40" customWidth="1"/>');
    expect(sheet).toContain('state="frozen"');
    expect(sheet).toContain('<autoFilter ref="A1:B2"/>');
  });

  it("writes text as escaped inline strings (never a formula) and numbers as numbers", () => {
    expect(sheet).toContain("=HYPERLINK(&quot;x&quot;) &amp; &lt;b&gt;</t>");
    expect(sheet).not.toContain("<f>");
    expect(sheet).toContain('<c r="B2" s="2"><v>3</v></c>');
  });
});

describe("toXlsx: column formats", () => {
  const cols = [
    { key: "d", label: "Day", width: 12, format: "date" as const },
    { key: "m", label: "Spend", width: 10, format: "money" as const },
    { key: "p", label: "CTR", width: 8, format: "percent" as const },
    { key: "t", label: "Note", width: 20 },
  ];
  const out = unzipSync(toXlsx("Days", cols, [{ d: "2026-11-01", m: 1234.5, p: 0.0123, t: "x" }, { d: "not a day", m: null, p: null, t: "" }]));
  const sheet = strFromU8(out["xl/worksheets/sheet1.xml"]!);
  const styles = strFromU8(out["xl/styles.xml"]!);

  it("a day is an Excel date serial in a yyyy-mm-dd style; money and percent get their number formats", () => {
    expect(styles).toContain('<numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>');
    expect(styles).toContain('formatCode="#,##0.00"');
    expect(styles).toContain('formatCode="0.00%"');
    expect(sheet).toContain('<c r="A2" s="3"><v>46327</v></c>');
    expect(sheet).toContain('<c r="B2" s="4"><v>1234.5</v></c>');
    expect(sheet).toContain('<c r="D2" s="2" t="inlineStr">');
  });

  it("anything that isn't a YYYY-MM-DD day stays text; a sheet without formats has no numFmts", () => {
    expect(sheet).toContain('<c r="A3" s="3" t="inlineStr"><is><t xml:space="preserve">not a day</t>');
    const plain = unzipSync(toXlsx("Plain", [{ key: "a", label: "A", width: 10 }], [{ a: "2026-11-01" }]));
    expect(strFromU8(plain["xl/styles.xml"]!)).not.toContain("<numFmts");
    expect(strFromU8(plain["xl/worksheets/sheet1.xml"]!)).toContain("2026-11-01</t>");
  });
});

describe("toXlsxBook: several sheets", () => {
  const cols = [{ key: "a", label: "A", width: 10 }];
  const money = [{ key: "m", label: "Spend", width: 10, format: "money" as const }];
  const out = unzipSync(toXlsxBook([{ name: "Ad set totals", columns: money, rows: [{ m: 5 }] }, { name: "Ad sets by day", columns: cols, rows: [{ a: "x" }, { a: "y" }] }]));
  const text = (f: string) => strFromU8(out[f]!);

  it("writes one worksheet part per sheet, named in order, each with its own filter", () => {
    expect(Object.keys(out).filter((f) => f.startsWith("xl/worksheets/")).sort()).toEqual(["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
    const book = text("xl/workbook.xml");
    expect(book).toContain('<sheet name="Ad set totals" sheetId="1" r:id="rId1"/><sheet name="Ad sets by day" sheetId="2" r:id="rId2"/>');
    expect(book).toContain(`localSheetId="0" hidden="1">'Ad set totals'!$A$1:$A$2<`);
    expect(book).toContain(`localSheetId="1" hidden="1">'Ad sets by day'!$A$1:$A$3<`);
    expect(text("xl/_rels/workbook.xml.rels")).toContain('Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"');
    expect(text("xl/_rels/workbook.xml.rels")).toContain('Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles"');
    expect(text("[Content_Types].xml")).toContain('PartName="/xl/worksheets/sheet2.xml"');
    expect(text("xl/worksheets/sheet1.xml")).toContain('<c r="A2" s="4"><v>5</v></c>'); // money style, shared styles
    expect(text("xl/worksheets/sheet2.xml")).toContain('<autoFilter ref="A1:A3"/>');
  });

  it("a one-sheet book is byte for byte what toXlsx writes", () => {
    const rows = [{ a: "x" }];
    const one = unzipSync(toXlsxBook([{ name: "Plain", columns: cols, rows }]));
    const old = unzipSync(toXlsx("Plain", cols, rows));
    for (const f of Object.keys(old)) expect(strFromU8(one[f]!), f).toBe(strFromU8(old[f]!));
  });
});
