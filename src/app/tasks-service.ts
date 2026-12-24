import type { Config } from '../config.ts';
import {
  createLocalClock,
  formatTaskCreated,
  formatTaskDone,
  formatTaskInvalidId,
  formatTaskList,
  formatTaskNotFound,
  formatTaskReminder,
  formatTasksForPrompt,
  isCreatedBeforeLocalNine,
  isWeekday,
  pickMostRecentTaskChatId,
  resolveTaskLang,
  type LocalTimeParts,
  type StoredTask,
  type TaskCommand,
} from '../domain/tasks.ts';
import type { Store } from '../memory/store.ts';
import { TaskStore } from '../memory/tasks-store.ts';
import type { AuthService } from './auth-service.ts';
import type { Clock, Logger } from './ports.ts';

export type SendTaskReply = (
  chatId: string,
  text: string,
  replyToWaId?: string,
  authorized?: () => Promise<boolean>,
) => Promise<
  | { status: 'sent'; id: number | null; waId: string }
  | { status: 'unauthorized' }
  | { status: 'send_failed'; error: string }
>;

export type TaskCommandOutcome =
  | { status: 'task_replied'; responseWaId: string }
  | { status: 'ignored'; reason: string };

interface TaskServiceDeps {
  store: Store;
  auth: AuthService;
  config: Config;
  clock: Clock;
  log: Logger;
  isStopping: () => boolean;
  sendReply: SendTaskReply;
  enqueueChatTask: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
}

/**
 * Isolated per-principal task service for Admin (unified DMs) and ICE DMs:
 * - Deterministic 0-token commands (`/t`, `/t <text>`, `/ok <id>`)
 * - Read-only prompt lines for non-translation, non-forwarded DM queries
 * - Weekday 09:00 local reminder (at most once per day per principal, no same-day retroactive fire)
 */
export class TaskService {
  private readonly store: Store;
  private readonly tasks: TaskStore;
  private readonly auth: AuthService;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly isStopping: () => boolean;
  private readonly sendReply: SendTaskReply;
  private readonly enqueueChatTask: TaskServiceDeps['enqueueChatTask'];
  private readonly localClock: (ms: number) => LocalTimeParts;
  private reminderRun: Promise<string[]> | null = null;

  constructor(deps: TaskServiceDeps) {
    this.store = deps.store;
    this.tasks = new TaskStore(deps.store.db);
    this.auth = deps.auth;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isStopping = deps.isStopping;
    this.sendReply = deps.sendReply;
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

  promptLines(owner: string): string[] {
    return formatTasksForPrompt(this.tasks.listOpenTasks(owner));
  }

  async executeCommand(input: {
    owner: string;
    chatId: string;
    senderId: string;
    replyToWaId: string;
    cmd: TaskCommand;
  }): Promise<TaskCommandOutcome> {
    const { owner, chatId, senderId, replyToWaId, cmd } = input;
    const authorized = () => this.isOwnerAuthorized(owner, chatId);
    if (!(await authorized())) return { status: 'ignored', reason: this.unauthorizedReason() };

    const now = this.clock.now();
    const profile = this.store.getProfile(senderId);
    let replyText: string;

    if (cmd.kind === 'list') {
      const open = this.tasks.listOpenTasks(owner);
      const lang = resolveTaskLang({
        profile,
        fallbackText: open.map((t) => t.text).join(' '),
        dmLang: this.config.dmLang,
      });
      replyText = formatTaskList(open, lang);
      this.log.info('task.listed', { owner, chatId, count: open.length });
    } else if (cmd.kind === 'add') {
      const created = this.tasks.createTask(owner, chatId, cmd.text, now);
      const lang = resolveTaskLang({ text: created.text, profile, dmLang: this.config.dmLang });
      replyText = formatTaskCreated(created, lang);
      this.log.info('task.created', { owner, chatId, taskId: created.id, taskText: created.text });
    } else if (cmd.id === null) {
      const lang = resolveTaskLang({ profile, dmLang: this.config.dmLang });
      replyText = formatTaskInvalidId(lang);
      this.log.info('task.close_rejected', { owner, chatId, reason: 'invalid_id' });
    } else {
      const closed = this.tasks.closeTask(owner, cmd.id, now);
      const lang = resolveTaskLang({
        profile,
        fallbackText: closed?.text ?? null,
        dmLang: this.config.dmLang,
      });
      if (closed) {
        replyText = formatTaskDone(closed.id, lang);
        this.log.info('task.closed', { owner, chatId, taskId: closed.id });
      } else {
        replyText = formatTaskNotFound(cmd.id, lang);
        this.log.info('task.close_rejected', { owner, chatId, taskId: cmd.id, reason: 'not_found' });
      }
    }

    const sent = await this.sendReply(chatId, replyText, replyToWaId, authorized);
    if (sent.status !== 'sent') {
      return { status: 'ignored', reason: sent.status === 'unauthorized' ? this.unauthorizedReason() : 'send_failed' };
    }
    return { status: 'task_replied', responseWaId: sent.waId };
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

  private async runDailyReminders(): Promise<string[]> {
    if (this.isStopping() || !this.auth.isConnected()) return [];
    const owners = this.activeOwners();
    if (owners.length === 0) return [];

    const now = this.clock.now();
    const local = this.localClock(now);
    if (!isWeekday(local.weekday) || local.hour < 9) return [];

    const sentChats: string[] = [];
    for (const owner of owners) {
      if (this.isStopping() || !this.auth.isConnected()) break;
      const kvKey = `task_reminder_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;

      const open = this.tasks.listOpenTasks(owner);
      if (!open.some((t) => isCreatedBeforeLocalNine(this.localClock(t.createdAt), local.date))) {
        this.store.setKv(kvKey, local.date, now);
        continue;
      }

      const targetChatId = pickMostRecentTaskChatId(open.filter((t) => this.isOwnerChat(owner, t.chatId)));
      if (!targetChatId) continue;

      const delivered = await this.enqueueChatTask(targetChatId, async () => {
        if (this.store.getKv(kvKey) === local.date) return false;
        const currentOpen = this.tasks.listOpenTasks(owner);
        if (!currentOpen.some((t) => isCreatedBeforeLocalNine(this.localClock(t.createdAt), local.date))) {
          this.store.setKv(kvKey, local.date, this.clock.now());
          return false;
        }
        const personId = this.store.resolve({ jid: targetChatId }, this.clock.now()).personId;
        const profile = this.store.getProfile(personId);
        const lang = resolveTaskLang({
          profile,
          fallbackText: currentOpen.map((t) => t.text).join(' '),
          dmLang: this.config.dmLang,
        });
        const sent = await this.sendReply(
          targetChatId,
          formatTaskReminder(currentOpen, lang),
          undefined,
          () => this.isOwnerAuthorized(owner, targetChatId),
        );
        if (sent.status !== 'sent') return false;
        this.store.setKv(kvKey, local.date, this.clock.now());
        this.log.info('task.reminder_sent', {
          owner,
          chatId: targetChatId,
          date: local.date,
          count: currentOpen.length,
          waId: sent.waId,
        });
        return true;
      });
      if (delivered) sentChats.push(targetChatId);
    }

    return sentChats;
  }

  private activeOwners(): string[] {
    const owners: string[] = [];
    if (this.auth.adminMemoryScope) owners.push(this.auth.adminMemoryScope);
    if (this.auth.iceMemoryScope) owners.push(this.auth.iceMemoryScope);
    return owners;
  }

  private isOwnerChat(owner: string, chatId: string): boolean {
    if (owner === this.auth.adminMemoryScope) return this.auth.isAdmin({ jid: chatId });
    if (owner === this.auth.iceMemoryScope) return this.auth.isIce({ jid: chatId });
    return false;
  }

  private async isOwnerAuthorized(owner: string, chatId: string): Promise<boolean> {
    return this.isOwnerChat(owner, chatId) && (await this.auth.isChatAuthorized(chatId));
  }

  private unauthorizedReason(): string {
    return this.auth.isConnected() ? 'unauthorized_dm' : 'disconnected';
  }
}
