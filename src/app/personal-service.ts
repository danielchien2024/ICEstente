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
} from '../domain/personal.ts';
import { resolvePersonalLang } from '../domain/text.ts';
import type { InboundMessage, Lang } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import type { AuthService } from './auth-service.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

const COMMAND_MAX_AGE_MS = 10 * 60_000;
const MAX_SEEN_WA_IDS = 200;

type ScheduleCommandOutcome =
  | { status: 'schedule_replied'; responseWaId: string }
  | { status: 'ignored'; reason: string };

type SendAndStore = (
  chatId: string,
  text: string,
  authorized: () => Promise<boolean>,
) => Promise<{ status: 'sent'; id: number | null; waId: string } | { status: 'unauthorized' } | { status: 'send_failed' }>;

interface PersonalServiceDeps {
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
 * Personal-scope scheduled messages service for Admin (unified DMs) and ICE DMs:
 * - Intercepts `/s` and `/sx` at 0 tokens outside conversation history/FTS5.
 * - Validates and rolls back natural scheduled messages from the main respond turn.
 * - Runs due schedule dispatch (revalidating access) and Monday 09:00 `#1..#N` compaction.
 */
export class PersonalService {
  private readonly store: Store;
  private readonly auth: AuthService;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly isStopping: () => boolean;
  private readonly enqueueChatTask: PersonalServiceDeps['enqueueChatTask'];
  private readonly sendAndStore: SendAndStore;
  private readonly localClock: LocalClock;
  private readonly seenWaIds = new Set<string>();
  private maintenanceRun: Promise<void> | null = null;

  constructor(deps: PersonalServiceDeps) {
    this.store = deps.store;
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

  private defaultLang(owner: string): Lang {
    return owner === this.auth.iceMemoryScope ? 'zh' : this.config.dmLang;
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
      this.log.warn('schedule.send_failed', { chatId, error: err });
      return { status: 'send_failed' };
    }
  }

  /** Intercepts own non-forwarded text `/s` and `/sx` commands in Admin/ICE DMs before message persistence. */
  async tryHandleDirectMessage(
    msg: InboundMessage,
    senderId: string,
    now: number,
    onMatch: () => void,
  ): Promise<ScheduleCommandOutcome | null> {
    if (msg.kind !== 'text' || msg.isForwarded) return null;
    const owner = this.auth.personalDirectScope(msg.chatId, senderId);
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

    if (now - msg.timestamp > COMMAND_MAX_AGE_MS) return { status: 'ignored', reason: 'stale_message' };
    onMatch();

    return this.enqueueChatTask(msg.chatId, async () => {
      if (!(await this.auth.isPersonalDirectAuthorized(owner, msg.chatId))) {
        return { status: 'ignored', reason: this.auth.isConnected() ? 'unauthorized_dm' : 'disconnected' };
      }
      const replyText = this.executeCommand(owner, msg.chatId, senderId, cmd);
      const sent = await this.sendDirect(msg.chatId, replyText, msg.messageId);
      if (sent.status !== 'sent') return { status: 'ignored', reason: 'send_failed' };
      return { status: 'schedule_replied', responseWaId: sent.waId };
    });
  }

  private executeCommand(owner: string, chatId: string, senderId: string, cmd: ScheduleCommand): string {
    const profile = this.store.getProfile(senderId);
    const defaultLang = this.defaultLang(owner);

    if (cmd.kind === 'list') {
      const pending = this.store.listPendingSchedules(owner);
      const lang = resolvePersonalLang({ profile, fallbackText: pending.map((s) => s.text).join(' '), defaultLang });
      this.log.info('schedule.listed', { owner, chatId, count: pending.length });
      return formatScheduleList(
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
    }
    if (cmd.ids.length === 0) {
      this.log.info('schedule.cancel_rejected', { owner, chatId, reason: 'invalid_id' });
      return formatScheduleInvalidId(resolvePersonalLang({ profile, defaultLang }));
    }
    const { deleted, missing } = this.store.deleteSchedules(owner, cmd.ids);
    if (deleted.length > 0) this.log.info('schedule.cancelled', { owner, chatId, scheduleIds: deleted, missingIds: missing });
    else this.log.info('schedule.cancel_rejected', { owner, chatId, scheduleIds: missing, reason: 'not_found' });
    return formatSchedulesCancelled(deleted, missing, resolvePersonalLang({ profile, defaultLang }));
  }

  /** Validates and stores a schedule produced by the main respond turn, returning the row and confirmation text. */
  async tryRegisterScheduleFromModel(input: {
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

    if ((await this.auth.checkScheduleTarget(input.owner, target.chatId)) !== 'authorized') {
      this.log.warn('schedule.ignored', { owner: input.owner, chatId: input.chatId, reason: 'unauthorized' });
      return null;
    }

    const created = this.store.createSchedule(input.owner, target.chatId, input.spec.text, sendAt);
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
  rollbackSchedule(schedule: StoredSchedule): void {
    if (this.store.deleteSchedules(schedule.owner, [schedule.id]).deleted.length > 0) {
      this.log.warn('schedule.rolled_back', {
        owner: schedule.owner,
        targetChatId: schedule.targetChatId,
        scheduleId: schedule.id,
      });
    }
  }

  /** Periodic/reconnect maintenance: dispatches due scheduled messages and compacts IDs on Mondays from 09:00. */
  runMaintenance(): Promise<void> {
    if (this.maintenanceRun) return this.maintenanceRun;
    const run = this.runDueSchedulesAndCompact().finally(() => {
      if (this.maintenanceRun === run) this.maintenanceRun = null;
    });
    this.maintenanceRun = run;
    return run;
  }

  private async runDueSchedulesAndCompact(): Promise<void> {
    if (this.isStopping() || !this.auth.isConnected()) return;

    const deferredOwners = new Set<string>();
    for (const item of this.store.listDueSchedules(this.clock.now())) {
      if (this.isStopping() || !this.auth.isConnected()) return;
      const outcome = await this.enqueueChatTask(item.targetChatId, async () => {
        if (this.isStopping() || !this.auth.isConnected()) return 'stop' as const;
        const access = await this.auth.checkScheduleTarget(item.owner, item.targetChatId);
        if (access === 'defer') return 'defer' as const;
        if (access === 'revoked') {
          this.store.deleteSchedules(item.owner, [item.id]);
          this.log.info('schedule.discarded', {
            owner: item.owner,
            targetChatId: item.targetChatId,
            scheduleId: item.id,
            reason: 'access_revoked',
          });
          return 'done' as const;
        }
        const sent = await this.sendAndStore(item.targetChatId, item.text, async () => this.auth.isConnected());
        if (sent.status !== 'sent') return 'defer' as const;
        this.store.deleteSchedules(item.owner, [item.id]);
        this.log.info('schedule.sent', {
          owner: item.owner,
          targetChatId: item.targetChatId,
          scheduleId: item.id,
          waId: sent.waId,
          scheduleText: item.text,
        });
        return 'done' as const;
      });
      if (outcome === 'stop') return;
      if (outcome === 'defer') deferredOwners.add(item.owner);
    }

    if (this.isStopping() || !this.auth.isConnected()) return;
    const local = this.localClock.parts(this.clock.now());
    if (local.weekday !== 'Mon' || local.hour < 9) return;
    for (const owner of this.auth.personalScopes()) {
      if (deferredOwners.has(owner)) continue;
      const kvKey = `schedule_compact_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;
      this.store.compactSchedules(owner);
      this.store.setKv(kvKey, local.date);
    }
  }
}
