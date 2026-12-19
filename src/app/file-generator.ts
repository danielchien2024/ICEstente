import { crc32, deflateRawSync } from 'node:zlib';
import {
  escapeXml,
  GENERATED_FILE_MIMES,
  MAX_GENERATED_DOC_BLOCKS,
  MAX_GENERATED_DOC_SECTIONS,
  MAX_GENERATED_FILE_BYTES,
  MAX_GENERATED_SHEET_COLS,
  MAX_GENERATED_SHEET_ROWS,
  MAX_GENERATED_SHEETS,
  neutralizeCsvText,
  sanitizeFileName,
  sanitizeSheetName,
  sanitizeXmlText,
  type GeneratedDocBlock,
  type GeneratedDocument,
  type GeneratedFileFormat,
  type GeneratedFileSpec,
  type GeneratedSheet,
  type SpreadsheetCell,
} from '../domain/file-gen.ts';
import { truncate } from '../domain/text.ts';
import type { Lang } from '../domain/types.ts';
import {
  defaultGeneratedFileCaption,
  errorReply,
  fileTooLargeToGenerateReply,
  pdfFallbackNotice,
} from '../ops/replies.ts';
import type { RespondOutput } from './ports.ts';

/**
 * 100% native Node 26 generator for `.csv`, `.xlsx`, and `.docx` files (zero dependencies, zero disk I/O).
 * Enforces strict OOXML structure, XML/filename/tab sanitization, formula neutralization, and e2-micro caps.
 */

const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const ZIP_DOS_TIME = 0x0000;
const ZIP_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01
const SUMMARY_MAX_CHARS = 1200;

export interface BuiltGeneratedFile {
  format: GeneratedFileFormat;
  fileName: string;
  mimeType: string;
  bytes: Uint8Array;
  summary: string;
  caption: string;
  stats: {
    sheets?: number;
    rows?: number;
    sections?: number;
    blocks?: number;
  };
}

type BuildGeneratedFileResult =
  | { ok: true; file: BuiltGeneratedFile }
  | { ok: false; reason: 'limit_exceeded' | 'invalid_spec'; detail: string };

interface ZipEntry {
  name: string;
  data: Buffer;
}

/** Builds a standards-compliant ZIP (PKWARE 2.0, UTF-8 filenames, CRC-32, DEFLATE/STORE). */
function buildZip(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.data;
    const checksum = crc32(uncompressed) >>> 0;
    const deflated = deflateRawSync(uncompressed);
    const useDeflate = deflated.byteLength < uncompressed.byteLength;
    const payload = useDeflate ? deflated : uncompressed;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.allocUnsafe(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(ZIP_DOS_TIME, 10);
    local.writeUInt16LE(ZIP_DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.byteLength, 18);
    local.writeUInt32LE(uncompressed.byteLength, 22);
    local.writeUInt16LE(nameBuf.byteLength, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, payload);

    const central = Buffer.allocUnsafe(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(ZIP_DOS_TIME, 12);
    central.writeUInt16LE(ZIP_DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.byteLength, 20);
    central.writeUInt32LE(uncompressed.byteLength, 24);
    central.writeUInt16LE(nameBuf.byteLength, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.byteLength + nameBuf.byteLength + payload.byteLength;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function xmlEntry(name: string, xml: string): ZipEntry {
  return { name, data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${xml}`, 'utf8') };
}

function colLetter(colIndex: number): string {
  let n = colIndex + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    w += cp >= 0x2e80 && cp <= 0x9fff ? 2 : 1;
  }
  return w;
}

function cellToCsvString(cell: SpreadsheetCell): string {
  if (cell === null) return '';
  if (typeof cell === 'string') return neutralizeCsvText(cell);
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE';
  return String(cell);
}

function formatCsvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function buildCsvBytes(sheet: GeneratedSheet): Buffer {
  const lines: string[] = [];
  if (sheet.headers.length > 0) {
    lines.push(sheet.headers.map((h) => formatCsvField(neutralizeCsvText(h))).join(','));
  }
  for (const row of sheet.rows) {
    lines.push(row.map((c) => formatCsvField(cellToCsvString(c))).join(','));
  }
  const body = Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
  return Buffer.concat([UTF8_BOM, body]);
}

const XLSX_STYLES_XML = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="2">
<font><sz val="11"/><color rgb="FF000000"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FF1F2937"/><name val="Calibri"/></font>
</fonts>
<fills count="3">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="49" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function buildXlsxBytes(sheets: readonly GeneratedSheet[], sheetNames: readonly string[]): Buffer {
  const sharedStrings: string[] = [];
  const stringMap = new Map<string, number>();
  let totalStringRefs = 0;

  const intern = (raw: string): number => {
    totalStringRefs++;
    const safe = sanitizeXmlText(raw);
    const existing = stringMap.get(safe);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(safe);
    stringMap.set(safe, idx);
    return idx;
  };

  const entries: ZipEntry[] = [];
  const sheetXmlOverrides: string[] = [];
  const wbRels: string[] = [];
  const wbSheets: string[] = [];

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sheet = sheets[sIdx]!;
    const tabName = sheetNames[sIdx]!;
    const sheetNum = sIdx + 1;
    const hasHeaders = sheet.headers.length > 0;
    const maxCols = Math.max(sheet.headers.length, ...sheet.rows.map((r) => r.length), 0);
    const totalRows = (hasHeaders ? 1 : 0) + sheet.rows.length;
    const colWidths = new Array<number>(maxCols).fill(10);

    const rowXmls: string[] = [];
    let rowNum = 1;

    if (hasHeaders) {
      const cells: string[] = [];
      for (let c = 0; c < sheet.headers.length; c++) {
        const header = sheet.headers[c] ?? '';
        const idx = intern(header);
        colWidths[c] = Math.min(45, Math.max(colWidths[c]!, displayWidth(header) + 4));
        cells.push(`<c r="${colLetter(c)}${rowNum}" s="1" t="s"><v>${idx}</v></c>`);
      }
      rowXmls.push(`<row r="${rowNum}" ht="22" customHeight="1">${cells.join('')}</row>`);
      rowNum++;
    }

    for (const row of sheet.rows) {
      const cells: string[] = [];
      for (let c = 0; c < row.length; c++) {
        const val = row[c] ?? null;
        if (val === null) continue;
        const ref = `${colLetter(c)}${rowNum}`;
        if (typeof val === 'string') {
          const idx = intern(val);
          const firstLine = val.split('\n', 1)[0] ?? val;
          colWidths[c] = Math.min(45, Math.max(colWidths[c]!, displayWidth(firstLine) + 3));
          cells.push(`<c r="${ref}" s="2" t="s"><v>${idx}</v></c>`);
        } else if (typeof val === 'number') {
          const text = String(val);
          colWidths[c] = Math.min(45, Math.max(colWidths[c]!, text.length + 3));
          cells.push(`<c r="${ref}" s="0" t="n"><v>${text}</v></c>`);
        } else {
          cells.push(`<c r="${ref}" s="0" t="b"><v>${val ? 1 : 0}</v></c>`);
        }
      }
      rowXmls.push(`<row r="${rowNum}">${cells.join('')}</row>`);
      rowNum++;
    }

    const dimXml = maxCols > 0 && totalRows > 0 ? `<dimension ref="A1:${colLetter(maxCols - 1)}${totalRows}"/>` : '';
    const tabSelected = sIdx === 0 ? ' tabSelected="1"' : '';
    const paneXml = hasHeaders
      ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>'
      : '';
    const colsXml =
      maxCols > 0
        ? `<cols>${colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
        : '';

    const wsXml = [
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      dimXml,
      `<sheetViews><sheetView${tabSelected} workbookViewId="0">${paneXml}</sheetView></sheetViews>`,
      '<sheetFormatPr defaultRowHeight="15"/>',
      colsXml,
      `<sheetData>${rowXmls.join('')}</sheetData>`,
      '</worksheet>',
    ]
      .filter(Boolean)
      .join('');

    entries.push(xmlEntry(`xl/worksheets/sheet${sheetNum}.xml`, wsXml));
    sheetXmlOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    );
    wbRels.push(
      `<Relationship Id="rId${sheetNum}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheetNum}.xml"/>`,
    );
    wbSheets.push(`<sheet name="${escapeXml(tabName)}" sheetId="${sheetNum}" r:id="rId${sheetNum}"/>`);
  }

  const stylesRelId = sheets.length + 1;
  const stringsRelId = sheets.length + 2;
  wbRels.push(
    `<Relationship Id="rId${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
    `<Relationship Id="rId${stringsRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`,
  );

  const sstItems = sharedStrings.map((s) => `<si><t xml:space="preserve">${escapeXml(s)}</t></si>`).join('');
  const sstXml = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${totalStringRefs}" uniqueCount="${sharedStrings.length}">${sstItems}</sst>`;

  const contentTypesXml = [
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>',
    ...sheetXmlOverrides,
    '</Types>',
  ].join('');

  const rootRelsXml =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${wbSheets.join('')}</sheets></workbook>`;

  const workbookRelsXml = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels.join('')}</Relationships>`;

  return buildZip([
    xmlEntry('[Content_Types].xml', contentTypesXml),
    xmlEntry('_rels/.rels', rootRelsXml),
    xmlEntry('xl/workbook.xml', workbookXml),
    xmlEntry('xl/_rels/workbook.xml.rels', workbookRelsXml),
    xmlEntry('xl/styles.xml', XLSX_STYLES_XML),
    xmlEntry('xl/sharedStrings.xml', sstXml),
    ...entries,
  ]);
}

const DOCX_STYLES_XML = `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults>
<w:rPrDefault><w:rPr>
<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/>
<w:sz w:val="22"/><w:szCs w:val="22"/>
</w:rPr></w:rPrDefault>
<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>
</w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:after="160"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="200"/></w:pPr><w:rPr><w:color w:val="595959"/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="100"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="27"/><w:szCs w:val="27"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>
</w:styles>`;

function docxRuns(text: string, bold = false): string {
  const lines = sanitizeXmlText(text).split(/\r\n|\r|\n/);
  const rPr = bold ? '<w:rPr><w:b/></w:rPr>' : '';
  return lines
    .map((line, i) => `<w:r>${rPr}${i > 0 ? '<w:br/>' : ''}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`)
    .join('');
}

function docxParagraph(text: string, opts: { style?: string; numId?: number; bold?: boolean } = {}): string {
  const pPrParts: string[] = [];
  if (opts.style) pPrParts.push(`<w:pStyle w:val="${opts.style}"/>`);
  if (opts.numId !== undefined) {
    pPrParts.push(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${opts.numId}"/></w:numPr>`);
  }
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
  return `<w:p>${pPr}${docxRuns(text, opts.bold)}</w:p>`;
}

function docxTable(headers: readonly string[], rows: readonly SpreadsheetCell[][]): string {
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 1);
  const totalWidth = 9360;
  const colWidth = Math.max(600, Math.floor(totalWidth / colCount));
  const gridCols = Array.from({ length: colCount }, () => `<w:gridCol w:w="${colWidth}"/>`).join('');

  const makeRow = (values: readonly string[], isHeader: boolean): string => {
    const trPr = isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : '';
    const cells: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const val = values[c] ?? '';
      const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EEF5"/>' : '';
      const content = val ? `<w:p><w:pPr><w:spacing w:after="40"/></w:pPr>${docxRuns(val, isHeader)}</w:p>` : '<w:p/>';
      cells.push(`<w:tc><w:tcPr><w:tcW w:w="${colWidth}" w:type="dxa"/>${shd}</w:tcPr>${content}</w:tc>`);
    }
    return `<w:tr>${trPr}${cells.join('')}</w:tr>`;
  };

  const trXmls: string[] = [];
  if (headers.length > 0) trXmls.push(makeRow(headers, true));
  for (const row of rows) {
    trXmls.push(
      makeRow(
        row.map((c) => (c === null ? '' : typeof c === 'boolean' ? (c ? 'TRUE' : 'FALSE') : String(c))),
        false,
      ),
    );
  }

  return (
    '<w:tbl>' +
    '<w:tblPr>' +
    `<w:tblW w:w="${totalWidth}" w:type="dxa"/>` +
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>' +
    '</w:tblBorders>' +
    '<w:tblCellMar><w:top w:w="80" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tblCellMar>' +
    '</w:tblPr>' +
    `<w:tblGrid>${gridCols}</w:tblGrid>` +
    trXmls.join('') +
    '</w:tbl>'
  );
}

function buildDocxBytes(doc: GeneratedDocument): Buffer {
  const bodyParts: string[] = [];
  if (doc.title) bodyParts.push(docxParagraph(doc.title, { style: 'Title' }));
  if (doc.subtitle) bodyParts.push(docxParagraph(doc.subtitle, { style: 'Subtitle' }));

  let nextNumberedListId = 2;
  const numberedListIds: number[] = [];

  for (const section of doc.sections) {
    if (section.heading) bodyParts.push(docxParagraph(section.heading, { style: 'Heading1' }));
    let currentNumberedId: number | null = null;
    for (const block of section.blocks) {
      if (block.type === 'numbered') {
        if (currentNumberedId === null) {
          currentNumberedId = nextNumberedListId++;
          numberedListIds.push(currentNumberedId);
        }
        bodyParts.push(docxParagraph(block.text, { style: 'ListParagraph', numId: currentNumberedId }));
      } else {
        currentNumberedId = null;
        if (block.type === 'table') {
          bodyParts.push(docxTable(block.headers, block.rows));
        } else if (block.type === 'bullet') {
          bodyParts.push(docxParagraph(block.text, { style: 'ListParagraph', numId: 1 }));
        } else {
          bodyParts.push(docxParagraph(block.text));
        }
      }
    }
  }

  // OOXML WordprocessingML requires a trailing paragraph before <w:sectPr> when the body ends with a table.
  if (bodyParts.length === 0 || bodyParts.at(-1)?.endsWith('</w:tbl>')) {
    bodyParts.push('<w:p/>');
  }

  const sectPr =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>';
  const documentXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyParts.join('')}${sectPr}</w:body></w:document>`;

  const abstractNums =
    '<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>' +
    '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>';
  const nums = [
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>',
    ...(numberedListIds.length > 0 ? numberedListIds : [2]).map(
      (id) =>
        `<w:num w:numId="${id}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`,
    ),
  ].join('');
  const numberingXml = `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${abstractNums}${nums}</w:numbering>`;

  const contentTypesXml = [
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>',
    '</Types>',
  ].join('');

  const rootRelsXml =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';

  const docRelsXml =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
    '</Relationships>';

  return buildZip([
    xmlEntry('[Content_Types].xml', contentTypesXml),
    xmlEntry('_rels/.rels', rootRelsXml),
    xmlEntry('word/document.xml', documentXml),
    xmlEntry('word/_rels/document.xml.rels', docRelsXml),
    xmlEntry('word/styles.xml', DOCX_STYLES_XML),
    xmlEntry('word/numbering.xml', numberingXml),
  ]);
}

function summarizeSpreadsheet(format: 'xlsx' | 'csv', sheets: readonly GeneratedSheet[], names: readonly string[]): string {
  const lines: string[] = [`Arquivo gerado (${format.toUpperCase()}) · ${sheets.length} aba(s)`];
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i]!;
    const cols = s.headers.map((h) => sanitizeXmlText(h)).filter(Boolean).join(' | ');
    lines.push(`Aba "${names[i]}" (${s.rows.length} linha(s))${cols ? `: ${cols}` : ''}`);
    for (const row of s.rows.slice(0, 3)) {
      const preview = row.map((c) => (c === null ? '' : sanitizeXmlText(String(c)))).join(' | ');
      if (preview.trim()) lines.push(`  - ${preview}`);
    }
  }
  return truncate(lines.join('\n'), SUMMARY_MAX_CHARS);
}

function summarizeDocument(doc: GeneratedDocument): string {
  const lines: string[] = ['Arquivo gerado (DOCX)'];
  if (doc.title) lines.push(`Título: ${sanitizeXmlText(doc.title)}`);
  if (doc.subtitle) lines.push(`Subtítulo: ${sanitizeXmlText(doc.subtitle)}`);
  for (const sec of doc.sections) {
    if (sec.heading) lines.push(`Seção: ${sanitizeXmlText(sec.heading)}`);
    for (const block of sec.blocks.slice(0, 3)) {
      lines.push(formatBlockPreview(block));
    }
  }
  return truncate(lines.join('\n'), SUMMARY_MAX_CHARS);
}

function formatBlockPreview(block: GeneratedDocBlock): string {
  if (block.type === 'table') {
    const hdr = block.headers.map((h) => sanitizeXmlText(h)).filter(Boolean).join(' | ');
    return `  [tabela ${block.rows.length} linha(s)${hdr ? `: ${hdr}` : ''}]`;
  }
  const snippet = sanitizeXmlText(block.text).slice(0, 140);
  return `  - ${snippet}`;
}

/** Validates caps, applies format rules (XLSX default, CSV only if explicit, PDF fallback notice), and builds file bytes in memory. */
export function buildGeneratedFile(
  spec: GeneratedFileSpec,
  opts: { lang: Lang; caption: string; requestedCsv?: boolean },
): BuildGeneratedFileResult {
  const format: GeneratedFileFormat = spec.format === 'csv' && !opts.requestedCsv ? 'xlsx' : spec.format;
  const fileName = sanitizeFileName(spec.fileName, format);
  const mimeType = GENERATED_FILE_MIMES[format];

  const baseCaption = opts.caption.trim();
  const caption =
    spec.requestedPdf && (format === 'docx' || format === 'xlsx')
      ? [baseCaption, pdfFallbackNotice(opts.lang, format)].filter(Boolean).join('\n')
      : baseCaption;

  if (format === 'xlsx' || format === 'csv') {
    const sheets = spec.sheets ?? [];
    if (sheets.length === 0) return { ok: false, reason: 'invalid_spec', detail: 'empty_sheets' };
    if (sheets.length > MAX_GENERATED_SHEETS) return { ok: false, reason: 'limit_exceeded', detail: 'sheets' };

    const targetSheets = format === 'csv' ? [sheets[0]!] : sheets;
    let totalRowsAllSheets = 0;
    let totalDataRows = 0;
    let hasContent = false;
    for (const sheet of targetSheets) {
      const sheetRows = (sheet.headers.length > 0 ? 1 : 0) + sheet.rows.length;
      totalRowsAllSheets += sheetRows;
      if (totalRowsAllSheets > MAX_GENERATED_SHEET_ROWS) return { ok: false, reason: 'limit_exceeded', detail: 'sheet_rows' };
      const maxCols = Math.max(sheet.headers.length, ...sheet.rows.map((r) => r.length), 0);
      if (maxCols > MAX_GENERATED_SHEET_COLS) return { ok: false, reason: 'limit_exceeded', detail: 'sheet_cols' };
      if (sheetRows > 0 && maxCols > 0) hasContent = true;
      totalDataRows += sheet.rows.length;
    }
    if (!hasContent) return { ok: false, reason: 'invalid_spec', detail: 'empty_sheet_data' };

    const usedNames = new Set<string>();
    const names = targetSheets.map((s, i) => sanitizeSheetName(s.name, i, usedNames));
    const bytes = format === 'csv' ? buildCsvBytes(targetSheets[0]!) : buildXlsxBytes(targetSheets, names);
    if (bytes.byteLength > MAX_GENERATED_FILE_BYTES) {
      return { ok: false, reason: 'limit_exceeded', detail: 'file_bytes' };
    }

    return {
      ok: true,
      file: {
        format,
        fileName,
        mimeType,
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        summary: summarizeSpreadsheet(format, targetSheets, names),
        caption,
        stats: { sheets: targetSheets.length, rows: totalDataRows },
      },
    };
  }

  const doc = spec.document;
  if (!doc) return { ok: false, reason: 'invalid_spec', detail: 'missing_document' };
  if (doc.sections.length > MAX_GENERATED_DOC_SECTIONS) {
    return { ok: false, reason: 'limit_exceeded', detail: 'doc_sections' };
  }

  let totalBlocks = 0;
  let totalTableRows = 0;
  for (const section of doc.sections) {
    totalBlocks += section.blocks.length;
    if (totalBlocks > MAX_GENERATED_DOC_BLOCKS) {
      return { ok: false, reason: 'limit_exceeded', detail: 'doc_blocks' };
    }
    for (const block of section.blocks) {
      if (block.type === 'table') {
        totalTableRows += (block.headers.length > 0 ? 1 : 0) + block.rows.length;
        const cols = Math.max(block.headers.length, ...block.rows.map((r) => r.length), 0);
        if (totalTableRows > MAX_GENERATED_SHEET_ROWS) return { ok: false, reason: 'limit_exceeded', detail: 'doc_table_rows' };
        if (cols > MAX_GENERATED_SHEET_COLS) return { ok: false, reason: 'limit_exceeded', detail: 'doc_table_cols' };
      }
    }
  }
  if (totalBlocks === 0) {
    return { ok: false, reason: 'invalid_spec', detail: 'empty_document' };
  }

  const bytes = buildDocxBytes(doc);
  if (bytes.byteLength > MAX_GENERATED_FILE_BYTES) {
    return { ok: false, reason: 'limit_exceeded', detail: 'file_bytes' };
  }

  return {
    ok: true,
    file: {
      format,
      fileName,
      mimeType,
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      summary: summarizeDocument(doc),
      caption,
      stats: { sections: doc.sections.length, blocks: totalBlocks },
    },
  };
}

interface FinalizedGeneratedReply {
  text: string;
  document?: BuiltGeneratedFile;
  reason: string | null;
  skipMemoryAction: boolean;
  warning?: { event: 'media.generate_limit_exceeded' | 'media.generate_invalid'; detail: string };
}

/** Post-processes a file-generation-mode LLM reply (MAX_TOKENS, cap checks, invalid spec fallback, or text-only reply). */
export function finalizeGeneratedFileReply(
  out: Pick<RespondOutput, 'text' | 'truncated' | 'generatedFile'>,
  opts: { lang: Lang; requestedCsv: boolean },
): FinalizedGeneratedReply {
  if (out.truncated) {
    return {
      text: fileTooLargeToGenerateReply(opts.lang),
      reason: 'file_truncated',
      skipMemoryAction: true,
    };
  }
  if (!out.generatedFile) {
    return { text: out.text, reason: null, skipMemoryAction: false };
  }
  const built = buildGeneratedFile(out.generatedFile, {
    lang: opts.lang,
    caption: out.text || defaultGeneratedFileCaption(opts.lang),
    requestedCsv: opts.requestedCsv,
  });
  if (built.ok) {
    return { text: built.file.caption, document: built.file, reason: null, skipMemoryAction: false };
  }
  if (built.reason === 'limit_exceeded') {
    return {
      text: fileTooLargeToGenerateReply(opts.lang),
      reason: 'file_limit_exceeded',
      skipMemoryAction: true,
      warning: { event: 'media.generate_limit_exceeded', detail: built.detail },
    };
  }
  return {
    text: out.text || errorReply(opts.lang),
    reason: null,
    skipMemoryAction: false,
    warning: { event: 'media.generate_invalid', detail: built.detail },
  };
}
