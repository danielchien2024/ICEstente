import type { Config } from '../config.ts';
import { isMediaAttachmentKind, mediaExtractSummary } from '../domain/media.ts';
import { estimateTokens, fold } from '../domain/text.ts';
import type { Intent, StoredMessage, TargetRef } from '../domain/types.ts';
import type { Store, StoredNote } from './store.ts';

/**
 * Bilingual FTS5 lexical search, selective context retrieval, and focused-document detection.
 *
 * Chinese has no spaces, so each Han character is indexed as its own token and
 * queried as a phrase ("合 同"), matching 1–2 char terms (钱, 合同).
 * Portuguese words are matched accent-insensitively with stemmed prefix queries.
 */

const HAN_CHAR_G = /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/gu;
const HAN_RUN_G = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu;
const WORD_G = /[\p{L}\p{N}]+/gu;

const PT_STOPWORDS = new Set(
  (
    'a o e é de da do das dos em no na nos nas um uma uns umas para pra por com sem que se ele ela eles elas ' +
    'eu tu voce voces nos isso isto esse essa este esta aquele aquela ao aos as os mas ou como mais muito ' +
    'ja nao sim foi ser ter tem sao esta estao vai vou the and sobre qual quais quando onde quem porque ' +
    'disse falou dizer ontem hoje amanha aqui la tambem entao ate seu sua seus suas meu minha'
  ).split(/\s+/),
);

const ZH_STOPCHARS = new Set('的了是我你他她它在吗呢吧啊和也就都这那有不个们么什'.split(''));

const SEARCH_LIMIT = 20;
/** Dedicated token margin for full extracted images/documents (outside the ordinary conversation budget). */
const FULL_MEDIA_TOKEN_BUDGET = 24_000;

/** Normalizes text for FTS5 indexing: spaces around each Han character. */
export function toIndexText(text: string): string {
  return text.replace(HAN_CHAR_G, ' $1 ').replace(/\s+/g, ' ').trim();
}

/** Extracts candidate search terms (single non-stop Han char, bigrams for 2+ Han runs without stop pairs, and meaningful Latin words). */
export function extractTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const run of text.match(HAN_RUN_G) ?? []) {
    const chars = [...run];
    if (chars.length === 1) {
      if (!ZH_STOPCHARS.has(run)) terms.add(run);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        const a = chars[i]!;
        const b = chars[i + 1]!;
        if (ZH_STOPCHARS.has(a) && ZH_STOPCHARS.has(b)) continue;
        terms.add(`${a}${b}`);
      }
    }
  }
  const latinOnly = text.replace(HAN_RUN_G, ' ');
  for (const w of latinOnly.match(WORD_G) ?? []) {
    const f = fold(w);
    if (f.length >= 3 && !PT_STOPWORDS.has(f)) terms.add(f);
    else if (/^\d{2,}$/.test(f)) terms.add(f);
  }
  return [...terms];
}

const quote = (s: string): string => `"${s.replace(/"/g, '""')}"`;
const spaced = (han: string): string => [...han].join(' ');

function stemLatin(word: string): string {
  if (word.length >= 6 && /(oes|aes|ais|eis|ao)$/u.test(word)) {
    return word.replace(/(oes|aes|ais|eis|ao)$/u, '');
  }
  if (word.length >= 5 && /([rsz])es$/u.test(word)) {
    return word.replace(/([rsz])es$/u, '$1');
  }
  let stem = word;
  if (stem.length >= 5 && stem.endsWith('s')) stem = stem.slice(0, -1);
  if (stem.length >= 5 && (stem.endsWith('a') || stem.endsWith('o'))) stem = stem.slice(0, -1);
  return stem;
}

/** Builds an FTS5 OR query directly from extracted terms. */
export function buildFtsQuery(terms: readonly string[], maxClauses = 40): string | null {
  const clauses = new Set<string>();
  for (const term of terms) {
    for (const run of term.match(HAN_RUN_G) ?? []) {
      if ([...run].length === 1 && ZH_STOPCHARS.has(run)) continue;
      clauses.add(quote(spaced(run)));
    }
    const latin = term.replace(HAN_RUN_G, ' ');
    for (const w of latin.match(WORD_G) ?? []) {
      const f = fold(w);
      if (f.length < 2 || PT_STOPWORDS.has(f)) continue;
      clauses.add(`${quote(stemLatin(f))}*`);
    }
  }
  if (clauses.size === 0) return null;
  return [...clauses].slice(0, maxClauses).join(' OR ');
}

interface FullMediaBudgetState {
  fullMediaIds: Set<number>;
  fullMediaTokens: number;
}

interface RetrievalInput {
  triggerMessage: StoredMessage;
  intent: Intent;
  targets?: readonly StoredMessage[];
  priorReply?: StoredMessage;
  notes?: readonly StoredNote[];
  terms: string[];
  /** Personal DM chats sharing the same private inbox (defaults to `[triggerMessage.chatId]`). */
  personalChatIds?: readonly string[];
  ice?: { id: string; groups: ReadonlyMap<string, string>; named: readonly string[] };
  readable?: (m: StoredMessage) => boolean;
}

function matchesTopic(text: string, terms: readonly string[]): boolean {
  const normalized = fold(text);
  return terms.some((term) => normalized.includes(term));
}

function hasHumanAttachmentExtract(message: StoredMessage): boolean {
  return !message.isBot && isMediaAttachmentKind(message.kind) && Boolean(message.mediaText?.trim());
}

/** Audio transcripts stay integral; human images/documents use only their short summary in background history. */
function summaryBody(message: StoredMessage): string {
  const mediaPart = hasHumanAttachmentExtract(message) ? mediaExtractSummary(message.mediaText) : message.mediaText;
  return [message.mediaName, message.text, mediaPart].filter(Boolean).join(' ');
}

function fullBody(message: StoredMessage): string {
  return [message.mediaName, message.text, message.mediaText].filter(Boolean).join(' ');
}

/** Single admission & token-accounting gate for promoting an extracted human image/document into the dedicated full-media margin. */
function chargeFullMedia(
  state: FullMediaBudgetState,
  m: StoredMessage,
  prevInContext: StoredMessage | undefined,
  group: string | undefined,
  required = false,
): number | null {
  if (!hasHumanAttachmentExtract(m) || state.fullMediaIds.has(m.id)) return 0;
  const cost = prevInContext
    ? Math.max(0, estimateTokens(m.mediaText) - estimateTokens(hasHumanAttachmentExtract(prevInContext) ? mediaExtractSummary(prevInContext.mediaText) : null))
    : 14 + estimateTokens(fullBody(m)) + estimateTokens(group);
  if (!required && state.fullMediaTokens > 0 && state.fullMediaTokens + cost > FULL_MEDIA_TOKEN_BUDGET) return null;
  state.fullMediaIds.add(m.id);
  state.fullMediaTokens += cost;
  return cost;
}

/** Merges newly extracted or focused media into the retrieved context using the single full-media budget gate. */
export function mergeFullMedia(
  ctx: {
    messages: StoredMessage[];
    sourceIds: number[];
    groupNames: Record<string, string>;
    fullMediaIds: Set<number>;
    fullMediaTokens: number;
    estimatedTokens: number;
  },
  updatedMessages: readonly StoredMessage[],
  groups: ReadonlyMap<string, string>,
  promoteIds?: readonly number[],
): void {
  const byId = new Map(ctx.messages.map((m) => [m.id, m]));
  const promoteSet = promoteIds ? new Set(promoteIds) : null;
  for (const m of updatedMessages) {
    const prev = byId.get(m.id);
    byId.set(m.id, m);
    if (!ctx.sourceIds.includes(m.id)) ctx.sourceIds.push(m.id);
    const group = groups.get(m.chatId);
    if (group) ctx.groupNames[m.chatId] = group;
    if (!promoteSet || promoteSet.has(m.id)) {
      const delta = chargeFullMedia(ctx, m, prev, group, false);
      if (delta !== null && delta > 0) ctx.estimatedTokens += delta;
    }
  }
  ctx.messages = [...byId.values()].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
}

/** Identifies readable documents currently in focus (direct targets, prior bot reply/sources, adjacent upload, or promoted context). */
export function findFocusedDocuments(
  store: Store,
  input: {
    triggerId: number;
    hasQuote: boolean;
    targetRef: TargetRef;
    targets: readonly StoredMessage[];
    priorReply?: StoredMessage;
    personalChatIds: readonly string[];
    contextualExtractedDocs: boolean;
    contextMessages: readonly StoredMessage[];
    fullMediaIds: ReadonlySet<number>;
    readable: (m: StoredMessage) => boolean;
  },
): { focusedDocs: StoredMessage[]; hasDocument: boolean } {
  const { triggerId, hasQuote, targetRef, targets, priorReply, personalChatIds, contextualExtractedDocs, contextMessages, fullMediaIds, readable } = input;
  const priorReq = priorReply ? store.requestByResponseMessage(priorReply.id) : null;
  const isReadableDoc = (m: StoredMessage | null | undefined): m is StoredMessage =>
    Boolean(m && m.kind === 'document' && m.mediaStatus !== 'skipped' && readable(m));

  const latestBefore = store.recentBefore(personalChatIds, triggerId, 1)[0];

  const directReplyToBot = Boolean(priorReply && targets.some((m) => m.isBot && m.id === priorReply.id));
  const adjacentPriorReply = Boolean(priorReply && latestBefore?.id === priorReply.id);
  const focusedById = new Map<number, StoredMessage>();
  const addFocused = (m: StoredMessage | null | undefined) => {
    if (isReadableDoc(m) && !focusedById.has(m.id)) focusedById.set(m.id, m);
  };

  if (priorReq?.targetMessageId && (directReplyToBot || adjacentPriorReply)) {
    addFocused(store.getMessage(priorReq.targetMessageId));
  }
  if (!hasQuote && targetRef.kind === 'none' && targets.length === 0 && latestBefore && !latestBefore.isBot) {
    addFocused(latestBefore);
  }
  if (priorReq && (directReplyToBot || (adjacentPriorReply && priorReply?.kind === 'document'))) {
    for (const doc of priorReq.sources
      .map((id) => store.getMessage(id))
      .filter((m): m is StoredMessage => isReadableDoc(m) && !m.isBot && Boolean(m.mediaText))
      .sort((a, b) => b.timestamp - a.timestamp || b.id - a.id)) {
      addFocused(doc);
    }
  }

  const focusedDocs = [...focusedById.values()];
  const hasDocument =
    (priorReply?.kind === 'document' && (directReplyToBot || adjacentPriorReply)) ||
    targets.some((m) => m.kind === 'document') ||
    contextualExtractedDocs ||
    contextMessages.some((m) => m.kind === 'document' && fullMediaIds.has(m.id)) ||
    focusedDocs.length > 0;

  return { focusedDocs, hasDocument };
}

/** Keep the evidence for each note even when the original itself does not need to be quoted. */
export function retrieveContext(store: Store, cfg: Config['retrieval'], input: RetrievalInput) {
  const { triggerMessage, intent, terms, targets = [], priorReply, ice } = input;
  const { chatId } = triggerMessage;
  const personalChats = input.personalChatIds?.length ? [...new Set(input.personalChatIds)] : [chatId];
  const crossChat = Boolean(ice || personalChats.length > 1);
  const readable = input.readable ?? ((m: StoredMessage) => m.chatId === chatId);
  const target = targets[0];
  const history = intent !== 'translate';
  const picked = new Map<number, StoredMessage>();
  const fullState: FullMediaBudgetState = { fullMediaIds: new Set<number>(), fullMediaTokens: 0 };
  const evidence = new Set<number>();
  const memory: string[] = [];
  const groupNames: Record<string, string> = {};
  let conversationTokens = 0;

  function add(m: StoredMessage | null, opts: { required?: boolean; fullMedia?: boolean } = {}) {
    const { required = false, fullMedia = false } = opts;
    if (!m || (!required && m.id === triggerMessage.id) || !readable(m)) return;
    const group = ice?.groups.get(m.chatId);
    const existing = picked.get(m.id);
    if (existing) {
      if (fullMedia) chargeFullMedia(fullState, m, existing, group, required);
      return;
    }
    const baseCost = 14 + estimateTokens(summaryBody(m)) + estimateTokens(group);
    if (!required && conversationTokens + baseCost > cfg.contextTokenBudget) {
      if (!fullMedia || !hasHumanAttachmentExtract(m)) return;
      if (chargeFullMedia(fullState, m, undefined, group, false) === null) return;
      if (group) groupNames[m.chatId] = group;
      picked.set(m.id, m);
      evidence.add(m.id);
      return;
    }
    if (group) groupNames[m.chatId] = group;
    picked.set(m.id, m);
    conversationTokens += baseCost;
    evidence.add(m.id);
    if (fullMedia) chargeFullMedia(fullState, m, m, group, required);
    if (crossChat && m.isBot) {
      for (const id of store.requestByResponseMessage(m.id)?.sources ?? []) {
        if (store.getMessage(id)?.chatId !== chatId) evidence.add(id);
      }
    }
  }

  for (const m of targets) add(m, { required: true, fullMedia: true });
  const prior = priorReply && store.requestByResponseMessage(priorReply.id);

  const markRelevance = (scope: string, notes: readonly StoredNote[]) =>
    notes.map((note) => ({ scope, note, relevant: matchesTopic(note.text, terms) }));
  const notes = markRelevance(chatId, input.notes ?? []);
  const searchGroupIds = ice ? (ice.named.length > 0 ? ice.named : [...ice.groups.keys()]) : [];
  const query = history ? buildFtsQuery(terms) : null;
  const hits = query && searchGroupIds.length
    ? store.search(searchGroupIds, query, SEARCH_LIMIT, {
        audience: ice!.id, terms, since: triggerMessage.timestamp - 86_400_000,
      })
    : [];
  const related = new Set(hits.map((m) => m.chatId));
  if (ice && history) {
    for (const id of prior?.sources ?? []) {
      const origin = store.getMessage(id)?.chatId;
      if (origin && ice.groups.has(origin)) related.add(origin);
    }
    for (const scope of searchGroupIds) {
      const visible = store.memory(scope)?.notes.filter((note) => note.audience === ice.id) ?? [];
      const candidates = markRelevance(scope, visible);
      if (ice.named.includes(scope) || candidates.some((n) => n.relevant)) related.add(scope);
      if (related.has(scope)) notes.push(...candidates);
    }
  }

  // Protect the latest human update before a large memory or old sources can fill the prompt.
  const recentLimit = history ? cfg.recentMessages : Math.min(cfg.recentMessages, 6);
  const personalRecent = store.recentBefore(personalChats, triggerMessage.id, recentLimit);
  add(personalRecent.findLast((m) => !m.isBot) ?? null);
  const relatedRecent: StoredMessage[] = [];
  for (const id of related) {
    if (personalChats.includes(id)) continue;
    const window = store.recentBefore(id, triggerMessage.id, recentLimit, ice?.id);
    add(window.findLast((m) => !m.isBot) ?? null);
    relatedRecent.push(...window);
  }

  const originals: StoredMessage[] = [];
  notes.sort((a, b) => Number(b.relevant) - Number(a.relevant));
  for (const { scope, note, relevant } of notes) {
    const sources = note.sources.map((id) => store.getMessage(id));
    if (!sources.every((m): m is StoredMessage => !!m && readable(m))) continue;
    const line = `[${ice?.groups.get(scope) ?? 'conversa'} #${note.sources.join(',#')}] ${note.text}`;
    const cost = estimateTokens(line);
    if (conversationTokens + cost > cfg.contextTokenBudget) continue;
    memory.push(line);
    conversationTokens += cost;
    for (const id of note.sources) evidence.add(id);
    if (history && relevant) originals.push(...sources);
  }

  if (priorReply) add(priorReply);
  if (prior?.targetMessageId) add(store.getMessage(prior.targetMessageId));
  if (target) {
    for (const m of store.neighbors(chatId, target.id, history ? 3 : 2)) add(m);
  }
  const personalNewest = [...personalRecent].reverse();
  if (relatedRecent.length > 0) {
    relatedRecent.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);
    const personalKeep = ice?.named.length
      ? Math.min(personalNewest.length, Math.min(6, Math.floor(recentLimit / 3)))
      : Math.min(personalNewest.length, Math.floor(recentLimit / 2));
    const relatedCap = Math.max(1, recentLimit - personalKeep);
    const relatedSlice = relatedRecent.slice(0, relatedCap);
    for (const m of relatedSlice) add(m);
    for (const m of personalNewest.slice(0, Math.max(personalKeep, recentLimit - relatedSlice.length))) add(m);
  } else {
    for (const m of personalNewest) add(m);
  }
  for (const hit of hits) add(hit, { fullMedia: true });
  for (const m of originals) add(m);
  // An explicit continuation can also require older originals from the previous reply.
  if (prior && (!ice || target)) {
    for (const id of prior.sources) add(store.getMessage(id));
  }

  if (history) {
    if (query) {
      for (const m of store.search(personalChats, query, SEARCH_LIMIT)) add(m, { fullMedia: true });
    }
    // Only quoted, previous and forwarded content adds terms beyond the request itself (summary only for human attachments).
    const extra = targets.filter((m) => m.id !== triggerMessage.id || m.isForwarded).flatMap((m) => extractTerms(summaryBody(m)));
    const extraQuery = extra.length ? buildFtsQuery(extra) : null;
    if (extraQuery) for (const m of store.search(personalChats, extraQuery, SEARCH_LIMIT)) add(m);
  }
  const messages = [...picked.values()].sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
  return {
    messages,
    memory,
    groupNames,
    sourceIds: [...evidence],
    fullMediaIds: fullState.fullMediaIds,
    fullMediaTokens: fullState.fullMediaTokens,
    estimatedTokens: conversationTokens + fullState.fullMediaTokens,
  };
}
