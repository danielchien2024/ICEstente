import type { Config } from '../config.ts';
import { mediaExtractSummary } from '../domain/media.ts';
import { estimateTokens, fold } from '../domain/text.ts';
import type { Intent, StoredMessage } from '../domain/types.ts';
import { buildFtsQuery, extractTerms } from './search.ts';
import type { Store, StoredNote } from './store.ts';

const SEARCH_LIMIT = 20;
/** Dedicated token margin for full extracted media (outside the 6,000-token ordinary conversation budget). */
const FULL_MEDIA_TOKEN_BUDGET = 24_000;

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
  expandedTerms?: readonly string[];
}

export function matchesTopic(text: string, terms: readonly string[]): boolean {
  const normalized = fold(text);
  return terms.some(term => normalized.includes(term));
}

function summaryBody(message: StoredMessage): string {
  const extract = message.isBot ? message.mediaExtract : mediaExtractSummary(message.mediaExtract);
  return [message.mediaName, message.text, message.transcript, extract].filter(Boolean).join(' ');
}

function fullBody(message: StoredMessage): string {
  return [message.mediaName, message.text, message.transcript, message.mediaExtract].filter(Boolean).join(' ');
}

function hasHumanExtract(message: StoredMessage): boolean {
  return !message.isBot && Boolean(message.mediaExtract?.trim());
}

/** Single admission & token-accounting gate for promoting an extracted human media item into the dedicated full-media margin. */
function chargeFullMedia(
  state: FullMediaBudgetState,
  m: StoredMessage,
  prevInContext: StoredMessage | undefined,
  group: string | undefined,
  required = false,
): number | null {
  if (!hasHumanExtract(m) || state.fullMediaIds.has(m.id)) return 0;
  const cost = prevInContext
    ? Math.max(0, estimateTokens(m.mediaExtract) - estimateTokens(hasHumanExtract(prevInContext) ? mediaExtractSummary(prevInContext.mediaExtract) : null))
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
      if (!fullMedia || !hasHumanExtract(m)) return;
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
    notes.map(note => ({ scope, note, relevant: matchesTopic(note.text, terms) }));
  const notes = markRelevance(chatId, input.notes ?? []);
  const query = history ? buildFtsQuery(terms) : null;
  const hits = query && ice?.groups.size ? store.search([...ice.groups.keys()], query, SEARCH_LIMIT, {
    audience: ice.id, terms, since: triggerMessage.timestamp - 86_400_000,
  }) : [];
  const related = new Set(hits.map(m => m.chatId));
  if (ice && history) {
    for (const id of prior?.sources ?? []) {
      const origin = store.getMessage(id)?.chatId;
      if (origin && ice.groups.has(origin)) related.add(origin);
    }
    for (const scope of ice.groups.keys()) {
      const visible = store.memory(scope)?.notes.filter(note => note.audience === ice.id) ?? [];
      const candidates = markRelevance(scope, visible);
      if (ice.named.includes(scope) || candidates.some(n => n.relevant)) related.add(scope);
      if (related.has(scope)) notes.push(...candidates);
    }
  }

  // Protect the latest human update before a large memory or old sources can fill the prompt.
  const recent: StoredMessage[] = [];
  const recentLimit = history ? cfg.recentMessages : Math.min(cfg.recentMessages, 6);
  let latestPersonalHuman: StoredMessage | null = null;
  for (const id of personalChats) {
    const window = store.recentBefore(id, triggerMessage.id, recentLimit, undefined);
    const lastHuman = window.findLast(m => !m.isBot) ?? null;
    if (
      lastHuman &&
      (!latestPersonalHuman ||
        lastHuman.timestamp > latestPersonalHuman.timestamp ||
        (lastHuman.timestamp === latestPersonalHuman.timestamp && lastHuman.id > latestPersonalHuman.id))
    ) {
      latestPersonalHuman = lastHuman;
    }
    recent.push(...window);
  }
  add(latestPersonalHuman);
  for (const id of related) {
    if (personalChats.includes(id)) continue;
    const window = store.recentBefore(id, triggerMessage.id, recentLimit, ice?.id);
    add(window.findLast(m => !m.isBot) ?? null);
    recent.push(...window);
  }

  const originals: StoredMessage[] = [];
  notes.sort((a, b) => Number(b.relevant) - Number(a.relevant));
  for (const { scope, note, relevant } of notes) {
    const sources = note.sources.map(id => store.getMessage(id));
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
  recent.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);
  for (const m of recent.slice(0, recentLimit)) add(m);
  for (const hit of hits) add(hit, { fullMedia: true });
  for (const m of originals) add(m);
  // An explicit continuation can also require older originals from the previous reply.
  if (prior && (!ice || target)) {
    for (const id of prior.sources) add(store.getMessage(id));
  }

  if (history) {
    const questionQuery = input.expandedTerms?.length ? buildFtsQuery([...terms, ...input.expandedTerms]) : query;
    if (questionQuery) {
      for (const m of store.search(personalChats, questionQuery, SEARCH_LIMIT)) add(m, { fullMedia: true });
    }
    // Only quoted, previous and forwarded content adds terms beyond the request itself (summary only for media).
    const extra = targets.filter(m => m.id !== triggerMessage.id || m.isForwarded).flatMap(m => extractTerms(summaryBody(m)));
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
