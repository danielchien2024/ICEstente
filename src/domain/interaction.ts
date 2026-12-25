import { detectLang, hasHan, otherLang } from './text.ts';
import { jidUser, normalizeJid, refIds } from './identity.ts';
import type { ChatType, FeedbackEmoji, InboundMessage, Intent, Lang, TargetRef } from './types.ts';

/**
 * Deterministic trigger classifier, response-language resolver, feedback normalizer,
 * and fixed bilingual notices (0 AI calls, pure).
 * - Stickers are always ignored.
 * - Group: responds ONLY to @mention (`@bot`, `@bot help`, `@bot /help`, `@bot <request>`) or reply to a bot message.
 * - Direct (authorized senders only): responds to forwards and natural messages (no `help` trigger in DMs).
 */

type Interaction =
  | { type: 'none' }
  | { type: 'help' }
  | { type: 'request'; intent: Intent; instruction: string; target: TargetRef };

export interface BotIdentity {
  /** Normalized JIDs of the bot (phone JID and LID). */
  ids: ReadonlySet<string>;
  name: string;
}

interface ClassifyOptions {
  bot: BotIdentity;
  chatType: ChatType;
}

function botMentionPatterns(bot: BotIdentity): string[] {
  const pats: string[] = [];
  for (const id of bot.ids) {
    const user = jidUser(id);
    if (user) pats.push(`@${RegExp.escape(user)}(?!\\d)`);
  }
  pats.push(`@${RegExp.escape(bot.name)}(?![\\p{L}\\p{N}])`);
  return pats;
}

function isBotRef(jid: string | undefined, bot: BotIdentity): boolean {
  return jid !== undefined && bot.ids.has(normalizeJid(jid));
}

function stripBotMentions(text: string, bot: BotIdentity): { text: string; mentioned: boolean } {
  let mentioned = false;
  let out = text;
  for (const pat of botMentionPatterns(bot)) {
    const re = new RegExp(`(?<![A-Za-z0-9._%+-])${pat}`, 'giu');
    if (re.test(out)) {
      mentioned = true;
      out = out.replace(re, ' ');
    }
  }
  return { text: out.replace(/\s+/g, ' ').trim(), mentioned };
}

function targetFor(msg: InboundMessage, fallback: TargetRef): TargetRef {
  return msg.quoted ? { kind: 'quoted', waId: msg.quoted.messageId } : fallback;
}

export function classifyInteraction(msg: InboundMessage, opts: ClassifyOptions): Interaction {
  if (msg.fromMe || msg.kind === 'sticker') return { type: 'none' };
  const { bot } = opts;
  const raw = (msg.text ?? '').trim();
  const stripped = stripBotMentions(raw, bot);
  const mentioned = msg.mentions.some((m) => isBotRef(m, bot)) || stripped.mentioned;
  const instruction = stripped.text;
  const quotedSender = msg.quoted?.sender;
  const replyToBot =
    quotedSender !== undefined &&
    (() => {
      const ids = refIds(quotedSender);
      return isBotRef(ids.jid, bot) || isBotRef(ids.lid ?? undefined, bot);
    })();

  const hasMedia = msg.kind === 'image' || msg.kind === 'document' || msg.kind === 'video';

  if (opts.chatType === 'direct') {
    if (msg.isForwarded) {
      return { type: 'request', intent: msg.kind === 'text' ? 'translate' : 'explain', instruction: '', target: { kind: 'self' } };
    }
    if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'none' }) };
    if (msg.quoted) return { type: 'request', intent: instruction ? 'ask' : 'explain', instruction, target: targetFor(msg, { kind: 'none' }) };
    if (mentioned && instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: hasMedia ? { kind: 'self' } : { kind: 'previous' } };
    if (msg.kind === 'audio' || instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } };
    return { type: 'request', intent: 'ask', instruction, target: hasMedia ? { kind: 'self' } : { kind: 'none' } };
  }

  // Group chat: silent on forwarded messages and unless invoked via @mention or reply to bot.
  if (msg.isForwarded) return { type: 'none' };
  if (mentioned && /^\/?help$/i.test(instruction)) return { type: 'help' };
  if (mentioned) {
    if (instruction === '') return { type: 'request', intent: 'explain', instruction: '', target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'previous' }) };
    return { type: 'request', intent: 'ask', instruction, target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'none' }) };
  }
  if (replyToBot) return { type: 'request', intent: 'continue', instruction, target: targetFor(msg, hasMedia ? { kind: 'self' } : { kind: 'none' }) };
  return { type: 'none' };
}

interface LangProfile {
  pt: number;
  zh: number;
}

interface ResponseLangInput {
  intent?: Intent;
  instruction: string;
  chatType: ChatType;
  dmLang: Lang;
  requesterProfile: LangProfile | null;
  targetLang: Lang | 'und' | null;
}

/**
 * Lightweight default response language (used for system notices and as Gemini's fallback
 * when `<USER_INSTRUCTION>` does not specify a target language or audience):
 * - Direct: forwarded text (`intent=translate`) flips to opposite; own text in pt/zh replies in that language; otherwise `dmLang` (`zh` for ICE).
 * - Group: lone `@mention` flips to opposite of target (`pt ⇄ zh`); otherwise instruction language →
 *   requester's predominant language → opposite of target → `dmLang`.
 */
export function resolveResponseLang(input: ResponseLangInput): Lang {
  const text = input.instruction.trim();
  const insLang = detectLang(text);
  const meaningful = hasHan(text) || text.replace(/[^\p{L}]/gu, '').length >= 3;
  const oppositeTarget = input.targetLang === 'pt' || input.targetLang === 'zh' ? otherLang(input.targetLang) : null;

  if (input.chatType === 'direct') {
    if (input.intent === 'translate' && oppositeTarget) return oppositeTarget;
    return meaningful && insLang !== 'und' ? insLang : input.dmLang;
  }

  if (input.intent === 'explain' && text === '' && oppositeTarget) {
    return oppositeTarget;
  }
  if (meaningful && insLang !== 'und') return insLang;
  const p = input.requesterProfile;
  if (p && p.pt !== p.zh) return p.zh > p.pt ? 'zh' : 'pt';
  return oppositeTarget ?? input.dmLang;
}

const THUMBS_UP_RE = /^\u{1F44D}(?:\uFE0E|\uFE0F)?[\u{1F3FB}-\u{1F3FF}]?(?:\uFE0E|\uFE0F)?$/u;
const THUMBS_DOWN_RE = /^\u{1F44E}(?:\uFE0E|\uFE0F)?[\u{1F3FB}-\u{1F3FF}]?(?:\uFE0E|\uFE0F)?$/u;

/** Normalizes thumbs-up/down reactions (stripping skin-tone modifiers and variation selectors). */
export function normalizeFeedbackEmoji(raw: string | null | undefined): FeedbackEmoji | null {
  const text = raw?.trim();
  if (!text) return null;
  if (THUMBS_UP_RE.test(text)) return '👍';
  if (THUMBS_DOWN_RE.test(text)) return '👎';
  return null;
}

// ---------------------------------------------------------------- fixed bilingual replies

export function introReply(botName: string): string {
  return [
    `Olá! Sou o ${botName}, intérprete bilíngue (português ⇄ chinês) para texto, áudio, imagens e documentos.`,
    `• *@${botName}* — explica ou traduz a última mensagem ou a mensagem respondida no contexto do grupo`,
    `• *@${botName} <pedido ou pergunta>* — traduz, responde dúvidas ou gera arquivos (ou responda a uma mensagem minha para continuar)`,
    `• *@${botName} help* — mostra esta mensagem novamente`,
  ].join('\n');
}

export function budgetExceededReply(lang: Lang): string {
  return lang === 'zh' ? '本月 API 预算余额不足，无法开始新的请求。' : 'O saldo mensal da API é insuficiente para iniciar este pedido.';
}

export function audioUnavailableReply(lang: Lang, reason: 'too_long' | 'disabled' | 'unavailable'): string {
  if (lang === 'zh') {
    if (reason === 'too_long') return '这段语音超过允许的最大时长，无法转写。';
    if (reason === 'disabled') return '语音转写功能当前已关闭。';
    return '无法获取或转写这段语音（可能已过期或不在本地记录中）。';
  }
  if (reason === 'too_long') return 'Esse áudio ultrapassa a duração máxima permitida para transcrição.';
  if (reason === 'disabled') return 'A transcrição de áudio está desativada no momento.';
  return 'Não consegui obter ou transcrever esse áudio (pode ter expirado ou ser anterior à minha entrada no grupo).';
}

export function unsupportedMediaReply(lang: Lang): string {
  return lang === 'zh'
    ? '目前支持文字、语音、图片（JPG/PNG/WEBP，最大 6 MB）及文档（PDF、DOCX、DOC、XLSX、XLS、CSV、TXT，最大 12 MB），暂不支持视频或其他格式。'
    : 'Interpreto texto, áudio, imagens (JPG/PNG/WEBP até 6 MB) e documentos (PDF, DOCX, DOC, XLSX, XLS, CSV e TXT até 12 MB); não leio vídeos ou outros formatos.';
}

export function mediaTooLargeReply(lang: Lang, maxMb: number): string {
  return lang === 'zh'
    ? `该文件超过 ${maxMb} MB 上限，无法读取。`
    : `Esse arquivo ultrapassa o limite de ${maxMb} MB e não pôde ser aberto.`;
}

export function mediaUnavailableReply(lang: Lang, isDocument = true): string {
  if (lang === 'zh') {
    return isDocument
      ? '无法获取或读取该文件（可能已过期、损坏、受保护或格式不兼容）。如为旧版或受保护文档，建议另存为 .docx、.xlsx 或 .pdf 后重新发送。'
      : '无法获取或读取该文件（可能已过期、损坏或暂时不可用）。';
  }
  return isDocument
    ? 'Não consegui abrir ou ler esse arquivo (pode ter expirado, estar corrompido, protegido ou em formato incompatível). Se for um documento antigo ou protegido, tente salvar como .docx, .xlsx ou .pdf e reenviar.'
    : 'Não consegui abrir ou ler esse arquivo (pode ter expirado, estar corrompido ou indisponível no momento).';
}

export function errorReply(lang: Lang): string {
  return lang === 'zh'
    ? '处理这条请求时遇到了临时故障，请稍后再试。'
    : 'Tive uma falha temporária ao processar seu pedido. Tente novamente em instantes.';
}

export function truncatedNotice(lang: Lang): string {
  return lang === 'zh'
    ? '\n\n（提示：回复达到长度上限，可能未完整显示，如需后续请直接回复继续。）'
    : '\n\n_(Aviso: a resposta atingiu o limite de tamanho e pode estar incompleta — responda pedindo para continuar se precisar do restante.)_';
}

export function pdfFallbackNotice(lang: Lang, format: 'docx' | 'xlsx'): string {
  if (lang === 'zh') {
    return format === 'xlsx'
      ? '（已生成 .xlsx 表格，请在 Excel 或 Google Sheets 中打开后导出/另存为 PDF。）'
      : '（已生成 .docx 文档，请在 Word 或 Google Docs 中打开后导出/另存为 PDF。）';
  }
  return format === 'xlsx'
    ? '_(Enviei em .xlsx — abra no Excel ou Google Sheets e salve/exporte como PDF.)_'
    : '_(Enviei em .docx — abra no Word ou Google Docs e salve/exporte como PDF.)_';
}

export function fileTooLargeToGenerateReply(lang: Lang): string {
  return lang === 'zh'
    ? '文件内容超出单次生成上限，未能完整生成。请缩小范围（如按时间、分组或部分项目）后再试。'
    : 'O conteúdo ficou grande demais para gerar o arquivo completo de uma vez. Peça um recorte menor (por exemplo, menos itens ou um período específico).';
}

export function defaultGeneratedFileCaption(lang: Lang): string {
  return lang === 'zh' ? '已按你的要求生成文件。' : 'Segue o arquivo gerado.';
}
