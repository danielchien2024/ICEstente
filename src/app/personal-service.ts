import type { Config } from '../config.ts';
import { isGroupJid } from '../domain/identity.ts';
import { createLocalClock, isWeekday, type LocalClock } from '../domain/local-clock.ts';
import {
  formatScheduleConfirmation,
  formatScheduleInvalidId,
  formatScheduleList,
  formatSchedulesCancelled,
  formatScheduleTarget,
  formatTaskCreated,
  formatTaskInvalidId,
  formatTaskList,
  formatTaskReminder,
  formatTasksDone,
  formatTasksForPrompt,
  isCreatedBeforeLocalNine,
  parsePersonalCommand,
  pickMostRecentTaskChatId,
  resolveScheduleSendAt,
  type PersonalCommand,
  type ScheduleSpec,
  type ScheduleTarget,
  type StoredSchedule,
  type StoredTask,
} from '../domain/personal.ts';
import { resolvePersonalLang } from '../domain/text.ts';
import type { InboundMessage, Lang } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import type { AuthService } from './auth-service.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

const COMMAND_MAX_AGE_MS = 10 * 60_000;
const MAX_SEEN_WA_IDS = 200;

export type PersonalCommandOutcome =
  | { status: 'task_replied'; responseWaId: string }
  | { status: 'schedule_replied'; responseWaId: string }
  | { status: 'ignored'; reason: string };

type TargetAccessState = 'authorized' | 'revoked' | 'defer';

type SendAndStore = (
  chatId: string,
  text: string,
  authorized: () => Promise<boolean>,
) => Promise<{ status: 'sent'; id: number | null; waId: string } | { status: 'unauthorized' } | { status: 'send_failed'; error: string }>;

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
 * Unified personal-scope service for Admin (unified DMs) and ICE DMs:
 * - Intercepts `/t`, `/ok`, `/s`, and `/sx` at 0 tokens outside conversation history/FTS5.
 * - Exposes read-only `<OPEN_TASKS>` lines and validates/rolls back natural scheduled messages.
 * - Runs weekday 09:00 task reminders, due schedule dispatch, and Monday 09:00 `#1..#N` compaction.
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
  private reminderRun: Promise<string[]> | null = null;
  private scheduleRun: Promise<void> | null = null;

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

  listOpenTasks(owner: string): StoredTask[] {
    return this.store.listOpenTasks(owner);
  }

  promptTaskLines(owner: string): string[] {
    return formatTasksForPrompt(this.store.listOpenTasks(owner));
  }

  listPendingSchedules(owner: string): StoredSchedule[] {
    return this.store.listPendingSchedules(owner);
  }

  private defaultLang(owner: string): Lang {
    return owner === this.auth.iceMemoryScope ? 'zh' : this.config.dmLang;
  }

  private async sendDirect(
    logPrefix: 'task' | 'schedule',
    chatId: string,
    text: string,
    replyToWaId?: string,
  ): Promise<{ status: 'sent'; waId: string } | { status: 'send_failed' }> {
    try {
      const sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
      return { status: 'sent', waId: sent.waId };
    } catch (err) {
      this.log.warn(`${logPrefix}.send_failed`, { chatId, error: err instanceof Error ? err.message : String(err) });
      return { status: 'send_failed' };
    }
  }

  /** Intercepts own non-forwarded text `/t`, `/ok`, `/s`, `/sx` commands in Admin/ICE DMs before message persistence. */
  async tryHandleDirectMessage(
    msg: InboundMessage,
    senderId: string,
    now: number,
    onMatch: () => void,
  ): Promise<PersonalCommandOutcome | null> {
    if (msg.kind !== 'text' || msg.isForwarded) return null;
    const owner = this.auth.personalDirectScope(msg.chatId, senderId);
    if (!owner) return null;
    const parsed = parsePersonalCommand(msg.text);
    if (!parsed) return null;
    if (msg.offline) {
      return { status: 'ignored', reason: parsed.domain === 'task' ? 'offline_task_command' : 'offline_schedule_command' };
    }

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
      const replyText = this.executeCommand(owner, msg.chatId, senderId, parsed);
      const sent = await this.sendDirect(parsed.domain, msg.chatId, replyText, msg.messageId);
      if (sent.status !== 'sent') return { status: 'ignored', reason: 'send_failed' };
      return {
        status: parsed.domain === 'task' ? 'task_replied' : 'schedule_replied',
        responseWaId: sent.waId,
      };
    });
  }

  private executeCommand(owner: string, chatId: string, senderId: string, parsed: PersonalCommand): string {
    const profile = this.store.getProfile(senderId);
    const defaultLang = this.defaultLang(owner);

    if (parsed.domain === 'task') {
      const { cmd } = parsed;
      if (cmd.kind === 'list') {
        const open = this.store.listOpenTasks(owner);
        const lang = resolvePersonalLang({ profile, fallbackText: open.map((t) => t.text).join(' '), defaultLang });
        this.log.info('task.listed', { owner, chatId, count: open.length });
        return formatTaskList(open, lang);
      }
      if (cmd.kind === 'add') {
        const created = this.store.createTask(owner, chatId, cmd.text, this.clock.now());
        const lang = resolvePersonalLang({ text: created.text, profile, defaultLang });
        this.log.info('task.created', { owner, chatId, taskId: created.id, taskText: created.text });
        return formatTaskCreated(created, lang);
      }
      if (cmd.ids.length === 0) {
        this.log.info('task.close_rejected', { owner, chatId, reason: 'invalid_id' });
        return formatTaskInvalidId(resolvePersonalLang({ profile, defaultLang }));
      }
      const { closed, missing } = this.store.deleteTasks(owner, cmd.ids);
      if (closed.length > 0) this.log.info('task.closed', { owner, chatId, taskIds: closed, missingIds: missing });
      else this.log.info('task.close_rejected', { owner, chatId, taskIds: missing, reason: 'not_found' });
      return formatTasksDone(closed, missing, resolvePersonalLang({ profile, defaultLang }));
    }

    const { cmd } = parsed;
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

    if ((await this.checkScheduleTargetAccess(input.owner, target.chatId)) !== 'authorized') {
      this.log.warn('schedule.ignored', { owner: input.owner, chatId: input.chatId, reason: 'unauthorized' });
      return null;
    }

    const created = this.store.createSchedule(input.owner, target.chatId, input.spec.text, sendAt, now);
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
    if (this.store.deleteSchedule(schedule.owner, schedule.id)) {
      this.log.warn('schedule.rolled_back', {
        owner: schedule.owner,
        targetChatId: schedule.targetChatId,
        scheduleId: schedule.id,
      });
    }
  }

  /** Periodic/reconnect maintenance: daily task reminders + due scheduled messages + Monday 09:00 compaction. */
  async runMaintenance(): Promise<void> {
    await this.processDailyReminders();
    await this.processDueSchedulesAndCompact();
  }

  processDailyReminders(): Promise<string[]> {
    if (this.reminderRun) return this.reminderRun;
    const run = this.runDailyReminders().finally(() => {
      if (this.reminderRun === run) this.reminderRun = null;
    });
    this.reminderRun = run;
    return run;
  }

  processDueSchedulesAndCompact(): Promise<void> {
    if (this.scheduleRun) return this.scheduleRun;
    const run = this.runDueSchedulesAndCompact().finally(() => {
      if (this.scheduleRun === run) this.scheduleRun = null;
    });
    this.scheduleRun = run;
    return run;
  }

  private async runDailyReminders(): Promise<string[]> {
    const owners = this.auth.personalScopes();
    if (owners.length === 0 || this.isStopping() || !this.auth.isConnected()) return [];

    const now = this.clock.now();
    const local = this.localClock.parts(now);
    if (!isWeekday(local.weekday) || local.hour < 9) return [];

    const sentChats: string[] = [];
    for (const owner of owners) {
      if (this.isStopping() || !this.auth.isConnected()) break;
      const kvKey = `task_reminder_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;

      let open = this.store.listOpenTasks(owner);
      if (!open.some((t) => isCreatedBeforeLocalNine(this.localClock.parts(t.createdAt), local.date))) {
        this.store.setKv(kvKey, local.date, now);
        continue;
      }

      const targetChatId = pickMostRecentTaskChatId(open)!;
      if (!(await this.auth.isPersonalDirectAuthorized(owner, targetChatId))) continue;
      if (local.weekday === 'Mon') open = this.store.compactTasks(owner);

      const personId = this.store.resolve({ jid: targetChatId }, this.clock.now()).personId;
      const lang = resolvePersonalLang({
        profile: this.store.getProfile(personId),
        fallbackText: open.map((t) => t.text).join(' '),
        defaultLang: this.defaultLang(owner),
      });
      const sent = await this.sendDirect('task', targetChatId, formatTaskReminder(open, lang));
      if (sent.status !== 'sent') continue;
      this.store.setKv(kvKey, local.date, this.clock.now());
      this.log.info('task.reminder_sent', {
        owner,
        chatId: targetChatId,
        date: local.date,
        count: open.length,
        waId: sent.waId,
      });
      sentChats.push(targetChatId);
    }

    return sentChats;
  }

  private async runDueSchedulesAndCompact(): Promise<void> {
    if (this.isStopping() || !this.auth.isConnected()) return;

    const now = this.clock.now();
    const deferredOwners = new Set<string>();
    for (const item of this.store.listDueSchedules(now)) {
      if (this.isStopping() || !this.auth.isConnected()) return;
      const access = await this.checkScheduleTargetAccess(item.owner, item.targetChatId);
      if (access === 'defer') {
        deferredOwners.add(item.owner);
        continue;
      }
      if (access === 'revoked') {
        this.store.deleteSchedule(item.owner, item.id);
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
      this.store.deleteSchedule(item.owner, item.id);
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
    for (const owner of this.auth.personalScopes()) {
      if (deferredOwners.has(owner)) continue;
      const kvKey = `schedule_compact_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;
      this.store.compactSchedules(owner);
      this.store.setKv(kvKey, local.date, this.clock.now());
    }
  }

  private async checkScheduleTargetAccess(owner: string, targetChatId: string): Promise<TargetAccessState> {
    if (!this.auth.isConnected()) return 'defer';
    if (!isGroupJid(targetChatId)) {
      return (await this.auth.isPersonalDirectAuthorized(owner, targetChatId)) ? 'authorized' : 'revoked';
    }

    const isAdminOwner = owner === this.auth.adminMemoryScope;
    const isIceOwner = owner === this.auth.iceMemoryScope;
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
}
