import { createHash } from 'node:crypto';
import { callPaid, GEMINI_MEDIA_MODEL, GEMINI_MODEL, type BudgetDenyReason, type BudgetLedger, type PaidWork } from '../budget.ts';
import type { Config } from '../config.ts';
import { createLocalClock, type LocalClock } from '../domain/local-clock.ts';
import {
  capMediaExtract,
  classifyMediaAttachment,
  decodeTextMedia,
  isMediaAttachmentKind,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  mediaExtractSummary,
  resolveMediaSpec,
} from '../domain/media.ts';
import { detectLang, estimateTokens } from '../domain/text.ts';
import type { InboundMessage, MediaStatus, StoredMessage } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import { readStatusCode, sanitizeError } from '../ops/logger.ts';
import { MediaTooLargeError, type Clock, type LlmPort, type Logger, type MediaSelectionCandidate, type WhatsAppPort } from './ports.ts';

const AUDIO_TOKENS_PER_SECOND = 32;
const AUDIO_RETRY_BACKOFF_MS = [30_000, 90_000] as const;
const EXTRACT_MAX_OUTPUT_TOKENS = 10_240;
const SELECT_MAX_OUTPUT_TOKENS = 256;
const MAX_CONTEXTUAL_MEDIA_SELECT = 3;
export const PENDING_MEDIA_WINDOW_MS = 72 * 60 * 60 * 1000;
const MAX_SELECTION_CANDIDATES = 12;

const PERMANENT_DOWNLOAD_RE = /\b(403|404|410)\b|gone|expired|not found|empty media key|invalid media|bad decrypt|decrypt|mac mismatch|corrupt/i;

interface MediaAttemptResult {
  message: StoredMessage | null;
  status: 'done' | 'skipped' | 'deferred_budget' | 'unauthorized' | 'failed' | 'unavailable';
  reason?: string;
  maxMb?: number;
  reused?: boolean;
  transient?: boolean;
  budgetReason?: BudgetDenyReason;
  stopQueue?: boolean;
}

interface TargetMediaSummary {
  targets: StoredMessage[];
  extractedIds: number[];
  tooLargeMaxMb: number | null;
  unsupportedCount: number;
  failedCount: number;
  unauthorized: boolean;
  budgetDenied?: BudgetDenyReason;
}

interface ContextualMediaResult {
  status: 'ok' | 'unauthorized' | 'budget_denied';
  budgetReason?: BudgetDenyReason;
  updatedMessages: StoredMessage[];
  extractedIds: number[];
}

interface InitialMediaMeta {
  mediaRef: string | null;
  mediaMime: string | null;
  mediaName: string | null;
  mediaBytes: number | null;
  mediaStatus: MediaStatus;
}

/** Single arrival metadata classifier for audio, images, documents, and unsupported media (0 downloads). */
export function initialMediaMeta(msg: InboundMessage, audioCfg: Config['audio']): InitialMediaMeta {
  if (msg.kind === 'audio') {
    if (!msg.audio || audioCfg.mode === 'off' || msg.audio.seconds > audioCfg.maxSeconds) {
      return { mediaRef: null, mediaMime: msg.audio?.mimeType ?? null, mediaName: null, mediaBytes: null, mediaStatus: 'skipped' };
    }
    return {
      mediaRef: msg.audio.mediaRef,
      mediaMime: msg.audio.mimeType,
      mediaName: null,
      mediaBytes: null,
      mediaStatus: audioCfg.mode === 'eager' ? 'pending' : 'none',
    };
  }
  if (!isMediaAttachmentKind(msg.kind)) {
    const skipped = msg.kind === 'video' || msg.kind === 'other';
    return { mediaRef: null, mediaMime: null, mediaName: null, mediaBytes: null, mediaStatus: skipped ? 'skipped' : 'none' };
  }
  const info = msg.media;
  if (!info) return { mediaRef: null, mediaMime: null, mediaName: null, mediaBytes: null, mediaStatus: 'skipped' };
  const fileName = info.fileName?.trim() || null;
  const fileBytes = info.fileBytes ?? null;
  const decision = classifyMediaAttachment(msg.kind, info.mimeType, fileName, fileBytes);
  if (!decision.supported) {
    return { mediaRef: null, mediaMime: decision.mimeType || null, mediaName: fileName, mediaBytes: fileBytes, mediaStatus: 'skipped' };
  }
  return {
    mediaRef: info.mediaRef ?? null,
    mediaMime: decision.spec.mimeType,
    mediaName: fileName,
    mediaBytes: fileBytes,
    mediaStatus: info.mediaRef ? 'none' : 'skipped',
  };
}

function isPermanentDownloadError(err: unknown): boolean {
  const status = readStatusCode(err);
  if (status === 403 || status === 404 || status === 410) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return PERMANENT_DOWNLOAD_RE.test(msg);
}

/**
 * Unified media service handling:
 * - Audio transcription (passive eager queue + on-demand, 30s/90s retry backoff, `gemini-4-hydrogen`).
 * - Image/document extraction & contextual selection (strictly on-demand, concurrency cap = 1, `gemini-4-neon`/`gemini-4-hydrogen`).
 * Shares in-flight tracking, `kind`-scoped SHA-256 deduplication, and single `wa.downloadMedia`.
 */
export class MediaService {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly llm: LlmPort;
  private readonly budget: BudgetLedger;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly localClock: LocalClock;
  private readonly isPaused: () => boolean;
  private readonly onAudioCompleted: (msg: StoredMessage) => void;
  private readonly isChatActive: (chatId: string) => Promise<boolean>;

  private readonly inFlight = new Map<number, Promise<MediaAttemptResult>>();
  private readonly byHash = new Map<string, Promise<MediaAttemptResult>>();
  private attachmentSlotBusy = false;
  private readonly attachmentSlotWaiters: Array<() => void> = [];

  constructor(deps: {
    store: Store;
    wa: WhatsAppPort;
    llm: LlmPort;
    budget: BudgetLedger;
    config: Config;
    clock: Clock;
    log: Logger;
    isPaused: () => boolean;
    onAudioCompleted: (msg: StoredMessage) => void;
    isChatActive: (chatId: string) => Promise<boolean>;
  }) {
    this.store = deps.store;
    this.wa = deps.wa;
    this.llm = deps.llm;
    this.budget = deps.budget;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.localClock = createLocalClock(deps.config.timeZone);
    this.isPaused = deps.isPaused;
    this.onAudioCompleted = deps.onAudioCompleted;
    this.isChatActive = deps.isChatActive;
  }

  /** Waits for all running audio transcriptions and media extractions to settle (graceful shutdown). */
  async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  // ---------------------------------------------------------------- audio transcription
  /** Ensures a specific audio message is transcribed once (interactive priority). */
  async ensureTranscribed(messageId: number, work: PaidWork = { admitted: false, costMicros: 0 }): Promise<MediaAttemptResult> {
    const existing = this.inFlight.get(messageId);
    if (existing) {
      const result = await existing;
      if (result.status !== 'deferred_budget' || !work.admitted) return result;
    }
    const claimed = this.store.claimAudio(messageId);
    if (claimed) return this.trackAudio(claimed, false, work);
    const message = this.store.getMessage(messageId);
    return { message, status: message?.mediaStatus === 'done' ? 'done' : 'unavailable' };
  }

  /** Sequentially drains pending passive audio transcriptions with monotonic cursor (never loops). */
  async drainAudioQueue(): Promise<number> {
    if (this.isPaused() || this.config.audio.mode !== 'eager') return 0;
    let processed = 0;
    let cursorId = 0;

    while (!this.isPaused()) {
      const claimed = this.store.claimNextAudio(this.clock.now(), cursorId);
      if (!claimed) break;
      cursorId = claimed.id;
      const result = await this.trackAudio(claimed, true);
      if (result.status === 'done') processed++;
      if (result.status === 'deferred_budget' || result.stopQueue) break;
    }
    return processed;
  }

  private trackAudio(msg: StoredMessage, passive: boolean, work: PaidWork = { admitted: false, costMicros: 0 }): Promise<MediaAttemptResult> {
    const p = this.runClaimedAudio(msg, passive, work).finally(() => this.inFlight.delete(msg.id));
    this.inFlight.set(msg.id, p);
    return p;
  }

  private failAudio(msg: StoredMessage, retryable: boolean) {
    const delay = AUDIO_RETRY_BACKOFF_MS[msg.mediaAttempts];
    const retryAt = retryable && delay ? this.clock.now() + delay : null;
    return { message: this.store.failAudio(msg.id, retryAt), retryAt };
  }

  private async runClaimedAudio(msg: StoredMessage, passive: boolean, work: PaidWork): Promise<MediaAttemptResult> {
    const fallbackStatus: MediaStatus = this.config.audio.mode === 'eager' ? 'pending' : 'none';
    if (!(await this.isChatActive(msg.chatId))) {
      this.store.releaseMedia(msg.id, fallbackStatus);
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    let payload: { bytes: Uint8Array; mimeType: string } | null = null;
    let downloadFailed = false;
    try {
      payload = msg.mediaRef ? await this.wa.downloadMedia(msg.mediaRef) : null;
    } catch (err) {
      downloadFailed = true;
      this.log.warn('transcribe.download_error', { messageId: msg.id, ...sanitizeError(err) });
    }

    if (!(await this.isChatActive(msg.chatId))) {
      this.store.releaseMedia(msg.id, fallbackStatus);
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }
    if (!payload) {
      return { message: this.failAudio(msg, downloadFailed).message, status: 'unavailable' };
    }

    const sha256 = createHash('sha256').update(payload.bytes).digest('hex');
    const hashKey = `audio:${sha256}`;
    while (this.byHash.has(hashKey)) {
      await this.byHash.get(hashKey);
      if (!(await this.isChatActive(msg.chatId))) {
        this.store.releaseMedia(msg.id, fallbackStatus);
        return { message: msg, status: 'unauthorized' };
      }
    }

    const cached = this.store.findMediaByHash('audio', sha256);
    if (cached) {
      this.store.completeAudio(msg.id, cached.text, cached.lang, sha256);
      this.onAudioCompleted(msg);
      if (!msg.isForwarded && cached.lang !== 'und') this.store.bumpLang(msg.senderId, msg.senderName, cached.lang, this.clock.now());
      this.log.info('transcribe.reused_hash', { messageId: msg.id, chatId: msg.chatId, lang: cached.lang });
      return { message: this.store.getMessage(msg.id), status: 'done', reused: true };
    }

    const pending = this.transcribeAudioBytes(msg, payload, sha256, passive, work);
    this.byHash.set(hashKey, pending);
    try {
      return await pending;
    } finally {
      this.byHash.delete(hashKey);
    }
  }

  private async transcribeAudioBytes(
    msg: StoredMessage,
    payload: { bytes: Uint8Array; mimeType: string },
    sha256: string,
    passive: boolean,
    work: PaidWork,
  ): Promise<MediaAttemptResult> {
    const model = GEMINI_MODEL;
    const seconds = Math.max(1, msg.audioSeconds ?? 30);
    const audioInputTokens = Math.ceil(seconds * AUDIO_TOKENS_PER_SECOND);
    const maxOutputTokens = Math.min(8192, Math.max(2048, Math.ceil(seconds * 15)));

    const step = await callPaid(
      this.budget,
      this.clock,
      () => this.isChatActive(msg.chatId),
      work,
      {
        task: 'transcribe',
        model,
        passive,
        estimate: { inputTokens: audioInputTokens + 200, audioInputTokens, outputTokens: maxOutputTokens },
        ref: 'msg:' + msg.id,
      },
      () => this.llm.transcribe({ audio: payload.bytes, mimeType: payload.mimeType, model, maxOutputTokens }),
    );

    if (step.ok) {
      const out = step.output;
      const lang = out.lang === 'und' ? detectLang(out.text) : out.lang;
      this.store.completeAudio(msg.id, out.text, lang, sha256);
      this.onAudioCompleted(msg);
      if (!msg.isForwarded && lang !== 'und') this.store.bumpLang(msg.senderId, msg.senderName, lang, this.clock.now());
      this.log.info('transcribe.done', {
        messageId: msg.id,
        chatId: msg.chatId,
        lang,
        attempt: msg.mediaAttempts + 1,
        recovered: msg.mediaAttempts > 0,
        ...out.usage,
        costMicros: step.costMicros,
        transcript: out.text,
      });
      return { message: this.store.getMessage(msg.id), status: 'done' };
    }

    if (step.kind !== 'llm_error') {
      this.store.releaseMedia(msg.id, this.config.audio.mode === 'eager' ? 'pending' : 'none');
      if (step.kind === 'config_error') this.log.error('transcribe.budget_config_error', { messageId: msg.id, reason: step.reason });
      if (step.kind === 'budget_denied') return { message: msg, status: 'deferred_budget', budgetReason: step.reason };
      return { message: msg, status: step.kind === 'unauthorized' ? 'unauthorized' : 'failed', stopQueue: true };
    }

    const { message, retryAt } = this.failAudio(msg, step.retryable);
    this.log.warn('transcribe.failed', {
      messageId: msg.id,
      attempt: message.mediaAttempts,
      nextStatus: message.mediaStatus,
      nextRetryAt: retryAt,
      possiblyBilled: step.possiblyBilled,
      error: step.error,
    });
    return { message, status: 'failed' };
  }

  // ---------------------------------------------------------------- on-demand image & document extraction
  /** Ensures a single image/document message is extracted once on demand (concurrency cap = 1). */
  async ensureExtracted(
    messageId: number,
    work: PaidWork,
    authorized: () => Promise<boolean>,
  ): Promise<MediaAttemptResult> {
    const existing = this.inFlight.get(messageId);
    if (existing) {
      const res = await existing;
      if (res.status !== 'deferred_budget' || !work.admitted) return res;
    }

    const current = this.store.getMessage(messageId);
    if (!current || !isMediaAttachmentKind(current.kind)) {
      return { message: current, status: 'unavailable', reason: 'not_media' };
    }
    if (current.mediaStatus === 'done' && current.mediaText) {
      return { message: current, status: 'done', reused: true };
    }
    if (current.mediaStatus === 'skipped') {
      const check = classifyMediaAttachment(current.kind, current.mediaMime, current.mediaName, current.mediaBytes);
      return {
        message: current,
        status: 'skipped',
        reason: check.supported ? 'unsupported_format' : check.reason,
        ...(check.supported ? {} : check.maxMb ? { maxMb: check.maxMb } : {}),
      };
    }

    const claimed = this.store.claimAttachment(messageId);
    if (!claimed) {
      const fresh = this.store.getMessage(messageId);
      if (fresh?.mediaStatus === 'done' && fresh.mediaText) return { message: fresh, status: 'done', reused: true };
      return { message: fresh, status: 'unavailable', reason: 'no_media_ref' };
    }

    const p = this.withAttachmentSlot(() => this.runClaimedAttachment(claimed, work, authorized)).finally(() => {
      this.inFlight.delete(messageId);
    });
    this.inFlight.set(messageId, p);
    return p;
  }

  /** Extracts all directly targeted image/document messages sequentially. */
  async extractTargets(
    targets: readonly StoredMessage[],
    work: PaidWork,
    authorizedFor: (msg: StoredMessage) => Promise<boolean>,
  ): Promise<TargetMediaSummary> {
    const updated = [...targets];
    const extractedIds: number[] = [];
    let tooLargeMaxMb: number | null = null;
    let unsupportedCount = 0;
    let failedCount = 0;

    for (let i = 0; i < updated.length; i++) {
      const item = updated[i]!;
      if (!isMediaAttachmentKind(item.kind)) continue;
      if (item.mediaStatus === 'done' && item.mediaText) continue;

      if (item.mediaStatus === 'skipped') {
        const check = classifyMediaAttachment(item.kind, item.mediaMime, item.mediaName, item.mediaBytes);
        if (!check.supported && check.reason === 'too_large') tooLargeMaxMb = check.maxMb ?? 12;
        else unsupportedCount++;
        continue;
      }
      if (!item.mediaRef) {
        if (item.mediaStatus === 'failed') failedCount++;
        else unsupportedCount++;
        continue;
      }

      const res = await this.ensureExtracted(item.id, work, () => authorizedFor(item));
      if (res.message) updated[i] = res.message;
      if (res.status === 'unauthorized') {
        return { targets: updated, extractedIds, tooLargeMaxMb, unsupportedCount, failedCount, unauthorized: true };
      }
      if (res.status === 'deferred_budget' && res.budgetReason) {
        return {
          targets: updated,
          extractedIds,
          tooLargeMaxMb,
          unsupportedCount,
          failedCount,
          unauthorized: false,
          budgetDenied: res.budgetReason,
        };
      }
      if (res.status === 'done') {
        extractedIds.push(item.id);
      } else if (res.status === 'skipped') {
        if (res.reason === 'too_large') tooLargeMaxMb = res.maxMb ?? 12;
        else unsupportedCount++;
      } else {
        failedCount++;
      }
    }

    return { targets: updated, extractedIds, tooLargeMaxMb, unsupportedCount, failedCount, unauthorized: false };
  }

  /**
   * For unquoted questions: finds eligible unopened images/documents in context or authorized chats (72h window),
   * uses `gemini-4-hydrogen` to select at most 3 relevant files, and extracts them with `gemini-4-neon`.
   */
  async selectAndExtractContextual(input: {
    requestId: number;
    chatId: string;
    triggerId: number;
    requestTimestamp: number;
    query: string;
    context: readonly StoredMessage[];
    groupNames: Readonly<Record<string, string>>;
    candidateChatIds: readonly string[];
    iceAudience?: { localChatIds: readonly string[]; iceId: string };
    readable: (m: StoredMessage) => boolean;
    formatSender: (m: StoredMessage) => string;
    authorizedForIds: (ids: readonly number[]) => Promise<boolean>;
    work: PaidWork;
  }): Promise<ContextualMediaResult> {
    if (!input.query.trim()) return { status: 'ok', updatedMessages: [], extractedIds: [] };

    const isEligiblePending = (m: StoredMessage): boolean =>
      isMediaAttachmentKind(m.kind) &&
      m.mediaStatus === 'none' &&
      m.mediaRef !== null &&
      m.id !== input.triggerId &&
      input.readable(m);

    const seen = new Set<number>();
    const fromContext: StoredMessage[] = [];
    for (const m of input.context) {
      if (isEligiblePending(m) && !seen.has(m.id)) {
        seen.add(m.id);
        fromContext.push(m);
      }
    }
    fromContext.sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);

    const fromRecent: StoredMessage[] = [];
    const sinceTs = input.requestTimestamp - PENDING_MEDIA_WINDOW_MS;
    for (const m of this.store.recentPendingMedia(
      input.candidateChatIds,
      input.triggerId,
      MAX_SELECTION_CANDIDATES,
      sinceTs,
      input.iceAudience,
    )) {
      if (isEligiblePending(m) && !seen.has(m.id)) {
        seen.add(m.id);
        fromRecent.push(m);
      }
    }

    const candidates = [...fromContext, ...fromRecent]
      .slice(0, MAX_SELECTION_CANDIDATES)
      .sort((a, b) => b.timestamp - a.timestamp || b.id - a.id);

    if (candidates.length === 0) return { status: 'ok', updatedMessages: [], extractedIds: [] };

    const candidateIds = candidates.map((c) => c.id);
    const selectionCandidates: MediaSelectionCandidate[] = candidates.map((m) => {
      const group = input.groupNames[m.chatId];
      return {
        id: m.id,
        date: this.localClock.formatDateTime(m.timestamp),
        ...(group ? { chatName: group } : {}),
        sender: input.formatSender(m),
        kind: m.kind as 'image' | 'document',
        fileName: m.mediaName,
        mimeType: m.mediaMime,
        bytes: m.mediaBytes,
        caption: m.text,
      };
    });

    const recentContext = input.context
      .filter((m) => m.text?.trim() || m.mediaText?.trim())
      .slice(-6)
      .map((m) => {
        const who = input.formatSender(m);
        const mediaPart = !m.isBot && isMediaAttachmentKind(m.kind) ? mediaExtractSummary(m.mediaText) : m.mediaText;
        const body = (mediaPart ?? m.text ?? '').slice(0, 160);
        return `[#${m.id} | ${who}] ${body}`;
      });

    const startedAt = this.clock.now();
    const estInput =
      350 +
      estimateTokens(input.query) +
      estimateTokens(JSON.stringify(selectionCandidates)) +
      estimateTokens(recentContext.join('\n'));

    const step = await callPaid(
      this.budget,
      this.clock,
      () => input.authorizedForIds(candidateIds),
      input.work,
      {
        task: 'select_media',
        model: GEMINI_MODEL,
        passive: false,
        estimate: { inputTokens: estInput, outputTokens: SELECT_MAX_OUTPUT_TOKENS },
        ref: `sel:${input.requestId}`,
      },
      () =>
        this.llm.selectMedia({
          query: input.query,
          recentContext,
          candidates: selectionCandidates,
          maxSelect: MAX_CONTEXTUAL_MEDIA_SELECT,
          model: GEMINI_MODEL,
          maxOutputTokens: SELECT_MAX_OUTPUT_TOKENS,
        }),
    );

    if (!step.ok) {
      if (step.kind === 'unauthorized') return { status: 'unauthorized', updatedMessages: [], extractedIds: [] };
      if (step.kind === 'budget_denied') {
        return { status: 'budget_denied', budgetReason: step.reason, updatedMessages: [], extractedIds: [] };
      }
      this.log.warn('media.select_failed', {
        requestId: input.requestId,
        chatId: input.chatId,
        reason: step.kind,
        ...(step.kind === 'llm_error' ? sanitizeError(step.error) : {}),
      });
      return { status: 'ok', updatedMessages: [], extractedIds: [] };
    }

    const allowed = new Set(candidateIds);
    const chosenIds = [...new Set(step.output.selectedIds.filter((id) => allowed.has(id)))].slice(0, MAX_CONTEXTUAL_MEDIA_SELECT);
    this.log.info('media.selected', {
      requestId: input.requestId,
      chatId: input.chatId,
      candidateCount: candidates.length,
      selectedCount: chosenIds.length,
      latencyMs: this.clock.now() - startedAt,
      ...step.output.usage,
      costMicros: step.costMicros,
    });

    if (chosenIds.length === 0) return { status: 'ok', updatedMessages: [], extractedIds: [] };

    const updatedMessages: StoredMessage[] = [];
    const extractedIds: number[] = [];
    for (const id of chosenIds) {
      const res = await this.ensureExtracted(id, input.work, () => input.authorizedForIds([id]));
      if (res.status === 'unauthorized') return { status: 'unauthorized', updatedMessages, extractedIds };
      if (res.status === 'deferred_budget' && res.budgetReason) {
        return { status: 'budget_denied', budgetReason: res.budgetReason, updatedMessages, extractedIds };
      }
      if (res.message) {
        updatedMessages.push(res.status === 'failed' ? { ...res.message, mediaStatus: 'failed' } : res.message);
      }
      if (res.status === 'done') extractedIds.push(id);
    }

    return { status: 'ok', updatedMessages, extractedIds };
  }

  private async withAttachmentSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.attachmentSlotBusy) {
      await new Promise<void>((resolve) => this.attachmentSlotWaiters.push(resolve));
    }
    this.attachmentSlotBusy = true;
    try {
      return await fn();
    } finally {
      this.attachmentSlotBusy = false;
      this.attachmentSlotWaiters.shift()?.();
    }
  }

  private async runClaimedAttachment(
    msg: StoredMessage,
    work: PaidWork,
    authorized: () => Promise<boolean>,
  ): Promise<MediaAttemptResult> {
    const startedAt = this.clock.now();
    if (!(await authorized())) {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    const preSpec = resolveMediaSpec(msg.kind, msg.mediaMime, msg.mediaName);
    const maxBytes = preSpec?.maxBytes ?? (msg.kind === 'image' ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES);
    const maxMb = preSpec?.maxMb ?? (msg.kind === 'image' ? 6 : 12);

    let payload: { bytes: Uint8Array; mimeType: string } | null = null;
    try {
      payload = msg.mediaRef ? await this.wa.downloadMedia(msg.mediaRef, { maxBytes }) : null;
    } catch (err) {
      if (err instanceof MediaTooLargeError) {
        this.store.skipMedia(msg.id, err.receivedBytes);
        this.log.info('media.skipped_size', {
          messageId: msg.id,
          chatId: msg.chatId,
          kind: msg.kind,
          mimeType: preSpec?.mimeType ?? msg.mediaMime,
          bytes: err.receivedBytes,
          maxBytes: err.maxBytes,
        });
        return { message: this.store.getMessage(msg.id), status: 'skipped', reason: 'too_large', maxMb };
      }
      const permanent = isPermanentDownloadError(err);
      const updated = this.store.failAttachment(msg.id, permanent);
      this.log.warn('media.extract_failed', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: msg.mediaMime,
        bytes: msg.mediaBytes,
        transient: !permanent,
        reason: 'download_error',
        ...sanitizeError(err, msg.mediaName),
      });
      return { message: updated, status: 'failed', reason: 'download_error', transient: !permanent };
    }

    if (!(await authorized())) {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }

    if (!payload) {
      const updated = this.store.failAttachment(msg.id, true);
      this.log.warn('media.extract_failed', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: msg.mediaMime,
        bytes: msg.mediaBytes,
        transient: false,
        reason: 'invalid_media_ref',
      });
      return { message: updated, status: 'unavailable', reason: 'invalid_media_ref', transient: false };
    }

    const bytes = payload.bytes;
    const spec = resolveMediaSpec(msg.kind, msg.mediaMime ?? payload.mimeType, msg.mediaName);
    if (!spec) {
      this.store.skipMedia(msg.id, bytes.byteLength);
      return { message: this.store.getMessage(msg.id), status: 'skipped', reason: 'unsupported_format' };
    }
    if (bytes.byteLength > spec.maxBytes) {
      this.store.skipMedia(msg.id, bytes.byteLength);
      this.log.info('media.skipped_size', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: spec.mimeType,
        bytes: bytes.byteLength,
        maxBytes: spec.maxBytes,
      });
      return { message: this.store.getMessage(msg.id), status: 'skipped', reason: 'too_large', maxMb: spec.maxMb };
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const hashKey = `${msg.kind}:${sha256}`;
    while (this.byHash.has(hashKey)) {
      await this.byHash.get(hashKey);
      if (!(await authorized())) {
        this.store.releaseMedia(msg.id, 'none');
        return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
      }
    }

    const cached = this.store.findMediaByHash(msg.kind, sha256);
    if (cached) {
      this.store.completeAttachment(msg.id, cached.text, sha256, bytes.byteLength);
      this.log.info('media.reused_hash', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType: spec.mimeType,
        bytes: bytes.byteLength,
        latencyMs: this.clock.now() - startedAt,
      });
      return { message: this.store.getMessage(msg.id), status: 'done', reused: true };
    }

    const pending = this.extractAttachmentPayload(msg, bytes, spec, sha256, work, authorized, startedAt);
    this.byHash.set(hashKey, pending);
    try {
      return await pending;
    } finally {
      this.byHash.delete(hashKey);
    }
  }

  private async extractAttachmentPayload(
    msg: StoredMessage,
    bytes: Uint8Array,
    spec: NonNullable<ReturnType<typeof resolveMediaSpec>>,
    sha256: string,
    work: PaidWork,
    authorized: () => Promise<boolean>,
    startedAt: number,
  ): Promise<MediaAttemptResult> {
    const kind = msg.kind as 'image' | 'document';

    if (spec.delivery === 'text') {
      const decoded = decodeTextMedia(bytes);
      if (decoded.corrupted) {
        const updated = this.store.failAttachment(msg.id, true);
        this.log.warn('media.extract_failed', {
          messageId: msg.id,
          chatId: msg.chatId,
          kind,
          mimeType: spec.mimeType,
          bytes: bytes.byteLength,
          transient: false,
          reason: 'corrupted_text',
        });
        return { message: updated, status: 'failed', reason: 'corrupted_text', transient: false };
      }
      if (!decoded.text) {
        this.store.completeAttachment(
          msg.id,
          'Tipo: arquivo de texto\nResumo: arquivo vazio (sem conteúdo legível).',
          sha256,
          bytes.byteLength,
        );
        return { message: this.store.getMessage(msg.id), status: 'done' };
      }

      const estInput = 400 + estimateTokens(decoded.text);
      const step = await callPaid(
        this.budget,
        this.clock,
        authorized,
        work,
        {
          task: 'extract_media',
          model: GEMINI_MEDIA_MODEL,
          passive: false,
          estimate: { inputTokens: estInput, outputTokens: EXTRACT_MAX_OUTPUT_TOKENS },
          ref: `media:${msg.id}`,
        },
        () =>
          this.llm.extractMedia({
            kind,
            mimeType: spec.mimeType,
            textContent: decoded.text,
            textTruncated: decoded.truncated,
            textStats: {
              keptLines: decoded.keptLines,
              totalLines: decoded.totalLines,
              keptChars: decoded.keptChars,
              totalChars: decoded.totalChars,
            },
            model: GEMINI_MEDIA_MODEL,
            maxOutputTokens: EXTRACT_MAX_OUTPUT_TOKENS,
          }),
      );
      return this.finishPaidExtract(msg, spec.mimeType, bytes.byteLength, sha256, startedAt, step, decoded.truncated);
    }

    const estInput =
      kind === 'image'
        ? 1400
        : Math.max(1500, Math.min(30_000, Math.ceil(bytes.byteLength / 300)));
    const step = await callPaid(
      this.budget,
      this.clock,
      authorized,
      work,
      {
        task: 'extract_media',
        model: GEMINI_MEDIA_MODEL,
        passive: false,
        estimate: { inputTokens: estInput, outputTokens: EXTRACT_MAX_OUTPUT_TOKENS },
        ref: `media:${msg.id}`,
      },
      () =>
        this.llm.extractMedia({
          kind,
          mimeType: spec.mimeType,
          data: bytes,
          model: GEMINI_MEDIA_MODEL,
          maxOutputTokens: EXTRACT_MAX_OUTPUT_TOKENS,
        }),
    );
    return this.finishPaidExtract(msg, spec.mimeType, bytes.byteLength, sha256, startedAt, step);
  }

  private finishPaidExtract(
    msg: StoredMessage,
    mimeType: string,
    byteLength: number,
    sha256: string,
    startedAt: number,
    step: Awaited<ReturnType<typeof callPaid<{ extract: string; usage: { inputTokens: number; outputTokens: number; thoughtsTokens?: number }; truncated?: boolean }>>>,
    inputTruncated = false,
  ): MediaAttemptResult {
    if (step.ok) {
      const capped = capMediaExtract(step.output.extract, step.output.truncated === true || inputTruncated);
      this.store.completeAttachment(msg.id, capped.extract, sha256, byteLength);
      this.log.info('media.extracted', {
        messageId: msg.id,
        chatId: msg.chatId,
        kind: msg.kind,
        mimeType,
        bytes: byteLength,
        latencyMs: this.clock.now() - startedAt,
        truncated: capped.truncated,
        ...step.output.usage,
        costMicros: step.costMicros,
        extract: capped.extract,
      });
      return { message: this.store.getMessage(msg.id), status: 'done' };
    }

    if (step.kind === 'unauthorized') {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'unauthorized' };
    }
    if (step.kind === 'budget_denied') {
      this.store.releaseMedia(msg.id, 'none');
      return { message: this.store.getMessage(msg.id), status: 'deferred_budget', budgetReason: step.reason };
    }
    if (step.kind === 'config_error') {
      this.store.releaseMedia(msg.id, 'none');
      this.log.error('media.budget_config_error', { messageId: msg.id, reason: step.reason });
      return { message: this.store.getMessage(msg.id), status: 'failed', reason: step.reason, transient: true };
    }

    const permanent = !step.retryable;
    const updated = this.store.failAttachment(msg.id, permanent);
    this.log.warn('media.extract_failed', {
      messageId: msg.id,
      chatId: msg.chatId,
      kind: msg.kind,
      mimeType,
      bytes: byteLength,
      transient: !permanent,
      possiblyBilled: step.possiblyBilled,
      reason: 'llm_error',
      ...sanitizeError(step.error, msg.mediaName),
    });
    return { message: updated, status: 'failed', reason: 'llm_error', transient: !permanent };
  }
}
