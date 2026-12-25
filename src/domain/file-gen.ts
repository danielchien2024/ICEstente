import { fold, sliceUtf16Safe } from './text.ts';

/** Pure file-generation intent detection, sanitization, validation, and limits (zero I/O). */

export const MAX_GENERATED_FILE_BYTES = 1024 * 1024;
export const MAX_GENERATED_SHEETS = 5;
export const MAX_GENERATED_SHEET_ROWS = 500;
export const MAX_GENERATED_SHEET_COLS = 30;
export const MAX_GENERATED_DOC_SECTIONS = 40;
export const MAX_GENERATED_DOC_BLOCKS = 300;
export const FILE_GEN_MAX_OUTPUT_TOKENS = 16_384;

export type GeneratedFileFormat = 'xlsx' | 'csv' | 'docx';
export type SpreadsheetCell = string | number | boolean | null;

export interface GeneratedSheet {
  name: string;
  headers: string[];
  rows: SpreadsheetCell[][];
}

export type GeneratedDocBlock =
  | { type: 'paragraph' | 'bullet' | 'numbered'; text: string }
  | { type: 'table'; headers: string[]; rows: SpreadsheetCell[][] };

interface GeneratedDocSection {
  heading?: string | null;
  blocks: GeneratedDocBlock[];
}

export interface GeneratedDocument {
  title?: string | null;
  subtitle?: string | null;
  sections: GeneratedDocSection[];
}

export interface GeneratedFileSpec {
  format: GeneratedFileFormat;
  fileName: string;
  requestedPdf?: boolean;
  sheets?: GeneratedSheet[] | null;
  document?: GeneratedDocument | null;
}

interface FileGenerationIntent {
  active: boolean;
  requestedCsv: boolean;
}

interface FileGenerationContext {
  /** True when a document (attached, quoted, selected/promoted in turn, previous relevant, or bot reply about a doc) is in focus. */
  hasDocument?: boolean;
}

export const GENERATED_FILE_MIMES: Readonly<Record<GeneratedFileFormat, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const FILE_KEYWORD_RE =
  /(?:\b(?:arquivos?|planilhas?|tabelas?|documentos?|relatorios?|xlsx|xls|csv|docx|doc|pdf|excel|word|spreadsheets?|sheets?|tables?|files?|reports?|invoices?|packing\s+list)\b|表格|电子表格|明细表|汇总表|对照表|文件|文档|报告|装箱单|清单|发票|报价单|导出)/;

/** Lean deterministic gate for file-generation mode (Gemini still returns `file: null` for ordinary reading questions). */
export function detectFileGenerationIntent(query: string, ctx: FileGenerationContext = {}): FileGenerationIntent {
  const trimmed = query.trim();
  if (!trimmed) return { active: false, requestedCsv: false };
  const folded = fold(trimmed);
  if (!ctx.hasDocument && !FILE_KEYWORD_RE.test(folded)) return { active: false, requestedCsv: false };
  return { active: true, requestedCsv: /\bcsv\b/.test(folded) };
}

/** Strips characters illegal in XML 1.0 and replaces lone UTF-16 surrogates. */
export function sanitizeXmlText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.toWellFormed().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
}

/** XML-escapes text after stripping XML 1.0 illegal control characters. */
export function escapeXml(text: string): string {
  return sanitizeXmlText(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

const SAFE_CSV_DASH_RE = /^-+$/;
const SAFE_CSV_PHONE_RE = /^\+\d[\d ()-]{6,}$/;
const SAFE_CSV_SIGNED_VALUE_RE =
  /^[+-] ?(?:(?:(?:US|R|HK|AU|CA|NZ|SG)?\$|[€£¥￥]|USD|BRL|CNY|RMB|EUR) ?)?\d(?:[\d.,]*\d)?(?: ?(?:%|(?:US|R)?\$|[€£¥￥]|USD|BRL|CNY|RMB|EUR))?$/i;

/**
 * Neutralizes spreadsheet formula injection in `.csv` text cells while preserving
 * empty dashes (`-`, `--`), international phones (`+55...`, `+86...`), and signed
 * percentages/currency values (`-15%`, `-US$ 200`) without a visible `'`.
 */
export function neutralizeCsvText(text: string): string {
  const clean = sanitizeXmlText(text);
  if (/^[\t\r]/.test(clean)) return `'${clean}`;
  const trimmed = clean.trim();
  if (!/^[=+\-@]/.test(trimmed)) return clean;
  if (trimmed[0] === '=' || trimmed[0] === '@') return `'${clean}`;
  if (
    SAFE_CSV_DASH_RE.test(trimmed) ||
    SAFE_CSV_SIGNED_VALUE_RE.test(trimmed) ||
    (SAFE_CSV_PHONE_RE.test(trimmed) && (trimmed.match(/\d/g)?.length ?? 0) >= 7)
  ) {
    return clean;
  }
  return `'${clean}`;
}

/** Sanitizes an outbound document filename and enforces the exact target extension. */
export function sanitizeFileName(raw: string | null | undefined, format: GeneratedFileFormat): string {
  const base = sanitizeXmlText(raw ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .pop() ?? '';
  let stem = base
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '');
  stem = stem.replace(/\.(?:xlsx|xls|csv|docx|doc|pdf)$/i, '').replace(/^\.+|\.+$/g, '').trim();
  if (!stem) stem = format === 'docx' ? 'documento' : 'planilha';
  stem = sliceUtf16Safe(stem, 80).trim().replace(/\.+$/g, '') || 'arquivo';
  return `${stem}.${format}`;
}

/**
 * Sanitizes an Excel worksheet tab name per OOXML / Excel rules:
 * non-empty, <= 31 UTF-16 code units, no `: \ / ? * [ ]`, no leading/trailing `'`,
 * not reserved `"History"`, and unique case-insensitively within the workbook.
 */
export function sanitizeSheetName(raw: string | null | undefined, index: number, used: Set<string>): string {
  let clean = sanitizeXmlText(raw ?? '')
    .replace(/[:\\/?*[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '')
    .trim();
  if (!clean || clean.toLowerCase() === 'history') clean = `Aba ${index + 1}`;
  clean = sliceUtf16Safe(clean, 31).replace(/'+$/g, '').trim() || `Aba ${index + 1}`;

  let candidate = clean;
  let suffix = 2;
  while (used.has(candidate.toLowerCase()) || candidate.toLowerCase() === 'history') {
    const tag = ` (${suffix++})`;
    const stem = sliceUtf16Safe(clean, 31 - tag.length).replace(/'+$/g, '').trim() || 'Aba';
    candidate = `${stem}${tag}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function normalizeCell(raw: unknown): SpreadsheetCell {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? (Object.is(raw, -0) ? 0 : raw) : null;
  if (typeof raw === 'boolean') return raw;
  return String(raw);
}

function normalizeCellRows(raw: unknown): SpreadsheetCell[][] {
  if (!Array.isArray(raw)) return [];
  const rows: SpreadsheetCell[][] = [];
  for (const row of raw) {
    if (Array.isArray(row)) rows.push(row.map(normalizeCell));
  }
  return rows;
}

function normalizeHeaders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((h) => (h === null || h === undefined ? '' : String(h)));
}

/** Safely parses untrusted JSON into a typed `GeneratedFileSpec` without silently truncating caps. */
export function parseGeneratedFileSpec(raw: unknown): GeneratedFileSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const format = obj['format'];
  if (format !== 'xlsx' && format !== 'csv' && format !== 'docx') return null;
  const fileName = typeof obj['fileName'] === 'string' ? obj['fileName'] : '';
  const requestedPdf = obj['requestedPdf'] === true;

  let sheets: GeneratedSheet[] | null = null;
  if (Array.isArray(obj['sheets'])) {
    sheets = [];
    for (const item of obj['sheets']) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      sheets.push({
        name: typeof s['name'] === 'string' ? s['name'] : '',
        headers: normalizeHeaders(s['headers']),
        rows: normalizeCellRows(s['rows']),
      });
    }
  }

  let document: GeneratedDocument | null = null;
  if (obj['document'] && typeof obj['document'] === 'object' && !Array.isArray(obj['document'])) {
    const d = obj['document'] as Record<string, unknown>;
    const rawSections = Array.isArray(d['sections']) ? d['sections'] : [];
    const sections: GeneratedDocSection[] = [];
    for (const sec of rawSections) {
      if (!sec || typeof sec !== 'object' || Array.isArray(sec)) continue;
      const so = sec as Record<string, unknown>;
      const rawBlocks = Array.isArray(so['blocks']) ? so['blocks'] : [];
      const blocks: GeneratedDocBlock[] = [];
      for (const blk of rawBlocks) {
        if (!blk || typeof blk !== 'object' || Array.isArray(blk)) continue;
        const bo = blk as Record<string, unknown>;
        const btype = bo['type'];
        if (btype === 'paragraph' || btype === 'bullet' || btype === 'numbered') {
          const text = typeof bo['text'] === 'string' ? bo['text'] : '';
          if (text.trim()) blocks.push({ type: btype, text });
        } else if (btype === 'table') {
          const headers = normalizeHeaders(bo['headers']);
          const rows = normalizeCellRows(bo['rows']);
          if (headers.length > 0 || rows.length > 0) blocks.push({ type: 'table', headers, rows });
        }
      }
      const heading = typeof so['heading'] === 'string' && so['heading'].trim() ? so['heading'].trim() : null;
      sections.push({ ...(heading ? { heading } : {}), blocks });
    }
    const title = typeof d['title'] === 'string' && d['title'].trim() ? d['title'].trim() : null;
    const subtitle = typeof d['subtitle'] === 'string' && d['subtitle'].trim() ? d['subtitle'].trim() : null;
    document = { ...(title ? { title } : {}), ...(subtitle ? { subtitle } : {}), sections };
  }

  return { format, fileName, ...(requestedPdf ? { requestedPdf: true } : {}), sheets, document };
}
