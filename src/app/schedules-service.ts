import type { Config } from '../config.ts';
import { isGroupJid } from '../domain/identity.ts';
import { createLocalClock, type LocalClock } from '../domain/local-clock.ts';
import {
  formatScheduleConfirmation,
  formatScheduleInvalidId,
  formatScheduleList,
  formatSchedulesCancelled,
  formatScheduleTarget,
  parseScheduleCommand,
  resolveScheduleSendAt,
  type ScheduleCommand,
  type ScheduleSpec,
  type ScheduleTarget,
  type StoredSchedule,
} from '../domain/schedules.ts';
import { resolveTaskLang } from '../domain/tasks.ts';
import type { InboundMessage, Lang } from '../domain/types.ts';
import { ScheduleStore } from '../memory/schedules-store.ts';
import type { Store } from '../memory/store.ts';
import type { AuthService } from './auth-service.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

const SCHEDULE_MAX_AGE_MS = 10 * 60_000;
const MAX_SEEN_WA_IDS = 200;

export type ScheduleCommandOutcome =
  | { status: 'schedule_replied'; responseWaId: string }
  | { status: 'ignored'; reason: string };

type TargetAccessState = 'authorized' | 'revoked' | 'defer';

type SendAndStore = (
  chatId: string,
  text: string,
  authorized: () => Promise<boolean>,
) => Promise<{ status: 'sent'; id: number | null; waId: string } | { status: 'unauthorized' } | { status: 'send_failed'; error: string }>;

interface ScheduleServiceDeps {
  store: Store;
  auth: AuthService;
  wa: WhatsAppPort;
  config: Config;
  clock: Clock;
  log: Logger;
  isStopping: () => boolean;
  enqueueChatTask: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
  sendAndStore: SendAndStore;
}

/**
 * Isolated per-principal scheduled-message service for Admin (unified DMs) and ICE DMs:
 * - Intercepts `/s` and `/sx <id...>` at 0 tokens outside conversation history/FTS5
 * - Validates and persists model-requested schedules from natural DM text/voice turns
 * - Dispatches due items at 0 tokens on maintenance/reconnect and compacts `#1..#N` once per Monday >= 09:00
 */
export class ScheduleService {
  private readonly store: Store;
  private readonly schedules: ScheduleStore;
  private readonly auth: AuthService;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly isStopping: () => boolean;
  private readonly enqueueChatTask: ScheduleServiceDeps['enqueueChatTask'];
  private readonly sendAndStore: SendAndStore;
  private readonly localClock: LocalClock;
  private readonly seenWaIds = new Set<string>();
  private dispatchRun: Promise<void> | null = null;

  constructor(deps: ScheduleServiceDeps) {
    this.store = deps.store;
    this.schedules = new ScheduleStore(deps.store.db);
    this.auth = deps.auth;
    this.wa = deps.wa;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isStopping = deps.isStopping;
    this.enqueueChatTask = deps.enqueueChatTask;
    this.sendAndStore = deps.sendAndStore;
    this.localClock = createLocalClock(deps.config.timeZone);
  }

  listPending(owner: string): StoredSchedule[] {
    return this.schedules.listPending(owner);
  }

  /** Intercepts own non-forwarded text `/s` and `/sx` commands in Admin/ICE DMs before message persistence. */
  async tryHandleDirectMessage(
    msg: InboundMessage,
    senderId: string,
    now: number,
    onMatch: () => void,
  ): Promise<ScheduleCommandOutcome | null> {
    if (msg.kind !== 'text' || msg.isForwarded) return null;
    const owner = this.ownerForDirect(msg.chatId, senderId);
    if (!owner) return null;
    const cmd = parseScheduleCommand(msg.text);
    if (!cmd) return null;
    if (msg.offline) return { status: 'ignored', reason: 'offline_schedule_command' };

    const dedupKey = `${msg.chatId}:${msg.messageId}`;
    if (this.seenWaIds.has(dedupKey)) return { status: 'ignored', reason: 'duplicate' };
    if (this.seenWaIds.size >= MAX_SEEN_WA_IDS) {
      const oldest = this.seenWaIds.values().next().value;
      if (oldest !== undefined) this.seenWaIds.delete(oldest);
    }
    this.seenWaIds.add(dedupKey);

    if (now - msg.timestamp > SCHEDULE_MAX_AGE_MS) return { status: 'ignored', reason: 'stale_message' };
    onMatch();
    return this.enqueueChatTask(msg.chatId, () =>
      this.executeCommand({ owner, chatId: msg.chatId, senderId, replyToWaId: msg.messageId, cmd }),
    );
  }

  /** Validates and stores a schedule produced by the main respond turn, returning the row and confirmation text. */
  async tryRegisterFromModel(input: {
    owner: string;
    chatId: string;
    spec: ScheduleSpec;
    eligibleTargets: readonly ScheduleTarget[];
    lang: Lang;
  }): Promise<{ schedule: StoredSchedule; confirmation: string } | null> {
    const target = input.eligibleTargets.find((t) => t.chatId === input.spec.targetChatId);
    if (!target) {
      this.log.warn('schedule.ignored', { owner: input.owner, chatId: input.chatId, reason: 'ineligible_target' });
      return null;
    }

    const now = this.clock.now();
    const sendAt = resolveScheduleSendAt(input.spec.sendAt, now, this.localClock);
    if (sendAt === null) {
      this.log.warn('schedule.ignored', { owner: input.owner, chatId: input.chatId, reason: 'invalid_send_at' });
      return null;
    }

    if ((await this.checkTargetAccess(input.owner, target.chatId)) !== 'authorized') {
      this.log.warn('schedule.ignored', { owner: input.owner, chatId: input.chatId, reason: 'unauthorized' });
      return null;
    }

    const created = this.schedules.create(input.owner, target.chatId, input.spec.text, sendAt, now);
    const targetLabel = formatScheduleTarget(target.chatId, target.type, target.name, input.lang);
    const formattedWhen = this.localClock.formatDateTime(created.sendAt);
    this.log.info('schedule.created', {
      owner: input.owner,
      chatId: input.chatId,
      targetChatId: created.targetChatId,
      scheduleId: created.id,
      sendAt: created.sendAt,
      scheduleText: created.text,
    });
    return { schedule: created, confirmation: formatScheduleConfirmation(created, targetLabel, formattedWhen, input.lang) };
  }

  /** Removes a just-created schedule when its DM confirmation fails to send or is denied. */
  rollback(schedule: StoredSchedule): void {
    if (this.schedules.deleteOne(schedule.owner, schedule.id)) {
      this.log.warn('schedule.rolled_back', {
        owner: schedule.owner,
        targetChatId: schedule.targetChatId,
        scheduleId: schedule.id,
      });
    }
  }

  /** Dispatches due pending schedules (0 tokens) and runs once-per-Monday >= 09:00 compaction afterward. */
  processDueAndCompact(): Promise<void> {
    if (this.dispatchRun) return this.dispatchRun;
    const run = this.runDueAndCompact().finally(() => {
      if (this.dispatchRun === run) this.dispatchRun = null;
    });
    this.dispatchRun = run;
    return run;
  }

  private async executeCommand(input: {
    owner: string;
    chatId: string;
    senderId: string;
    replyToWaId: string;
    cmd: ScheduleCommand;
  }): Promise<ScheduleCommandOutcome> {
    const { owner, chatId, senderId, replyToWaId, cmd } = input;
    if (!(await this.isOwnerDirectAuthorized(owner, chatId))) {
      return { status: 'ignored', reason: this.auth.isConnected() ? 'unauthorized_dm' : 'disconnected' };
    }

    const profile = this.store.getProfile(senderId);
    const defaultLang = this.defaultLang(owner);
    let replyText: string;

    if (cmd.kind === 'list') {
      const pending = this.schedules.listPending(owner);
      const lang = resolveTaskLang({
        profile,
        fallbackText: pending.map((s) => s.text).join(' '),
        defaultLang,
      });
      replyText = formatScheduleList(
        pending.map((s) => {
          const chat = this.store.getChat(s.targetChatId);
          const type = chat?.type ?? (isGroupJid(s.targetChatId) ? 'group' : 'direct');
          return {
            id: s.id,
            when: this.localClock.formatDateTime(s.sendAt),
            target: formatScheduleTarget(s.targetChatId, type, chat?.name ?? null, lang),
            text: s.text,
          };
        }),
        lang,
      );
      this.log.info('schedule.listed', { owner, chatId, count: pending.length });
    } else if (cmd.ids.length === 0) {
      replyText = formatScheduleInvalidId(resolveTaskLang({ profile, defaultLang }));
      this.log.info('schedule.cancel_rejected', { owner, chatId, reason: 'invalid_id' });
    } else {
      const { deleted, missing } = this.schedules.deleteByIds(owner, cmd.ids);
      replyText = formatSchedulesCancelled(deleted, missing, resolveTaskLang({ profile, defaultLang }));
      if (deleted.length > 0) this.log.info('schedule.cancelled', { owner, chatId, scheduleIds: deleted, missingIds: missing });
      else this.log.info('schedule.cancel_rejected', { owner, chatId, scheduleIds: missing, reason: 'not_found' });
    }

    const sent = await this.sendDirect(chatId, replyText, replyToWaId);
    return sent.status === 'sent'
      ? { status: 'schedule_replied', responseWaId: sent.waId }
      : { status: 'ignored', reason: 'send_failed' };
  }

  private async runDueAndCompact(): Promise<void> {
    if (this.isStopping() || !this.auth.isConnected()) return;

    const now = this.clock.now();
    const deferredOwners = new Set<string>();
    for (const item of this.schedules.listDue(now)) {
      if (this.isStopping() || !this.auth.isConnected()) return;
      const access = await this.checkTargetAccess(item.owner, item.targetChatId);
      if (access === 'defer') {
        deferredOwners.add(item.owner);
        continue;
      }
      if (access === 'revoked') {
        this.schedules.deleteOne(item.owner, item.id);
        this.log.info('schedule.discarded', {
          owner: item.owner,
          targetChatId: item.targetChatId,
          scheduleId: item.id,
          reason: 'access_revoked',
        });
        continue;
      }

      const sent = await this.sendAndStore(item.targetChatId, item.text, async () => this.auth.isConnected());
      if (sent.status !== 'sent') {
        deferredOwners.add(item.owner);
        continue;
      }
      this.schedules.deleteOne(item.owner, item.id);
      this.log.info('schedule.sent', {
        owner: item.owner,
        targetChatId: item.targetChatId,
        scheduleId: item.id,
        waId: sent.waId,
        scheduleText: item.text,
      });
    }

    if (this.isStopping() || !this.auth.isConnected()) return;
    const local = this.localClock.parts(this.clock.now());
    if (local.weekday !== 'Mon' || local.hour < 9) return;
    for (const owner of [this.auth.adminMemoryScope, this.auth.iceMemoryScope].filter((s): s is string => Boolean(s))) {
      if (deferredOwners.has(owner)) continue;
      const kvKey = `schedule_compact_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;
      this.schedules.compact(owner);
      this.store.setKv(kvKey, local.date, this.clock.now());
    }
  }

  private async checkTargetAccess(owner: string, targetChatId: string): Promise<TargetAccessState> {
    if (!this.auth.isConnected()) return 'defer';
    const isAdminOwner = owner === this.auth.adminMemoryScope;
    const isIceOwner = owner === this.auth.iceMemoryScope;

    if (!isGroupJid(targetChatId)) {
      const matchesOwner =
        (isAdminOwner && this.auth.isAdmin({ jid: targetChatId })) ||
        (isIceOwner && this.auth.isIce({ jid: targetChatId }));
      const chat = this.store.getChat(targetChatId);
      const ok = matchesOwner && chat?.status === 'active' && this.auth.checkDirectSender({ jid: targetChatId }).authorized;
      return ok ? 'authorized' : 'revoked';
    }

    if (!this.config.iceId || (!isAdminOwner && !isIceOwner)) return 'revoked';
    const existing = this.store.getChat(targetChatId);
    if (!existing || existing.status === 'left' || existing.status === 'unauthorized') return 'revoked';

    const status = await this.auth.checkGroupForMessage(targetChatId);
    if (!this.auth.isConnected()) return 'defer';
    if (status === 'suspended') return 'defer';
    if (status !== 'active') return 'revoked';

    const hasIce = this.store.hasIcePresence(targetChatId, this.config.iceId);
    if (isIceOwner) return hasIce ? 'authorized' : 'revoked';
    return hasIce && this.store.hasAdminPresence(targetChatId) ? 'authorized' : 'revoked';
  }

  private async sendDirect(
    chatId: string,
    text: string,
    replyToWaId?: string,
  ): Promise<{ status: 'sent'; waId: string } | { status: 'send_failed' }> {
    try {
      const sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
      return { status: 'sent', waId: sent.waId };
    } catch (err) {
      this.log.warn('schedule.send_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
      return { status: 'send_failed' };
    }
  }

  private ownerForDirect(chatId: string, senderId: string): string | null {
    if (this.auth.isIce({ jid: senderId }) && this.auth.isIce({ jid: chatId })) {
      return this.auth.iceMemoryScope ?? null;
    }
    if (this.auth.isAdmin({ jid: senderId }) && this.auth.isAdmin({ jid: chatId })) {
      return this.auth.adminMemoryScope ?? null;
    }
    return null;
  }

  private defaultLang(owner: string): Lang {
    return owner === this.auth.iceMemoryScope ? 'zh' : this.config.dmLang;
  }

  private async isOwnerDirectAuthorized(owner: string, chatId: string): Promise<boolean> {
    const matchesOwner =
      owner === this.auth.adminMemoryScope
        ? this.auth.isAdmin({ jid: chatId })
        : owner === this.auth.iceMemoryScope && this.auth.isIce({ jid: chatId });
    return matchesOwner && (await this.auth.isChatAuthorized(chatId));
  }
}
