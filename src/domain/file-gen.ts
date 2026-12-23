import { fold } from './text.ts';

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
  /** True when replying to or continuing a bot-generated document. */
  replyToBotDocument?: boolean;
}

export const GENERATED_FILE_MIMES: Readonly<Record<GeneratedFileFormat, string>> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const ACTION_LATIN_RE =
  /\b(?:ger(?:a|ar|e|ando)|cri(?:a|ar|e|ando)|faz(?:|er)|faca|mont(?:a|ar|e|ando)|export(?:a|ar|e|ando)|convert(?:e|er|a)|transform(?:a|ar|e)|salv(?:a|ar|e)|prepar(?:a|ar|e)|organiz(?:a|ar|e)|estrutur(?:a|ar|e)|compil(?:a|ar|e)|elabor(?:a|ar|e)|redig(?:e|ir|a)|format(?:a|ar|e)|produz(?:|ir|a)|create|creating|make|making|build|building|generate|generating|export|exporting|convert|converting|save|saving|output|draft|drafting|prepare|preparing|compile|compiling|produce|producing)\b/;

const ARTIFACT_LATIN_RE =
  /\b(?:arquivos?|planilhas?|tabelas?|documentos?|relatorios?|xlsx|xls|csv|docx|doc|pdf|excel|word|spreadsheets?|sheets?|tables?|files?|reports?|invoices?|packing\s+list)\b/;

const OUTPUT_PREP_LATIN_RE =
  /\b(?:(?:em|como|para|pra|pro|num|numa|em\s+um|em\s+uma|formato|versao)\s+(?:xlsx|xls|csv|docx|doc|pdf|excel|word|planilha|tabela|arquivo|documento|relatorio)|(?:as|to|into)\s+(?:an?\s+)?(?:xlsx|xls|csv|docx|doc|pdf|excel|word|spreadsheet|sheet|table|file|document|report)|in\s+(?:xlsx|xls|csv|docx|doc|pdf|excel|word))\b/;

const ACTION_ZH_RE =
  /(?:做|制作|生成|导出|导成|整理成|转成|转为|换成|写成|写一?[份个张]|给(?:我|大家)?(?:做|写|整|导|出)?一?[份个张]|弄一?[份个张]|建一?[份个张]|输出|编制|汇总成|列成|排成|出一?[份个张]|作表|制表|做表)/;

const ARTIFACT_ZH_RE =
  /(?:表格|电子表格|明细表|汇总表|对照表|文件|文档|报告|装箱单|清单|发票|报价单|xlsx|xls|csv|docx|doc|pdf|excel|word|spreadsheet|sheet|table|file|document|report|invoice|packing\s*list)|(?:[做作制张份个]表)/;

const OUTPUT_ZH_RE =
  /(?:成|为)\s*(?:表格|表|excel|xlsx|csv|word|docx|pdf|文档|文件|报告|清单|装箱单|发票)/;

const EXPLICIT_REQUEST_RE =
  /(?:\b(?:(?:por\s+favor|pfv)\s*[,:]?\s*(?:uma?\s+)?|(?:quero|preciso\s+de|manda|mandar|mande|envia|enviar|envie)\s+uma?\s+|(?:me\s+(?:manda|mandar|mande|envia|enviar|envie)|(?:manda|mande|envia|envie)\s+(?:pra|para)\s+mim)\s+(?:(?:uma?|os?|as?|ess[ea]s?|est[ea]s?)\s+)?)(?:planilhas?|tabelas?|relatorios?|documentos?|arquivos?|xlsx|xls|csv|docx|doc|pdf|excel|word|packing\s+list)\b|\b(?:please\s*[,:]?\s*(?:an?\s+)?|(?:send|give)\s+(?:me\s+(?:an?|the)|an?)\s+)(?:spreadsheet|sheet|table|document|report|file|invoice|packing\s+list|xlsx|xls|csv|docx|doc|pdf|excel|word)\b|(?:帮我|请)\s*[,，:]?\s*(?:一?[份个张])?(?:表格|电子表格|报告|装箱单|文档|文件|清单|发票|报价单|excel|xlsx|xls|csv|word|docx|doc|pdf))/;

const SEND_ZH_RE = /(?:发给我|发我|传给我)/;
const ZH_THIRD_PARTY_SENT_RE =
  /(?:(?:他|她|对方|客户|供应商|老板|同事)[^，,。！？?!]{0,12}(?:发给我|发我|传给我)|(?:发给我|发我|传给我)了)/;

const DOC_LANG_VERSION_LATIN_RE =
  /(?:\b(?:(?:me\s+)?(?:manda|mandar|mande|envia|enviar|envie|passa|passar|passe|gera|gerar|gere|faz|fazer|faca|quero|preciso(?:\s+d[aeo])?|send|give|make|create|output|convert)\b[^.?!]*\b(?:em|para|pra|no|na|in|into|to)\s+(?:portugues|pt(?:-?br)?|chines|mandarim|zh(?:-?hans)?|ingles|english|portuguese|chinese|bilingue|bilingual)|versao\s+(?:em\s+)?(?:portugues[a]?|pt(?:-?br)?|chines[a]?|mandarim|zh(?:-?hans)?|ingles[a]?|bilingue)|(?:portuguese|chinese|english|bilingual)\s+version|(?:me\s+)?(?:manda|mandar|mande|envia|enviar|envie|send|give)\b[^.?!]*\b(?:traduzid[oa]s?|translated)|(?:traduz(?:a|ir|e|ido|ida)?|traducao|translate)\b[^.?!]*\b(?:complet[oa]|inteir[oa]|integral|tod[oa]|full|entire|whole)|(?:complet[oa]|inteir[oa]|integral|full|entire|whole)\b[^.?!]*\b(?:traduz(?:a|ir|e|ido|ida)?|traducao|translate))\b)/;

const DOC_LANG_VERSION_ZH_RE =
  /(?:中文版|葡萄牙语版|葡语版|葡文版|英文版|英语版|双语版|翻译版|(?:发给我|发我|传给我|给我|转成|翻成|翻译成|译成|做成|改成|换成)\s*(?:完整|全部|整份|整个)?\s*(?:中文|葡萄牙语|葡语|葡文|英文|英语|双语)|(?:完整|全部|全文|整份)\s*(?:翻译|译))/;

const BOT_DOC_REVISION_RE =
  /(?:\b(?:corrig(?:e|ir|a)|ajust(?:a|ar|e)|alter(?:a|ar|e)|mud(?:a|ar|e)|atualiz(?:a|ar|e)|adicion(?:a|ar|e)|inclu(?:i|ir|a)|acrescent(?:a|ar|e)|remov(?:e|er|a)|tir(?:a|ar|e)|exclu(?:i|ir|a)|apag(?:a|ar|e)|troc(?:a|ar|e)|substitu(?:i|ir|a)|coloc(?:a|ar|e)|bot(?:a|ar|e)|deix(?:a|ar|e)|refaz(?:|er)|refaca|revis(?:a|ar|e)|format(?:a|ar|e)|orden(?:a|ar|e)|reenvi(?:a|ar|e)|(?:manda|mande|envia|envie)\s+(?:de\s+novo|novamente|atualizad[oa]|corrigid[oa])|fix|adjust|change|update|add|include|remove|delete|drop|replace|swap|edit|revise|redo|reformat|sort|resend)\b|(?:修改|改一下|改成|改为|改掉|调整|更新|加上|添加|增加|补充|补上|删除|删掉|去掉|移除|换成|替换|重做|重新|再发|补发|排序|排版))/;

/**
 * Deterministic zero-AI detector for file creation/export requests (PT, ZH, EN).
 * Also reacts to natural language-version/translation requests when a document is in focus
 * and adjustment requests when replying to a bot-generated document, keeping ordinary chat at 0 overhead.
 */
export function detectFileGenerationIntent(query: string, ctx: FileGenerationContext = {}): FileGenerationIntent {
  const trimmed = query.trim();
  if (!trimmed) return { active: false, requestedCsv: false };
  const folded = fold(trimmed);
  const thirdPartySentZh = ZH_THIRD_PARTY_SENT_RE.test(folded);

  const hasDocument = Boolean(ctx.hasDocument || ctx.replyToBotDocument);
  const active =
    folded.includes('导出') ||
    OUTPUT_PREP_LATIN_RE.test(folded) ||
    OUTPUT_ZH_RE.test(folded) ||
    (ACTION_LATIN_RE.test(folded) && ARTIFACT_LATIN_RE.test(folded)) ||
    (ACTION_ZH_RE.test(folded) && ARTIFACT_ZH_RE.test(folded)) ||
    (!thirdPartySentZh && SEND_ZH_RE.test(folded) && ARTIFACT_ZH_RE.test(folded)) ||
    EXPLICIT_REQUEST_RE.test(folded) ||
    (hasDocument &&
      (DOC_LANG_VERSION_LATIN_RE.test(folded) || (!thirdPartySentZh && DOC_LANG_VERSION_ZH_RE.test(folded)))) ||
    (Boolean(ctx.replyToBotDocument) && BOT_DOC_REVISION_RE.test(folded));

  if (!active) return { active: false, requestedCsv: false };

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

function truncateCodeUnits(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let cut = text.slice(0, maxLen);
  if (cut.length > 0) {
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  }
  return cut;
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
  stem = truncateCodeUnits(stem, 80).trim().replace(/\.+$/g, '') || 'arquivo';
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
  clean = truncateCodeUnits(clean, 31).replace(/'+$/g, '').trim() || `Aba ${index + 1}`;

  let candidate = clean;
  let suffix = 2;
  while (used.has(candidate.toLowerCase()) || candidate.toLowerCase() === 'history') {
    const tag = ` (${suffix++})`;
    const stem = truncateCodeUnits(clean, 31 - tag.length).replace(/'+$/g, '').trim() || 'Aba';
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
