import { deflateRawSync } from "node:zlib";
import type { WebsiteRow } from "./schema.ts";

/**
 * Pure TypeScript, zero-dependency OpenXML (.xlsx) workbook writer for the
 * Websites directory. Produces an anonymous workbook (blank creator and
 * lastModifiedBy) with an "All Websites" sheet plus one sheet per category,
 * styled dark header row, frozen panes, auto-filter, column widths, wrapped
 * description/notes cells, and clickable https hyperlinks.
 */

interface ZipEntry {
  name: string;
  data: Buffer;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed);
    const crc = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header signature
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(8, 8); // compression method: deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x5421, 12); // mod date (fixed deterministic date)
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field length

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central directory signature
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra length
    centralHeader.writeUInt16LE(0, 32); // comment length
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central directory signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

const MAX_XLSX_CELL_CHARS = 32_767;
const MAX_XLSX_HYPERLINK_CHARS = 2_079;

function escapeXml(raw: string): string {
  // Strip invalid XML 1.0 control chars, lone surrogates, and U+FFFE/U+FFFF.
  const capped = raw.length > MAX_XLSX_CELL_CHARS ? raw.slice(0, MAX_XLSX_CELL_CHARS) : raw;
  let clean = "";
  for (let i = 0; i < capped.length; i++) {
    const code = capped.charCodeAt(i);
    if (code === 0xfffe || code === 0xffff) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < capped.length ? capped.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        clean += capped[i]! + capped[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x09 || code === 0x0a || code === 0x0d || code >= 0x20) {
      clean += capped[i]!;
    }
  }
  return clean
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeSheetName(raw: string, used: Set<string>): string {
  let cleaned = raw
    .replace(/[\\/*?:[\]]/g, "")
    .replace(/^'+|'+$/g, "")
    .trim();
  if (!cleaned || cleaned.toLowerCase() === "history") cleaned = "Sheet";
  let base = Array.from(cleaned).slice(0, 31).join("");
  if (!used.has(base.toLowerCase())) {
    used.add(base.toLowerCase());
    return base;
  }
  for (let i = 2; i < 1000; i++) {
    const suffix = " " + String(i);
    base = cleaned.slice(0, 31 - suffix.length) + suffix;
    if (!used.has(base.toLowerCase())) {
      used.add(base.toLowerCase());
      return base;
    }
  }
  return "Sheet " + String(used.size + 1);
}

const COLUMNS = ["A", "B", "C", "D", "E", "F", "G"] as const;
const COL_WIDTHS = [24, 34, 64, 40, 12, 16, 12] as const;
const HEADERS = [
  "Category",
  "Website",
  "What It Does",
  "Notes",
  "Demo",
  "Link Status",
  "Checked",
] as const;

function inlineCell(ref: string, styleIdx: number, text: string): string {
  return (
    '<c r="' +
    ref +
    '" s="' +
    String(styleIdx) +
    '" t="inlineStr"><is><t xml:space="preserve">' +
    escapeXml(text) +
    "</t></is></c>"
  );
}

function buildWorksheetXml(items: readonly WebsiteRow[]): {
  xml: string;
  relsXml: string | null;
} {
  const rowCount = items.length + 1;
  const dimension = "A1:G" + String(rowCount);
  const colsXml = COL_WIDTHS.map(
    (w, i) =>
      '<col min="' +
      String(i + 1) +
      '" max="' +
      String(i + 1) +
      '" width="' +
      String(w) +
      '" customWidth="1"/>',
  ).join("");

  const rowsXml: string[] = [];
  const headerCells = HEADERS.map((h, i) => inlineCell(COLUMNS[i]! + "1", 1, h)).join("");
  rowsXml.push('<row r="1">' + headerCells + "</row>");

  const hyperlinks: { ref: string; rId: string; url: string }[] = [];

  for (let idx = 0; idx < items.length; idx++) {
    const r = items[idx]!;
    const rowNum = idx + 2;
    const notesParts = [r.notes, ...r.noteLinks].filter(Boolean);
    const notesText = notesParts.join(" ");
    const demoText = r.demo ? "Watch Demo" : "";

    let nameStyle = 4;
    if (r.url && r.url.length <= MAX_XLSX_HYPERLINK_CHARS) {
      nameStyle = 3;
      hyperlinks.push({
        ref: "B" + String(rowNum),
        rId: "rId" + String(hyperlinks.length + 1),
        url: r.url,
      });
    }
    let demoStyle = 4;
    if (r.demo && r.demo.length <= MAX_XLSX_HYPERLINK_CHARS) {
      demoStyle = 3;
      hyperlinks.push({
        ref: "E" + String(rowNum),
        rId: "rId" + String(hyperlinks.length + 1),
        url: r.demo,
      });
    }

    const cells = [
      inlineCell("A" + String(rowNum), 4, r.category),
      inlineCell("B" + String(rowNum), nameStyle, r.name),
      inlineCell("C" + String(rowNum), 2, r.does),
      inlineCell("D" + String(rowNum), 2, notesText),
      inlineCell("E" + String(rowNum), demoStyle, demoText),
      inlineCell("F" + String(rowNum), 4, r.status),
      inlineCell("G" + String(rowNum), 4, r.checked),
    ].join("");
    rowsXml.push('<row r="' + String(rowNum) + '">' + cells + "</row>");
  }

  const hyperlinksXml =
    hyperlinks.length > 0
      ? "<hyperlinks>" +
        hyperlinks.map((h) => '<hyperlink ref="' + h.ref + '" r:id="' + h.rId + '"/>').join("") +
        "</hyperlinks>"
      : "";

  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<dimension ref="' +
    dimension +
    '"/>' +
    '<sheetViews><sheetView workbookViewId="0">' +
    '<pane xSplit="2" ySplit="1" topLeftCell="C2" activePane="bottomRight" state="frozen"/>' +
    "</sheetView></sheetViews>" +
    "<cols>" +
    colsXml +
    "</cols>" +
    "<sheetData>" +
    rowsXml.join("") +
    "</sheetData>" +
    '<autoFilter ref="' +
    dimension +
    '"/>' +
    hyperlinksXml +
    "</worksheet>";

  const relsXml =
    hyperlinks.length > 0
      ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        hyperlinks
          .map(
            (h) =>
              '<Relationship Id="' +
              h.rId +
              '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="' +
              escapeXml(h.url) +
              '" TargetMode="External"/>',
          )
          .join("") +
        "</Relationships>"
      : null;

  return { xml, relsXml };
}

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="3">' +
  '<font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><color rgb="FFECEEF1"/><name val="Calibri"/></font>' +
  '<font><u/><sz val="11"/><color rgb="FF0B5CAD"/><name val="Calibri"/></font>' +
  "</fonts>" +
  '<fills count="3">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FF1C1F24"/><bgColor indexed="64"/></patternFill></fill>' +
  "</fills>" +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="5">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="top"/></xf>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf>' +
  "</cellXfs>" +
  "</styleSheet>";

export function buildWebsitesXlsx(
  rows: readonly WebsiteRow[],
  categories: readonly string[],
): Buffer {
  const usedNames = new Set<string>();
  const sheets: { name: string; items: readonly WebsiteRow[] }[] = [
    { name: sanitizeSheetName("All Websites", usedNames), items: rows },
  ];
  for (const cat of categories) {
    sheets.push({
      name: sanitizeSheetName(cat, usedNames),
      items: rows.filter((r) => r.category === cat),
    });
  }

  const entries: ZipEntry[] = [];
  const sheetOverrides: string[] = [];
  const workbookSheets: string[] = [];
  const workbookRels: string[] = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
  ];

  for (let i = 0; i < sheets.length; i++) {
    const idx = i + 1;
    const sheet = sheets[i]!;
    const rId = "rId" + String(idx + 1);
    const { xml, relsXml } = buildWorksheetXml(sheet.items);
    entries.push({
      name: "xl/worksheets/sheet" + String(idx) + ".xml",
      data: Buffer.from(xml, "utf8"),
    });
    if (relsXml) {
      entries.push({
        name: "xl/worksheets/_rels/sheet" + String(idx) + ".xml.rels",
        data: Buffer.from(relsXml, "utf8"),
      });
    }
    sheetOverrides.push(
      '<Override PartName="/xl/worksheets/sheet' +
        String(idx) +
        '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    );
    workbookSheets.push(
      '<sheet name="' +
        escapeXml(sheet.name) +
        '" sheetId="' +
        String(idx) +
        '" r:id="' +
        rId +
        '"/>',
    );
    workbookRels.push(
      '<Relationship Id="' +
        rId +
        '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' +
        String(idx) +
        '.xml"/>',
    );
  }

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    sheetOverrides.join("") +
    "</Types>";

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    "</Relationships>";

  const coreXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    "<dc:title>Websites Directory</dc:title>" +
    "<dc:creator></dc:creator>" +
    "<cp:lastModifiedBy></cp:lastModifiedBy>" +
    "</cp:coreProperties>";

  const appXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    "<Application>Career Arsenal</Application>" +
    "</Properties>";

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    "<sheets>" +
    workbookSheets.join("") +
    "</sheets>" +
    "</workbook>";

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    workbookRels.join("") +
    "</Relationships>";

  return buildZip([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypesXml, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRelsXml, "utf8") },
    { name: "docProps/core.xml", data: Buffer.from(coreXml, "utf8") },
    { name: "docProps/app.xml", data: Buffer.from(appXml, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRelsXml, "utf8") },
    { name: "xl/styles.xml", data: Buffer.from(STYLES_XML, "utf8") },
    ...entries,
  ]);
}
