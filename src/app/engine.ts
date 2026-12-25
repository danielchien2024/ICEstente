import { callPaid, GEMINI_MODEL, type BudgetDenyReason, type BudgetLedger, type PaidWork } from '../budget.ts';
import type { Config } from '../config.ts';
import {
  detectFileGenerationIntent,
  FILE_GEN_MAX_OUTPUT_TOKENS,
  finalizeGeneratedFileReply,
  type BuiltGeneratedFile,
} from '../domain/file-gen.ts';
import { refIds } from '../domain/identity.ts';
import {
  audioUnavailableReply,
  budgetExceededReply,
  classifyInteraction,
  errorReply,
  introReply,
  mediaTooLargeReply,
  mediaUnavailableReply,
  normalizeFeedbackEmoji,
  resolveResponseLang,
  truncatedNotice,
  unsupportedMediaReply,
} from '../domain/interaction.ts';
import { inferMediaLang, isMediaAttachmentKind, mediaExtractSummary } from '../domain/media.ts';
import type { ScheduleTarget } from '../domain/personal.ts';
import { detectLang, estimateTokens, fold, truncate } from '../domain/text.ts';
import type {
  DetectedLang,
  FeedbackEmoji,
  InboundCall,
  InboundMessage,
  InboundReaction,
  Intent,
  Lang,
  ParticipantRole,
  StoredMessage,
  TargetRef,
} from '../domain/types.ts';
import { transaction } from '../memory/database.ts';
import { extractTerms, findFocusedDocuments, mergeFullMedia, retrieveContext } from '../memory/retrieval.ts';
import { isPersonalMemoryScope, type ChatStatus, type RequestStatus, type Store } from '../memory/store.ts';
import { AuthService, type AccessScope, type ParticipantChange } from './auth-service.ts';
import { initialMediaMeta, MediaService } from './media-service.ts';
import { MemoryWorker } from './memory-worker.ts';
import { PersonalService } from './personal-service.ts';
import type { Clock, LlmPort, Logger, RespondOutput, WhatsAppPort } from './ports.ts';

type MessageOutcome =
  | { status: 'ignored'; reason: string }
  | { status: 'duplicate'; messageId: number }
  | { status: 'stored_silent'; messageId: number }
  | { status: 'batched'; messageId: number }
  | { status: 'help_replied'; responseWaId: string }
  | { status: 'task_replied'; responseWaId: string }
  | { status: 'schedule_replied'; responseWaId: string }
  | { status: 'denied'; requestId: number; reason: string }
  | { status: 'replied'; requestId: number; responseWaId: string; responseLang: Lang; sources: number[]; costMicros: number }
  | { status: 'failed'; requestId: number; reason: string };

type ReactionOutcome =
  | { status: 'ignored'; reason: string }
  | { status: 'recorded'; messageId: number; requestId: number | null; emoji: FeedbackEmoji; role: ParticipantRole }
  | { status: 'removed'; messageId: number };

interface RecoveryReport {
  staleReservationsSettled: number;
  staleTranscriptsRequeued: number;
  staleMediaRequeued: number;
  staleRequestsExpired: number;
}

const MAX_INSTRUCTION_CHARS = 2000;
const REQUEST_MAX_AGE_MS = 10 * 60_000;
const PROMPT_OVERHEAD_TOKENS = 800;
const LLM_MAX_ATTEMPTS = 2;
const MAX_BATCH_MESSAGES = 10;
const MAX_BATCH_WAIT_MS = 12_000;
const MAX_CONCURRENT_REQUESTS = 3;
const FOLLOW_UP_WINDOW_MS = 5 * 60_000;
const SILENT_CONSOLIDATE_THRESHOLD = 30;

type MemoryAction =
  | { mode: 'activate'; scope: string; extraIds: readonly number[] }
  | { mode: 'seen'; ownOnly: boolean };

function isUnsupportedMedia(m: StoredMessage, triggerId: number): boolean {
  if (m.kind === 'text' || m.kind === 'audio' || m.mediaText) return false;
  const unsupported = m.kind === 'video' || m.kind === 'other' || m.mediaStatus === 'skipped';
  if (!unsupported) return false;
  const isOwnTrigger = m.id === triggerId && !m.isForwarded;
  return isOwnTrigger || !m.text?.trim();
}

function inferMessageLang(m: StoredMessage): DetectedLang {
  if (m.lang === 'pt' || m.lang === 'zh') return m.lang;
  if (m.kind === 'image' || m.kind === 'document' || m.kind === 'video') {
    return inferMediaLang(m.mediaText, m.mediaName);
  }
  return 'und';
}

interface PendingForwardBatch {
  chatId: string;
  senderId: string;
  messageIds: number[];
  lastMsg: InboundMessage;
  firstAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface RequestInput {
  requestId: number;
  triggerId: number;
  msg: InboundMessage;
  senderId: string;
  intent: Intent;
  instruction: string;
  targetRef: TargetRef;
  batchTargetIds?: readonly number[];
}

/**
 * Core application engine (100% offline-testable via WhatsAppPort & LlmPort).
 * Coordinates presence authorization, silent tracking, unified audio/media processing,
 * personal tasks/schedules, DM forward batching, per-chat serialization, retrieval, budgeting, and replies.
 */
export class ICEstenteEngine {
  readonly auth: AuthService;
  readonly memory: MemoryWorker;
  readonly media: MediaService;
  readonly personal: PersonalService;
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly llm: LlmPort;
  private readonly budget: BudgetLedger;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly pendingBatches = new Map<string, PendingForwardBatch>();
  private readonly chatChains = new Map<string, Promise<unknown>>();
  private activeRequests = 0;
  private readonly requestWaiters: Array<() => void> = [];
  private stopping = false;

  constructor(deps: {
    store: Store;
    wa: WhatsAppPort;
    llm: LlmPort;
    budget: BudgetLedger;
    config: Config;
    clock: Clock;
    log: Logger;
  }) {
    this.store = deps.store;
    this.wa = deps.wa;
    this.llm = deps.llm;
    this.budget = deps.budget;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.auth = new AuthService(deps);
    const paused = () => this.stopping || !this.auth.isConnected();
    this.memory = new MemoryWorker({ ...deps, auth: this.auth, paused });
    this.media = new MediaService({
      ...deps,
      isPaused: paused,
      onAudioCompleted: (msg) => {
        const scope = this.store.getChat(msg.chatId)?.memoryScope;
        if (scope && !(msg.isForwarded && isPersonalMemoryScope(scope))) this.memory.wake(scope);
      },
      isChatActive: (chatId) => this.auth.isChatAuthorized(chatId),
    });
    this.personal = new PersonalService({
      ...deps,
      auth: this.auth,
      isStopping: () => this.stopping,
      enqueueChatTask: (chatId, fn) => this.enqueueChatTask(chatId, fn),
      sendAndStore: (chatId, text, authorized) => this.sendAndStoreReply(chatId, text, undefined, authorized),
    });
  }

  /** Startup recovery (single instance): reconciles orphaned reservations, audio/media jobs, pending requests, and active groups. */
  recover(): RecoveryReport {
    const now = this.clock.now();
    this.auth.onDisconnect();
    const staleReservationsSettled = this.budget.reconcileStale(now);
    const recoveredMedia = this.store.recoverStaleMedia(this.config.audio.mode === 'eager' ? 'pending' : 'none');
    const staleRequestsExpired = this.store.expirePendingRequests(now, 'interrupted_on_restart');
    const report: RecoveryReport = {
      staleReservationsSettled,
      staleTranscriptsRequeued: recoveredMedia.audio,
      staleMediaRequeued: recoveredMedia.media,
      staleRequestsExpired,
    };
    this.log.info('engine.recovered', { ...report });
    return report;
  }

  /** Rejects 1:1, group, and video calls when possible; silently ignores otherwise. */
  async onCall(call: InboundCall): Promise<boolean> {
    if (!this.config.rejectCalls) return false;
    try {
      const rejected = await this.wa.rejectCall(call.callId, call.from.jid);
      this.log.info('call.handled', { callId: call.callId, isGroup: call.isGroup, isVideo: call.isVideo, rejected });
      return rejected;
    } catch (err) {
      this.log.warn('call.reject_failed', { callId: call.callId, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  /** Passively records/updates/removes 👍 and 👎 reactions on persisted bot messages in active authorized chats. */
  async onReaction(reaction: InboundReaction): Promise<ReactionOutcome> {
    if (this.stopping) return { status: 'ignored', reason: 'shutting_down' };
    if (reaction.fromMe) return { status: 'ignored', reason: 'from_me' };
    if (reaction.chatId === 'status@broadcast') return { status: 'ignored', reason: 'status_broadcast' };
    if (!this.auth.isConnected()) return { status: 'ignored', reason: 'disconnected' };

    const target = this.store.getMessageByWaId(reaction.chatId, reaction.targetMessageId);
    if (!target || !target.isBot) return { status: 'ignored', reason: 'not_bot_message' };

    if (reaction.chatType === 'direct' && !this.auth.checkDirectSender(reaction.sender).authorized) {
      return { status: 'ignored', reason: 'unauthorized_dm' };
    }
    if (!(await this.auth.isChatAuthorized(reaction.chatId))) {
      return { status: 'ignored', reason: this.unauthorizedReason() };
    }

    const now = this.clock.now();
    if (this.auth.includesBot([reaction.sender], now)) return { status: 'ignored', reason: 'from_me' };
    const resolved = this.store.resolve(reaction.sender, now);
    const ids = refIds(reaction.sender);
    const aliases = [resolved.jid, ...(ids.lid ? [ids.lid] : [])];
    const role = this.auth.participantRole(reaction.sender);
    const emoji = normalizeFeedbackEmoji(reaction.emoji);

    if (!emoji) {
      const removed = this.store.deleteReaction(target.id, resolved.personId, aliases, resolved.phone);
      if (removed) {
        this.log.info('reaction.removed', { chatId: reaction.chatId, messageId: target.id, participantRole: role });
        return { status: 'removed', messageId: target.id };
      }
      return { status: 'ignored', reason: 'unsupported_emoji' };
    }

    const req = this.store.requestByResponseMessage(target.id);
    const requestId = req?.id ?? null;
    const timestamp = reaction.timestamp || now;
    this.store.upsertReaction(
      {
        chatId: reaction.chatId,
        messageId: target.id,
        requestId,
        participantId: resolved.personId,
        participantRole: role,
        emoji,
        timestamp,
      },
      aliases,
      resolved.phone,
    );
    this.log.info('reaction.recorded', {
      chatId: reaction.chatId,
      messageId: target.id,
      requestId,
      participantRole: role,
      emoji,
    });
    return { status: 'recorded', messageId: target.id, requestId, emoji, role };
  }

  async onParticipantsChanged(chatId: string, change?: ParticipantChange): Promise<ChatStatus> {
    const botAdded = change?.action === 'add' && this.auth.includesBot(change.participants);
    if (!botAdded) return this.auth.onParticipantsChanged(chatId, change);
    return this.enqueueChatTask(chatId, async () => {
      const prevStatus = this.store.getChat(chatId)?.status ?? 'unknown';
      const status = await this.auth.onParticipantsChanged(chatId, change);
      if (prevStatus !== 'active' && status === 'active' && !this.stopping) {
        const sent = await this.sendAndStoreReply(chatId, introReply(this.config.botName));
        if (sent.status === 'sent') this.log.info('group.intro_sent', { chatId, waId: sent.waId });
      }
      return status;
    });
  }

  onDisconnect(): void {
    this.auth.onDisconnect();
  }

  async onReconnect(): Promise<void> {
    await this.auth.onReconnect();
    this.memory.wake();
    await this.personal.runMaintenance();
  }

  /** Stops accepting new messages and passive transcriptions while letting in-flight work finish. */
  beginShutdown(): void {
    this.stopping = true;
  }

  /** Periodic engine maintenance (unauthorized group leaves, task reminders, and scheduled messages). */
  async runMaintenance(): Promise<void> {
    await this.auth.processPendingLeaves();
    await this.personal.runMaintenance();
  }

  async drainTranscriptions(): Promise<number> {
    return this.media.drainAudioQueue();
  }

  /** Flushes pending DM forward batches and waits for queued requests and active media/memory work to settle. */
  async flushBatches(): Promise<MessageOutcome[]> {
    const outcomes: MessageOutcome[] = [];
    const results = await Promise.allSettled([...this.pendingBatches.keys()].map((chatId) => this.flushChatBatch(chatId)));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) outcomes.push(r.value);
    }
    while (this.chatChains.size > 0) {
      await Promise.allSettled([...this.chatChains.values()]);
    }
    await this.media.waitForInFlight();
    await this.memory.idle();
    return outcomes;
  }

  /** Main entry point for every normalized inbound message. */
  async onMessage(msg: InboundMessage): Promise<MessageOutcome> {
    if (this.stopping) return { status: 'ignored', reason: 'shutting_down' };
    if (msg.fromMe) return { status: 'ignored', reason: 'from_me' };
    if (msg.chatId === 'status@broadcast') return { status: 'ignored', reason: 'status_broadcast' };
    if (msg.kind === 'sticker') return { status: 'ignored', reason: 'sticker' };

    const now = this.clock.now();
    let senderId: string;

    if (msg.chatType === 'direct') {
      const check = this.auth.checkDirectSender(msg.sender);
      if (!check.authorized) return { status: 'ignored', reason: 'unauthorized_dm' };
      senderId = check.identity.personId;
      this.store.ensureChat(msg.chatId, 'direct', msg.chatName ?? msg.senderName ?? null, now);
      this.store.setChatStatus(msg.chatId, 'active', null, now);
      const personalOutcome = await this.personal.tryHandleDirectMessage(msg, senderId, now, () => {
        if (this.pendingBatches.has(msg.chatId)) void this.flushChatBatch(msg.chatId);
      });
      if (personalOutcome) return personalOutcome;
    } else {
      const status = await this.auth.checkGroupForMessage(msg.chatId, msg.chatName, msg.offline ? undefined : msg.timestamp);
      if (status !== 'active') return { status: 'ignored', reason: `group_${status}` };
      senderId = this.store.resolve(msg.sender, now).personId;
    }

    if (msg.quoted?.sender) this.store.resolve(msg.quoted.sender, now);

    const interaction = msg.offline
      ? ({ type: 'none' } as const)
      : classifyInteraction(msg, { bot: this.wa.getBotIdentity(), chatType: msg.chatType });

    // Suppress redundant lone @mentions in DM while a forward batch or request is already processing.
    const isDmLoneMention =
      msg.chatType === 'direct' &&
      !msg.quoted &&
      interaction.type === 'request' &&
      interaction.intent === 'explain' &&
      interaction.instruction === '' &&
      interaction.target.kind === 'previous';
    if (isDmLoneMention && (this.pendingBatches.has(msg.chatId) || this.chatChains.has(msg.chatId))) {
      if (this.pendingBatches.has(msg.chatId)) void this.flushChatBatch(msg.chatId);
      this.log.debug('dm.mention_suppressed_while_processing', { chatId: msg.chatId, waId: msg.messageId });
      return { status: 'ignored', reason: 'mention_while_processing' };
    }

    const text = msg.text?.trim() ? msg.text : null;
    const lang = detectLang(text);
    const mediaMeta = initialMediaMeta(msg, this.config.audio);
    const inserted = this.store.insertMessage({
      chatId: msg.chatId,
      waId: msg.messageId,
      senderId,
      senderName: msg.senderName ?? null,
      timestamp: msg.timestamp,
      kind: msg.kind,
      text,
      lang,
      isBot: false,
      isForwarded: msg.isForwarded,
      audioSeconds: msg.audio?.seconds ?? null,
      mediaRef: mediaMeta.mediaRef,
      mediaMime: mediaMeta.mediaMime,
      mediaName: mediaMeta.mediaName,
      mediaBytes: mediaMeta.mediaBytes,
      mediaStatus: mediaMeta.mediaStatus,
    });

    if (!inserted.inserted) return { status: 'duplicate', messageId: inserted.id };
    if (!msg.isForwarded && lang !== 'und' && interaction.type !== 'help' && !(interaction.type === 'request' && interaction.instruction === '')) {
      this.store.bumpLang(senderId, msg.senderName ?? null, lang, now);
    }

    if (interaction.type === 'none') {
      if (
        msg.chatType === 'group' &&
        !msg.offline &&
        this.config.iceId &&
        this.store.hasIcePresence(msg.chatId, this.config.iceId) &&
        this.store.countUnseenHumanMessages(msg.chatId) >= SILENT_CONSOLIDATE_THRESHOLD
      ) {
        this.store.activateMemory(msg.chatId, msg.chatId, SILENT_CONSOLIDATE_THRESHOLD, []);
        this.memory.wake(msg.chatId);
      }
      return { status: 'stored_silent', messageId: inserted.id };
    }

    if (now - msg.timestamp > REQUEST_MAX_AGE_MS) return { status: 'ignored', reason: 'stale_message' };

    if (interaction.type === 'help') {
      return this.enqueueChatTask(msg.chatId, async () => {
        const sent = await this.sendAndStoreReply(msg.chatId, introReply(this.config.botName), msg.messageId);
        if (sent.status !== 'sent') {
          return { status: 'ignored', reason: sent.status === 'unauthorized' ? this.unauthorizedReason() : 'send_failed' };
        }
        this.log.info('help.replied', { chatId: msg.chatId, waId: sent.waId });
        return { status: 'help_replied', responseWaId: sent.waId };
      });
    }

    const instruction = truncate(interaction.instruction, MAX_INSTRUCTION_CHARS);

    if (msg.chatType === 'direct' && this.config.forwardBatchWindowMs > 0) {
      if (msg.isForwarded) return this.enqueueForwardBatch(msg, senderId, inserted.id, now, this.config.forwardBatchWindowMs);
      if (this.pendingBatches.has(msg.chatId)) void this.flushChatBatch(msg.chatId);
    }

    const req = this.store.insertRequest(
      {
        chatId: msg.chatId,
        triggerMessageId: inserted.id,
        requesterId: senderId,
        intent: interaction.intent,
        targetKind: interaction.target.kind,
      },
      now,
    );
    if (!req.inserted) return { status: 'duplicate', messageId: inserted.id };

    return this.enqueueChatTask(msg.chatId, () =>
      this.executeRequest({
        requestId: req.id,
        triggerId: inserted.id,
        msg,
        senderId,
        intent: interaction.intent,
        instruction,
        targetRef: interaction.target,
      }),
    );
  }

  private enqueueChatTask<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chatChains.get(chatId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.withRequestSlot(fn));
    this.chatChains.set(chatId, next);
    const cleanup = () => {
      if (this.chatChains.get(chatId) === next) this.chatChains.delete(chatId);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  private async withRequestSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.activeRequests >= MAX_CONCURRENT_REQUESTS) {
      await new Promise<void>((resolve) => this.requestWaiters.push(resolve));
    }
    this.activeRequests++;
    try {
      return await fn();
    } finally {
      this.activeRequests--;
      this.requestWaiters.shift()?.();
    }
  }

  private async enqueueForwardBatch(
    msg: InboundMessage,
    senderId: string,
    messageId: number,
    now: number,
    windowMs: number,
  ): Promise<MessageOutcome> {
    let batch = this.pendingBatches.get(msg.chatId);
    if (!batch) {
      batch = { chatId: msg.chatId, senderId, messageIds: [], lastMsg: msg, firstAt: now, timer: null };
      this.pendingBatches.set(msg.chatId, batch);
    }
    batch.messageIds.push(messageId);
    batch.lastMsg = msg;

    if (batch.messageIds.length >= MAX_BATCH_MESSAGES || now - batch.firstAt >= MAX_BATCH_WAIT_MS) {
      return (await this.flushChatBatch(msg.chatId)) ?? { status: 'batched', messageId };
    }
    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = setTimeout(() => void this.flushChatBatch(msg.chatId), windowMs);
    batch.timer.unref?.();
    return { status: 'batched', messageId };
  }

  private flushChatBatch(chatId: string): Promise<MessageOutcome | null> {
    const batch = this.pendingBatches.get(chatId);
    if (!batch) return Promise.resolve(null);
    this.pendingBatches.delete(chatId);
    if (batch.timer) clearTimeout(batch.timer);

    return this.enqueueChatTask(chatId, () => this.runForwardBatch(batch)).catch((err) => {
      this.log.error('batch.flush_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
      return null;
    });
  }

  private async runForwardBatch(batch: PendingForwardBatch): Promise<MessageOutcome> {
    if (!(await this.auth.isChatAuthorized(batch.chatId))) return { status: 'ignored', reason: this.unauthorizedReason() };

    const now = this.clock.now();
    const triggerId = batch.messageIds[batch.messageIds.length - 1]!;
    const intent: Intent = batch.messageIds.length === 1 && batch.lastMsg.kind === 'text' ? 'translate' : 'explain';
    const req = this.store.insertRequest(
      {
        chatId: batch.chatId,
        triggerMessageId: triggerId,
        requesterId: batch.senderId,
        intent,
        targetKind: batch.messageIds.length > 1 ? 'batch' : 'self',
      },
      now,
    );
    if (!req.inserted) return { status: 'duplicate', messageId: triggerId };

    this.log.debug('batch.flushed', { chatId: batch.chatId, requestId: req.id, intent, count: batch.messageIds.length });
    return this.executeRequest({
      requestId: req.id,
      triggerId,
      msg: batch.lastMsg,
      senderId: batch.senderId,
      intent,
      instruction: '',
      targetRef: { kind: 'self' },
      batchTargetIds: batch.messageIds,
    });
  }

  private async executeRequest(input: RequestInput): Promise<MessageOutcome> {
    try {
      return await this.runRequest(input);
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unexpected_error';
      this.log.error('request.unexpected_error', { requestId: input.requestId, chatId: input.msg.chatId, error: reason });
      if (this.store.getRequest(input.requestId)?.status === 'pending') {
        this.store.finishRequest(input.requestId, { status: 'failed', reason }, this.clock.now());
      }
      return { status: 'failed', requestId: input.requestId, reason };
    }
  }

  private async runRequest(input: RequestInput): Promise<MessageOutcome> {
    const { requestId, triggerId, msg, senderId, intent, instruction, targetRef, batchTargetIds } = input;
    const work: PaidWork = { admitted: false, costMicros: 0 };
    const finish = (
      status: Extract<RequestStatus, 'denied' | 'failed'>,
      reason: string,
      extra: { targetMessageId?: number | null; responseLang?: Lang; responseMessageId?: number | null; sources?: number[]; model?: string } = {},
    ): MessageOutcome => {
      this.store.finishRequest(requestId, { status, reason, costMicros: work.costMicros, ...extra }, this.clock.now());
      return { status, requestId, reason };
    };

    if (!(await this.auth.isChatAuthorized(msg.chatId))) return finish('denied', this.unauthorizedReason());
    const triggerMessage = this.store.getMessage(triggerId);
    if (!triggerMessage) return finish('failed', 'trigger_missing');

    // 1. Resolve principal scope & initial targets.
    const personalScope = msg.chatType === 'direct' ? this.auth.personalDirectScope(msg.chatId, senderId) : null;
    const accessScope: AccessScope =
      personalScope && personalScope === this.auth.iceMemoryScope
        ? 'ice'
        : personalScope && personalScope === this.auth.adminMemoryScope
          ? 'admin'
          : 'local';
    const privatePersonal = accessScope !== 'local';
    const memoryScope = personalScope ?? (msg.chatType === 'group' ? msg.chatId : undefined);
    const checkMemory = Boolean(memoryScope && (!privatePersonal || !msg.isForwarded));
    const dmLang: Lang = accessScope === 'ice' ? 'zh' : this.config.dmLang;

    const isBatch = !!batchTargetIds?.length;
    const single = isBatch ? null : this.resolveTarget(msg.chatId, triggerMessage, senderId, targetRef);
    let targets = (isBatch ? batchTargetIds.map((id) => this.store.getMessage(id)) : [single])
      .filter((m): m is StoredMessage => !!m && m.chatId === msg.chatId);
    if (
      !isBatch &&
      targetRef.kind === 'quoted' &&
      (msg.kind === 'audio' || isMediaAttachmentKind(msg.kind) || msg.kind === 'video') &&
      !msg.isForwarded
    ) {
      targets.push(triggerMessage);
    }

    // 2. Transcribe targeted audios once (reusing stored transcripts & SHA-256 cache).
    const audioPrep = await this.prepareTargetAudios(targets, work);
    targets = audioPrep.targets;
    if (audioPrep.unauthorized) return finish('denied', this.unauthorizedReason(), { targetMessageId: audioPrep.targetId });
    if (audioPrep.budgetDenied) {
      const responseLang = resolveResponseLang({ intent, instruction, chatType: msg.chatType, dmLang, requesterProfile: this.store.getProfile(senderId), targetLang: null });
      await this.maybeSendBudgetNotice(msg.chatId, responseLang, audioPrep.budgetDenied, msg.messageId);
      return finish('denied', audioPrep.budgetDenied, { targetMessageId: audioPrep.targetId, responseLang });
    }

    const transcribedTrigger = targets.find((m) => m.id === triggerId) ?? (triggerMessage.kind === 'audio' ? triggerMessage : null);
    const triggerAudioSkipped = triggerMessage.kind === 'audio' && transcribedTrigger?.mediaStatus === 'skipped';
    const triggerAudioFailed = triggerMessage.kind === 'audio' && !transcribedTrigger?.mediaText;
    const voice = !msg.isForwarded && triggerMessage.kind === 'audio' ? (transcribedTrigger?.mediaText?.trim() || null) : null;
    const queryText = instruction || voice || '';
    const effectiveIntent: Intent = voice && !instruction && intent === 'explain' ? 'ask' : intent;
    if (voice) targets = targets.filter((t) => t.id !== triggerId);

    // 3. Extract directly targeted images/documents on demand (`gemini-4-neon`, concurrency 1).
    const directMedia = await this.media.extractTargets(targets, work, () => this.auth.isChatAuthorized(msg.chatId));
    targets = directMedia.targets;
    const extractedIds = [...directMedia.extractedIds];
    if (directMedia.unauthorized) return finish('denied', this.unauthorizedReason(), { targetMessageId: targets[0]?.id ?? null });
    if (directMedia.budgetDenied) {
      const responseLang = resolveResponseLang({ intent: effectiveIntent, instruction: queryText, chatType: msg.chatType, dmLang, requesterProfile: this.store.getProfile(senderId), targetLang: null });
      await this.maybeSendBudgetNotice(msg.chatId, responseLang, directMedia.budgetDenied, msg.messageId);
      return finish('denied', directMedia.budgetDenied, { targetMessageId: targets[0]?.id ?? null, responseLang });
    }

    // 4. Resolve readable cross-chat groups, prior follow-up reply, and response language.
    const localOnly = !msg.quoted && msg.isForwarded;
    const personalChatIds = accessScope === 'admin' && !localOnly ? this.auth.adminDirectChatIds(msg.chatId) : [msg.chatId];
    const eligible = !localOnly ? await this.auth.accessibleGroups(accessScope) : [];
    const question = fold(queryText);
    const named = eligible.filter(({ name }) => name &&
      new RegExp(String.raw`(?<!\p{ID_Continue})${RegExp.escape(fold(name))}(?!\p{ID_Continue})`, 'u').test(question));
    const groups = new Map((named.length === 1 ? named : eligible).map((g) => [g.id, g.name ?? 'grupo sem nome']));
    const readable = this.auth.evidence(msg.chatId, accessScope, groups);

    targets = targets.filter(readable).map((m) => this.auth.contextMessage(m));
    const targetUnavailable = (targetRef.kind === 'quoted' || targetRef.kind === 'previous') && !targets.some((m) => m.id === single?.id);
    const safeFallback = targetUnavailable && !single ? this.quotedFallback(msg, effectiveIntent) : null;

    const implicit = !msg.quoted && ((effectiveIntent === 'ask' && !targets.length) ||
      (effectiveIntent === 'explain' && !queryText && targetRef.kind === 'previous'));
    const priorWindowLimit = effectiveIntent === 'ask' ? 2 : 1;
    const priorReply = implicit
      ? (personalChatIds.length > 1
          ? personalChatIds
              .flatMap((id) => this.store.recentBefore(id, triggerId, priorWindowLimit))
              .sort((a, b) => a.timestamp - b.timestamp || a.id - b.id)
              .slice(-priorWindowLimit)
          : this.store.recentBefore(msg.chatId, triggerId, priorWindowLimit)
        ).findLast((m) => m.isBot && triggerMessage.timestamp - m.timestamp <= FOLLOW_UP_WINDOW_MS && readable(m))
      : targets.find((m) => m.isBot);

    const primaryTarget = targets[0] ?? null;
    const targetLang = primaryTarget
      ? (targets.map(inferMessageLang).find((l) => l === 'pt' || l === 'zh') ?? inferMessageLang(primaryTarget))
      : detectLang(safeFallback);
    const requesterProfile = this.store.getProfile(senderId);
    const responseLang = resolveResponseLang({ intent: effectiveIntent, instruction: queryText, chatType: msg.chatType, dmLang, requesterProfile, targetLang });

    const reply = {
      requestId, chatId: msg.chatId, replyToWaId: msg.messageId, responseLang,
      targetMessageId: primaryTarget?.id ?? null,
    };

    // 5. Short-circuit deterministic media/audio failures without spending respond tokens.
    const shortCircuit = await this.checkMediaShortCircuit({
      reply, triggerId, targets, queryText,
      tooLargeMaxMb: directMedia.tooLargeMaxMb,
      failedMediaCount: directMedia.failedCount,
      skippedAudioCount: audioPrep.skippedCount,
      failedAudioCount: audioPrep.failedCount,
      triggerAudioSkipped,
      triggerAudioFailed,
      costMicros: work.costMicros,
      finish,
    });
    if (shortCircuit) return shortCircuit;

    // 6. Retrieve context, optionally open contextual media (<= 3), and detect focused documents.
    const notes = memoryScope ? this.store.memory(memoryScope)?.notes ?? [] : [];
    const ctx = retrieveContext(this.store, this.config.retrieval, {
      triggerMessage, intent: effectiveIntent, targets, priorReply, notes, terms: extractTerms(queryText), readable,
      personalChatIds,
      ice: privatePersonal && this.config.iceId ? { id: this.config.iceId, groups, named: named.map((g) => g.id) } : undefined,
    });

    let contextualExtractedDocs = false;
    if (!msg.quoted && !msg.isForwarded && queryText !== '' && !targets.some((t) => isMediaAttachmentKind(t.kind))) {
      const contextual = await this.media.selectAndExtractContextual({
        requestId,
        chatId: msg.chatId,
        triggerId,
        requestTimestamp: triggerMessage.timestamp,
        query: queryText,
        context: ctx.messages,
        groupNames: Object.fromEntries(groups),
        candidateChatIds: privatePersonal ? [...personalChatIds, ...groups.keys()] : [msg.chatId],
        iceAudience: privatePersonal && this.config.iceId ? { localChatIds: personalChatIds, iceId: this.config.iceId } : undefined,
        readable,
        formatSender: (m) => {
          const cm = this.auth.contextMessage(m);
          return cm.senderName || (cm.isBot ? this.config.botName : cm.senderId);
        },
        authorizedForIds: (ids) => this.auth.canUseSources(msg.chatId, accessScope, groups, ids),
        work,
      });
      if (contextual.status === 'unauthorized') {
        return finish('denied', this.unauthorizedReason(), { targetMessageId: primaryTarget?.id ?? null, responseLang });
      }
      if (contextual.status === 'budget_denied' && contextual.budgetReason) {
        await this.maybeSendBudgetNotice(msg.chatId, responseLang, contextual.budgetReason, msg.messageId);
        return finish('denied', contextual.budgetReason, { targetMessageId: primaryTarget?.id ?? null, responseLang });
      }
      if (contextual.updatedMessages.length > 0) {
        mergeFullMedia(ctx, contextual.updatedMessages, groups, contextual.extractedIds);
        contextualExtractedDocs = contextual.updatedMessages.some((m) => m.kind === 'document' && m.mediaStatus === 'done');
        for (const id of contextual.extractedIds) extractedIds.push(id);
      }
    }

    const { focusedDocs, hasDocument } = findFocusedDocuments(this.store, {
      triggerId, hasQuote: Boolean(msg.quoted), targetRef, targets, priorReply, personalChatIds,
      contextualExtractedDocs, contextMessages: ctx.messages, fullMediaIds: ctx.fullMediaIds, readable,
    });
    const fileIntent =
      !msg.isForwarded && queryText !== ''
        ? detectFileGenerationIntent(queryText, { hasDocument })
        : { active: false, requestedCsv: false };
    if (fileIntent.active) {
      const fullFocused = focusedDocs.filter((d) => !d.isBot && Boolean(d.mediaText));
      if (fullFocused.length > 0) mergeFullMedia(ctx, fullFocused, groups, fullFocused.map((d) => d.id));
    }

    // 7. Project context (keeping audio integral, summarizing non-promoted human attachments) and invoke Gemini.
    const evidenceAuthorized = () => this.auth.canUseSources(msg.chatId, accessScope, groups, ctx.sourceIds);
    const context = ctx.messages.map((m) => {
      const projected = this.auth.contextMessage(m);
      if (!projected.isBot && isMediaAttachmentKind(projected.kind) && projected.mediaText && !ctx.fullMediaIds.has(projected.id)) {
        return { ...projected, mediaText: mediaExtractSummary(projected.mediaText) };
      }
      return projected;
    });
    const requesterName =
      accessScope === 'ice' || (msg.chatType === 'group' && this.auth.isIce({ jid: senderId }))
        ? 'ICE'
        : msg.senderName ??
          requesterProfile?.displayName ??
          context.findLast((m) =>
            !m.isBot &&
            (m.senderId === senderId || (accessScope === 'admin' && this.auth.isAdmin({ jid: m.senderId }))) &&
            m.senderName,
          )?.senderName ??
          null;

    const openTasks = privatePersonal && !msg.isForwarded && memoryScope ? this.personal.promptTaskLines(memoryScope) : [];
    const scheduleTargets: ScheduleTarget[] | undefined =
      privatePersonal && !msg.isForwarded && (msg.kind === 'text' || msg.kind === 'audio') && memoryScope
        ? [
            { chatId: msg.chatId, type: 'direct', name: requesterName ?? (accessScope === 'ice' ? 'ICE' : 'DM') },
            ...eligible.map((g) => ({ chatId: g.id, type: 'group' as const, name: g.name ?? 'grupo sem nome' })),
          ]
        : undefined;

    const startedAt = this.clock.now();
    const gen = await this.generateReply({
      requestId, msg, intent: effectiveIntent, instruction: queryText, responseLang, requesterName,
      targets, safeFallback, targetUnavailable, context, ctx, openTasks, scheduleTargets,
      checkMemory, allowFile: fileIntent.active, evidenceAuthorized, work,
    });
    if (!gen.ok) {
      const meta = { targetMessageId: primaryTarget?.id ?? null, responseLang, sources: ctx.sourceIds, model: GEMINI_MODEL };
      if (gen.kind === 'budget_denied') await this.maybeSendBudgetNotice(msg.chatId, responseLang, gen.reason, msg.messageId);
      if (gen.kind === 'llm_failed') await this.sendAndStoreReply(msg.chatId, errorReply(responseLang), msg.messageId);
      return finish(gen.status, gen.reason, meta);
    }

    // 8. Finalize optional file/schedule outputs, send reply, and commit memory/request atomically.
    const finalOut = gen.output;
    const resolved = fileIntent.active
      ? finalizeGeneratedFileReply(finalOut, { lang: responseLang, requestedCsv: fileIntent.requestedCsv })
      : {
          text: finalOut.truncated ? `${finalOut.text}${truncatedNotice(responseLang)}` : finalOut.text,
          reason: finalOut.truncated ? 'truncated' : null,
          skipMemoryAction: false,
        };
    if (resolved.warning) {
      this.log.warn(resolved.warning.event, { requestId, chatId: msg.chatId, detail: resolved.warning.detail });
    }

    let registeredSchedule = null;
    if (scheduleTargets && finalOut.scheduledMessage && !finalOut.truncated && memoryScope) {
      const reg = await this.personal.tryRegisterScheduleFromModel({
        owner: memoryScope,
        chatId: msg.chatId,
        spec: finalOut.scheduledMessage,
        eligibleTargets: scheduleTargets,
        lang: responseLang,
      });
      if (reg) {
        registeredSchedule = reg.schedule;
        resolved.text = resolved.text ? `${resolved.text}\n\n${reg.confirmation}` : reg.confirmation;
      }
    }

    const extraMemoryIds: number[] = [];
    if (targetRef.kind === 'quoted' && single && !single.isBot && !notes.some((n) => n.sources.includes(single.id))) {
      extraMemoryIds.push(single.id);
    }
    for (const id of extractedIds) {
      if (!extraMemoryIds.includes(id) && this.store.getMessage(id)?.chatId === msg.chatId && !notes.some((n) => n.sources.includes(id))) {
        extraMemoryIds.push(id);
      }
    }
    const memoryAction: MemoryAction | undefined =
      checkMemory && !resolved.skipMemoryAction
        ? finalOut.shouldConsolidate
          ? { mode: 'activate', scope: memoryScope!, extraIds: extraMemoryIds }
          : { mode: 'seen', ownOnly: privatePersonal }
        : undefined;

    let outcome: MessageOutcome;
    try {
      outcome = await this.finishWithReply({
        ...reply, evidenceAuthorized, memoryAction,
        text: resolved.text,
        document: resolved.document,
        reason: resolved.reason,
        sources: ctx.sourceIds,
        model: GEMINI_MODEL,
        costMicros: work.costMicros,
      });
    } catch (err) {
      if (registeredSchedule) this.personal.rollbackSchedule(registeredSchedule);
      throw err;
    }
    if (outcome.status !== 'replied' && registeredSchedule) {
      this.personal.rollbackSchedule(registeredSchedule);
    }
    if (outcome.status === 'replied') {
      this.log.info('request.replied', {
        requestId,
        chatId: msg.chatId,
        intent: effectiveIntent,
        responseLang,
        targetCount: targets.length,
        sourceCount: ctx.sourceIds.length,
        ...finalOut.usage,
        latencyMs: this.clock.now() - startedAt,
        truncated: finalOut.truncated === true,
        shouldConsolidate: finalOut.shouldConsolidate ?? null,
        costMicros: work.costMicros,
        ...(resolved.document
          ? {
              generatedFormat: resolved.document.format,
              generatedBytes: resolved.document.bytes.byteLength,
              ...resolved.document.stats,
              fileName: resolved.document.fileName,
            }
          : {}),
        reply: resolved.text,
      });
    }
    return outcome;
  }

  private async prepareTargetAudios(targets: readonly StoredMessage[], work: PaidWork): Promise<{
    targets: StoredMessage[];
    skippedCount: number;
    failedCount: number;
    unauthorized?: boolean;
    budgetDenied?: BudgetDenyReason;
    targetId?: number;
  }> {
    const updated = [...targets];
    let skippedCount = 0;
    let failedCount = 0;
    for (let i = 0; i < updated.length; i++) {
      const item = updated[i]!;
      if (item.kind !== 'audio' || item.mediaStatus === 'done') continue;
      if (item.mediaStatus === 'skipped') {
        skippedCount++;
        continue;
      }
      const tr = await this.media.ensureTranscribed(item.id, work);
      if (tr.status === 'unauthorized') return { targets: updated, skippedCount, failedCount, unauthorized: true, targetId: item.id };
      updated[i] = tr.message ?? item;
      if (tr.status === 'done') continue;
      if (tr.status === 'deferred_budget' && tr.budgetReason) {
        return { targets: updated, skippedCount, failedCount, budgetDenied: tr.budgetReason, targetId: updated[i]!.id };
      }
      failedCount++;
    }
    return { targets: updated, skippedCount, failedCount };
  }

  private async checkMediaShortCircuit(input: {
    reply: { requestId: number; chatId: string; replyToWaId: string; responseLang: Lang; targetMessageId: number | null };
    triggerId: number;
    targets: readonly StoredMessage[];
    queryText: string;
    tooLargeMaxMb: number | null;
    failedMediaCount: number;
    skippedAudioCount: number;
    failedAudioCount: number;
    triggerAudioSkipped: boolean;
    triggerAudioFailed: boolean;
    costMicros: number;
    finish: (status: 'denied' | 'failed', reason: string, extra?: { targetMessageId?: number | null; responseLang?: Lang; responseMessageId?: number | null }) => MessageOutcome;
  }): Promise<MessageOutcome | null> {
    const { reply, triggerId, targets, queryText, costMicros, finish } = input;
    const { chatId, replyToWaId, responseLang, targetMessageId } = reply;

    if (
      input.tooLargeMaxMb !== null &&
      targets.length > 0 &&
      targets.every((t) => isMediaAttachmentKind(t.kind) && t.mediaStatus === 'skipped')
    ) {
      return this.finishWithReply({
        ...reply,
        text: mediaTooLargeReply(responseLang, input.tooLargeMaxMb),
        reason: 'media_too_large',
        sources: targets.map((t) => t.id),
        costMicros,
      });
    }

    if (targets.length > 0 && targets.every((t) => isUnsupportedMedia(t, triggerId))) {
      return this.finishWithReply({
        ...reply,
        text: unsupportedMediaReply(responseLang),
        reason: 'unsupported_media',
        sources: targets.map((t) => t.id),
        costMicros,
      });
    }

    if (targets.length > 0 && input.failedMediaCount > 0 && targets.every((t) => isMediaAttachmentKind(t.kind) && !t.mediaText)) {
      const sent = await this.sendAndStoreReply(chatId, mediaUnavailableReply(responseLang, targets.some((t) => t.kind === 'document')), replyToWaId);
      if (sent.status === 'unauthorized') return finish('denied', this.unauthorizedReason(), { targetMessageId, responseLang });
      return finish('failed', 'media_extract_failed', { targetMessageId, responseLang, responseMessageId: sent.status === 'sent' ? sent.id : null });
    }

    if (input.triggerAudioSkipped || (targets.length > 0 && input.skippedAudioCount === targets.length)) {
      const skipReason = this.config.audio.mode === 'off' ? 'disabled' : 'too_long';
      return this.finishWithReply({
        ...reply,
        text: audioUnavailableReply(responseLang, skipReason),
        reason: `audio_${skipReason}`,
        sources: targets.length ? targets.map((t) => t.id) : [triggerId],
        costMicros,
      });
    }

    if (
      input.failedAudioCount > 0 &&
      (input.triggerAudioFailed || (queryText === '' && targets.length > 0 && targets.every((t) => t.kind === 'audio' && !t.mediaText)))
    ) {
      const sent = await this.sendAndStoreReply(chatId, audioUnavailableReply(responseLang, 'unavailable'), replyToWaId);
      if (sent.status === 'unauthorized') return finish('denied', this.unauthorizedReason(), { targetMessageId, responseLang });
      return finish('failed', 'audio_transcribe_failed', { targetMessageId, responseLang, responseMessageId: sent.status === 'sent' ? sent.id : null });
    }

    return null;
  }

  private async generateReply(input: {
    requestId: number;
    msg: InboundMessage;
    intent: Intent;
    instruction: string;
    responseLang: Lang;
    requesterName: string | null;
    targets: readonly StoredMessage[];
    safeFallback: string | null;
    targetUnavailable: boolean;
    context: readonly StoredMessage[];
    ctx: { memory: string[]; groupNames: Record<string, string>; estimatedTokens: number };
    openTasks: readonly string[];
    scheduleTargets?: readonly ScheduleTarget[];
    checkMemory: boolean;
    allowFile: boolean;
    evidenceAuthorized: () => Promise<boolean>;
    work: PaidWork;
  }): Promise<
    | { ok: true; output: RespondOutput }
    | { ok: false; kind: 'unauthorized' | 'config_error' | 'llm_failed'; status: 'denied' | 'failed'; reason: string }
    | { ok: false; kind: 'budget_denied'; status: 'denied'; reason: BudgetDenyReason }
  > {
    const { msg, ctx, openTasks, scheduleTargets, allowFile } = input;
    const estimatedInput =
      PROMPT_OVERHEAD_TOKENS +
      ctx.estimatedTokens +
      estimateTokens(input.instruction) +
      estimateTokens(input.safeFallback) +
      (openTasks.length ? estimateTokens(openTasks.join('\n')) : 0) +
      (scheduleTargets ? estimateTokens(scheduleTargets.map((t) => t.name).join(' ')) + scheduleTargets.length * 10 : 0);
    let maxOutputTokens = allowFile ? FILE_GEN_MAX_OUTPUT_TOKENS : 2048;

    for (let attempt = 1; attempt <= LLM_MAX_ATTEMPTS; attempt++) {
      const step = await callPaid(
        this.budget,
        this.clock,
        input.evidenceAuthorized,
        input.work,
        {
          task: 'respond',
          model: GEMINI_MODEL,
          passive: false,
          estimate: { inputTokens: estimatedInput, outputTokens: maxOutputTokens },
          ref: `req:${input.requestId}#${attempt}`,
        },
        () =>
          this.llm.respond({
            chatId: msg.chatId,
            chatType: msg.chatType,
            chatName: this.auth.isIce({ jid: msg.chatId }) && msg.chatType === 'direct' ? 'ICE' : msg.chatName ?? this.store.getChat(msg.chatId)?.name ?? null,
            intent: input.intent,
            instruction: input.instruction,
            responseLang: input.responseLang,
            requesterName: input.requesterName,
            targets: input.targets,
            quotedFallbackText: input.safeFallback,
            targetUnavailable: input.targetUnavailable,
            context: input.context,
            memory: ctx.memory,
            groupNames: ctx.groupNames,
            ...(openTasks.length ? { tasks: openTasks } : {}),
            ...(scheduleTargets ? { scheduleTargets, currentTimeMs: this.clock.now() } : {}),
            checkMemory: input.checkMemory,
            ...(allowFile ? { allowFile: true } : {}),
            model: GEMINI_MODEL,
            maxOutputTokens,
          }),
      );

      if (!step.ok) {
        if (step.kind === 'unauthorized') return { ok: false, kind: 'unauthorized', status: 'denied', reason: this.unauthorizedReason() };
        if (step.kind === 'config_error') return { ok: false, kind: 'config_error', status: 'failed', reason: step.reason };
        if (step.kind === 'budget_denied') return { ok: false, kind: 'budget_denied', status: 'denied', reason: step.reason };

        this.log.warn('request.llm_error', { requestId: input.requestId, attempt, retryable: step.retryable, possiblyBilled: step.possiblyBilled, error: step.error });
        if (!step.retryable || attempt === LLM_MAX_ATTEMPTS) {
          return { ok: false, kind: 'llm_failed', status: 'failed', reason: step.error };
        }
        if (step.error.includes('MAX_TOKENS')) maxOutputTokens *= 2;
        continue;
      }

      if (step.output.truncated) {
        this.log.warn('request.response_truncated', { requestId: input.requestId, chatId: msg.chatId, attempt, maxOutputTokens });
        if (!allowFile && attempt < LLM_MAX_ATTEMPTS) {
          maxOutputTokens *= 2;
          continue;
        }
      }
      return { ok: true, output: step.output };
    }
    return { ok: false, kind: 'llm_failed', status: 'failed', reason: 'exhausted_attempts' };
  }

  private unauthorizedReason(): string {
    return this.auth.isConnected() ? 'group_unauthorized' : 'disconnected';
  }

  private async finishWithReply(input: {
    memoryAction?: MemoryAction;
    evidenceAuthorized?: () => Promise<boolean>;
    requestId: number;
    chatId: string;
    replyToWaId: string;
    text: string;
    document?: BuiltGeneratedFile;
    reason: string | null;
    targetMessageId: number | null;
    responseLang: Lang;
    sources: number[];
    model?: string;
    costMicros: number;
  }): Promise<MessageOutcome> {
    const sent = await this.sendAndStoreReply(input.chatId, input.text, input.replyToWaId, input.evidenceAuthorized, input.document);
    const base = {
      targetMessageId: input.targetMessageId,
      responseLang: input.responseLang,
      sources: input.sources,
      model: input.model ?? null,
      costMicros: input.costMicros,
    };
    if (sent.status !== 'sent') {
      const status = sent.status === 'unauthorized' ? 'denied' : 'failed';
      const reason = sent.status === 'unauthorized' ? this.unauthorizedReason() : 'send_failed';
      this.store.finishRequest(input.requestId, { status, reason, ...base }, this.clock.now());
      return { status, requestId: input.requestId, reason };
    }
    transaction(this.store.db, () => {
      this.store.finishRequest(input.requestId, { status: 'done', reason: input.reason, responseMessageId: sent.id, ...base }, this.clock.now());
      if (input.memoryAction?.mode === 'activate') {
        this.store.activateMemory(
          input.memoryAction.scope,
          input.chatId,
          Math.max(1, this.config.retrieval.recentMessages),
          input.sources,
          input.memoryAction.extraIds,
        );
      } else if (input.memoryAction?.mode === 'seen') {
        this.store.markMemorySeen(input.chatId, input.memoryAction.ownOnly);
      }
    });
    if (input.memoryAction?.mode === 'activate') this.memory.wake(input.memoryAction.scope);
    return {
      status: 'replied',
      requestId: input.requestId,
      responseWaId: sent.waId,
      responseLang: input.responseLang,
      sources: input.sources,
      costMicros: input.costMicros,
    };
  }

  private quotedFallback(msg: InboundMessage, intent: Intent): string | null {
    if (!msg.quoted?.text) return null;
    if (msg.chatType === 'group') return msg.quoted.text;
    if (intent === 'continue' || !msg.quoted.sender) return null;
    const sender = this.store.resolve(msg.quoted.sender, this.clock.now());
    const bot = this.wa.getBotIdentity().ids;
    return bot.has(sender.jid) || bot.has(sender.personId) ? null : msg.quoted.text;
  }

  private resolveTarget(chatId: string, trigger: StoredMessage, senderId: string, ref: TargetRef): StoredMessage | null {
    if (ref.kind === 'none') return null;
    if (ref.kind === 'self') return trigger;
    if (ref.kind === 'quoted') return this.store.getMessageByWaId(chatId, ref.waId);
    return this.store.findPreviousRelevant(chatId, trigger.id, senderId);
  }

  /** Centralized reply boundary: verifies authorization/connection, handles send errors, isolates shadow mode. */
  private async sendAndStoreReply(
    chatId: string,
    text: string,
    replyToWaId?: string,
    authorized = () => this.auth.isChatAuthorized(chatId),
    document?: BuiltGeneratedFile,
  ): Promise<{ status: 'sent'; id: number | null; waId: string } | { status: 'unauthorized' } | { status: 'send_failed'; error: string }> {
    if (!(await authorized())) return { status: 'unauthorized' };
    let sent: { waId: string; suppressed?: boolean };
    try {
      sent = document
        ? await this.wa.sendDocument(
            chatId,
            {
              bytes: document.bytes,
              mimeType: document.mimeType,
              fileName: document.fileName,
              ...(text ? { caption: text } : {}),
            },
            replyToWaId ? { replyToWaId } : undefined,
          )
        : await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log.warn('request.send_failed', { chatId, error });
      return { status: 'send_failed', error };
    }
    if (sent.suppressed) return { status: 'sent', id: null, waId: sent.waId };

    const botId = [...this.wa.getBotIdentity().ids][0] ?? 'bot';
    const now = this.clock.now();
    const stored = this.store.insertMessage({
      chatId,
      waId: sent.waId,
      senderId: botId,
      senderName: this.config.botName,
      timestamp: now,
      kind: document ? 'document' : 'text',
      text: text || null,
      lang: detectLang(text),
      isBot: true,
      isForwarded: false,
      audioSeconds: null,
      mediaRef: null,
      ...(document
        ? {
            mediaMime: document.mimeType,
            mediaName: document.fileName,
            mediaBytes: document.bytes.byteLength,
            mediaStatus: 'done' as const,
            mediaText: document.summary,
          }
        : { mediaStatus: 'none' as const }),
    });
    return { status: 'sent', id: stored.id, waId: sent.waId };
  }

  private async maybeSendBudgetNotice(chatId: string, lang: Lang, reason: BudgetDenyReason, replyToWaId: string): Promise<void> {
    const snap = this.budget.snapshot(this.clock.now());
    const period = snap.month;
    const key = `budget_notice:${chatId}:${reason}:${period}`;
    if (this.store.getKv(key) !== null) return;
    const sent = await this.sendAndStoreReply(chatId, budgetExceededReply(lang), replyToWaId);
    if (sent.status === 'sent') this.store.setKvOnce(key, '1', this.clock.now());
  }
}
