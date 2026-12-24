import type { Config } from '../config.ts';
import {
  createLocalClock,
  formatTaskCreated,
  formatTaskInvalidId,
  formatTaskList,
  formatTaskReminder,
  formatTasksDone,
  formatTasksForPrompt,
  isCreatedBeforeLocalNine,
  isWeekday,
  parseTaskCommand,
  pickMostRecentTaskChatId,
  resolveTaskLang,
  type LocalTimeParts,
  type StoredTask,
  type TaskCommand,
} from '../domain/tasks.ts';
import type { InboundMessage, Lang } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import { TaskStore } from '../memory/tasks-store.ts';
import type { AuthService } from './auth-service.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

const TASK_MAX_AGE_MS = 10 * 60_000;
const MAX_SEEN_WA_IDS = 200;

export type TaskCommandOutcome =
  | { status: 'task_replied'; responseWaId: string }
  | { status: 'ignored'; reason: string };

interface TaskServiceDeps {
  store: Store;
  auth: AuthService;
  wa: WhatsAppPort;
  config: Config;
  clock: Clock;
  log: Logger;
  isStopping: () => boolean;
  enqueueChatTask: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
}

/**
 * Isolated per-principal task service for Admin (unified DMs) and ICE DMs:
 * - Intercepts `/t`, `/t <text>`, `/ok <id...>` at 0 tokens outside conversation history/FTS5
 * - Injects read-only open tasks into non-forwarded DM model queries when pending
 * - Sends at most 1 weekday >= 09:00 local reminder per principal (compacting `#1..#N` on Mondays)
 */
export class TaskService {
  private readonly store: Store;
  private readonly tasks: TaskStore;
  private readonly auth: AuthService;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly isStopping: () => boolean;
  private readonly enqueueChatTask: TaskServiceDeps['enqueueChatTask'];
  private readonly localClock: (ms: number) => LocalTimeParts;
  private readonly seenWaIds = new Set<string>();
  private reminderRun: Promise<string[]> | null = null;

  constructor(deps: TaskServiceDeps) {
    this.store = deps.store;
    this.tasks = new TaskStore(deps.store.db);
    this.auth = deps.auth;
    this.wa = deps.wa;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isStopping = deps.isStopping;
    this.enqueueChatTask = deps.enqueueChatTask;
    this.localClock = createLocalClock(deps.config.timeZone);
  }

  /** Returns the task owner key (`admin` or `ice:<id>`) only for authorized Admin or ICE DMs. */
  ownerForDirect(chatId: string, senderId: string): string | null {
    if (this.auth.isIce({ jid: senderId }) && this.auth.isIce({ jid: chatId })) {
      return this.auth.iceMemoryScope ?? null;
    }
    if (this.auth.isAdmin({ jid: senderId }) && this.auth.isAdmin({ jid: chatId })) {
      return this.auth.adminMemoryScope ?? null;
    }
    return null;
  }

  listOpenTasks(owner: string): StoredTask[] {
    return this.tasks.listOpenTasks(owner);
  }

  promptLines(owner: string | null): string[] {
    return owner ? formatTasksForPrompt(this.tasks.listOpenTasks(owner)) : [];
  }

  /** Intercepts own non-forwarded text task commands in Admin/ICE DMs before message persistence. */
  async tryHandleDirectMessage(
    msg: InboundMessage,
    senderId: string,
    now: number,
    onMatch: () => void,
  ): Promise<TaskCommandOutcome | null> {
    if (msg.offline || msg.kind !== 'text' || msg.isForwarded) return null;
    const owner = this.ownerForDirect(msg.chatId, senderId);
    if (!owner) return null;
    const cmd = parseTaskCommand(msg.text);
    if (!cmd) return null;

    const dedupKey = `${msg.chatId}:${msg.messageId}`;
    if (this.seenWaIds.has(dedupKey)) return { status: 'ignored', reason: 'duplicate' };
    if (this.seenWaIds.size >= MAX_SEEN_WA_IDS) {
      const oldest = this.seenWaIds.values().next().value;
      if (oldest !== undefined) this.seenWaIds.delete(oldest);
    }
    this.seenWaIds.add(dedupKey);

    if (now - msg.timestamp > TASK_MAX_AGE_MS) return { status: 'ignored', reason: 'stale_message' };
    onMatch();
    return this.enqueueChatTask(msg.chatId, () =>
      this.executeCommand({ owner, chatId: msg.chatId, senderId, replyToWaId: msg.messageId, cmd }),
    );
  }

  /** Checks weekday >= 09:00 local time and sends at most 1 open-tasks summary per owner per day. */
  processDailyReminders(): Promise<string[]> {
    if (this.reminderRun) return this.reminderRun;
    const run = this.runDailyReminders().finally(() => {
      if (this.reminderRun === run) this.reminderRun = null;
    });
    this.reminderRun = run;
    return run;
  }

  private async executeCommand(input: {
    owner: string;
    chatId: string;
    senderId: string;
    replyToWaId: string;
    cmd: TaskCommand;
  }): Promise<TaskCommandOutcome> {
    const { owner, chatId, senderId, replyToWaId, cmd } = input;
    if (!(await this.isOwnerAuthorized(owner, chatId))) {
      return { status: 'ignored', reason: this.auth.isConnected() ? 'unauthorized_dm' : 'disconnected' };
    }

    const now = this.clock.now();
    const profile = this.store.getProfile(senderId);
    const defaultLang = this.defaultLang(owner);
    let replyText: string;

    if (cmd.kind === 'list') {
      const open = this.tasks.listOpenTasks(owner);
      const lang = resolveTaskLang({ profile, fallbackText: open.map((t) => t.text).join(' '), defaultLang });
      replyText = formatTaskList(open, lang);
      this.log.info('task.listed', { owner, chatId, count: open.length });
    } else if (cmd.kind === 'add') {
      const created = this.tasks.createTask(owner, chatId, cmd.text, now);
      const lang = resolveTaskLang({ text: created.text, profile, defaultLang });
      replyText = formatTaskCreated(created, lang);
      this.log.info('task.created', { owner, chatId, taskId: created.id, taskText: created.text });
    } else if (cmd.ids.length === 0) {
      replyText = formatTaskInvalidId(resolveTaskLang({ profile, defaultLang }));
      this.log.info('task.close_rejected', { owner, chatId, reason: 'invalid_id' });
    } else {
      const { closed, missing } = this.tasks.deleteTasks(owner, cmd.ids);
      replyText = formatTasksDone(closed, missing, resolveTaskLang({ profile, defaultLang }));
      if (closed.length > 0) this.log.info('task.closed', { owner, chatId, taskIds: closed, missingIds: missing });
      else this.log.info('task.close_rejected', { owner, chatId, taskIds: missing, reason: 'not_found' });
    }

    const sent = await this.sendDirect(chatId, replyText, replyToWaId);
    return sent.status === 'sent'
      ? { status: 'task_replied', responseWaId: sent.waId }
      : { status: 'ignored', reason: 'send_failed' };
  }

  private async runDailyReminders(): Promise<string[]> {
    const owners = [this.auth.adminMemoryScope, this.auth.iceMemoryScope].filter((s): s is string => Boolean(s));
    if (owners.length === 0 || this.isStopping() || !this.auth.isConnected()) return [];

    const now = this.clock.now();
    const local = this.localClock(now);
    if (!isWeekday(local.weekday) || local.hour < 9) return [];

    const sentChats: string[] = [];
    for (const owner of owners) {
      if (this.isStopping() || !this.auth.isConnected()) break;
      const kvKey = `task_reminder_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;

      let open = this.tasks.listOpenTasks(owner);
      if (!open.some((t) => isCreatedBeforeLocalNine(this.localClock(t.createdAt), local.date))) {
        this.store.setKv(kvKey, local.date, now);
        continue;
      }

      const targetChatId = pickMostRecentTaskChatId(open)!;
      if (!(await this.isOwnerAuthorized(owner, targetChatId))) continue;
      if (local.weekday === 'Mon') open = this.tasks.compactTasks(owner);

      const personId = this.store.resolve({ jid: targetChatId }, this.clock.now()).personId;
      const lang = resolveTaskLang({
        profile: this.store.getProfile(personId),
        fallbackText: open.map((t) => t.text).join(' '),
        defaultLang: this.defaultLang(owner),
      });
      const sent = await this.sendDirect(targetChatId, formatTaskReminder(open, lang));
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

  private async sendDirect(
    chatId: string,
    text: string,
    replyToWaId?: string,
  ): Promise<{ status: 'sent'; waId: string } | { status: 'send_failed' }> {
    try {
      const sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
      return { status: 'sent', waId: sent.waId };
    } catch (err) {
      this.log.warn('task.send_failed', { chatId, error: err instanceof Error ? err.message : String(err) });
      return { status: 'send_failed' };
    }
  }

  private defaultLang(owner: string): Lang {
    return owner === this.auth.iceMemoryScope ? 'zh' : this.config.dmLang;
  }

  private async isOwnerAuthorized(owner: string, chatId: string): Promise<boolean> {
    const matchesOwner =
      owner === this.auth.adminMemoryScope
        ? this.auth.isAdmin({ jid: chatId })
        : owner === this.auth.iceMemoryScope && this.auth.isIce({ jid: chatId });
    return matchesOwner && (await this.auth.isChatAuthorized(chatId));
  }
}
