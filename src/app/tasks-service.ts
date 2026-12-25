import type { Config } from '../config.ts';
import { createLocalClock, isWeekday, type LocalClock } from '../domain/local-clock.ts';
import {
  formatTaskCreated,
  formatTaskInvalidId,
  formatTaskList,
  formatTaskReminder,
  formatTasksDone,
  formatTasksForPrompt,
  isCreatedBeforeLocalNine,
  parseTaskCommand,
  pickMostRecentTaskChatId,
  type StoredTask,
  type TaskCommand,
} from '../domain/tasks.ts';
import { resolvePersonalLang } from '../domain/text.ts';
import type { InboundMessage } from '../domain/types.ts';
import type { Store } from '../memory/store.ts';
import { TaskStore } from '../memory/tasks-store.ts';
import type { AuthService } from './auth-service.ts';
import { DirectCommandRunner, type DirectCommandContext, type DirectCommandOutcome } from './direct-command.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

export type TaskCommandOutcome = DirectCommandOutcome<'task_replied'>;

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
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly isStopping: () => boolean;
  private readonly direct: DirectCommandRunner;
  private readonly localClock: LocalClock;
  private reminderRun: Promise<string[]> | null = null;

  constructor(deps: TaskServiceDeps) {
    this.store = deps.store;
    this.tasks = new TaskStore(deps.store.db);
    this.auth = deps.auth;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isStopping = deps.isStopping;
    this.direct = new DirectCommandRunner(deps, 'task');
    this.localClock = createLocalClock(deps.config.timeZone);
  }

  listOpenTasks(owner: string): StoredTask[] {
    return this.tasks.listOpenTasks(owner);
  }

  promptLines(owner: string): string[] {
    return formatTasksForPrompt(this.tasks.listOpenTasks(owner));
  }

  /** Intercepts own non-forwarded text task commands in Admin/ICE DMs before message persistence. */
  tryHandleDirectMessage(
    msg: InboundMessage,
    senderId: string,
    now: number,
    onMatch: () => void,
  ): Promise<TaskCommandOutcome | null> {
    return this.direct.tryHandle({
      msg,
      senderId,
      now,
      onMatch,
      parse: parseTaskCommand,
      offlineReason: 'offline_task_command',
      replyStatus: 'task_replied',
      execute: (ctx) => this.executeCommand(ctx),
    });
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

  private executeCommand({ owner, chatId, senderId, cmd, defaultLang }: DirectCommandContext<TaskCommand>): string {
    const now = this.clock.now();
    const profile = this.store.getProfile(senderId);

    if (cmd.kind === 'list') {
      const open = this.tasks.listOpenTasks(owner);
      const lang = resolvePersonalLang({ profile, fallbackText: open.map((t) => t.text).join(' '), defaultLang });
      this.log.info('task.listed', { owner, chatId, count: open.length });
      return formatTaskList(open, lang);
    }
    if (cmd.kind === 'add') {
      const created = this.tasks.createTask(owner, chatId, cmd.text, now);
      const lang = resolvePersonalLang({ text: created.text, profile, defaultLang });
      this.log.info('task.created', { owner, chatId, taskId: created.id, taskText: created.text });
      return formatTaskCreated(created, lang);
    }
    if (cmd.ids.length === 0) {
      this.log.info('task.close_rejected', { owner, chatId, reason: 'invalid_id' });
      return formatTaskInvalidId(resolvePersonalLang({ profile, defaultLang }));
    }
    const { closed, missing } = this.tasks.deleteTasks(owner, cmd.ids);
    if (closed.length > 0) this.log.info('task.closed', { owner, chatId, taskIds: closed, missingIds: missing });
    else this.log.info('task.close_rejected', { owner, chatId, taskIds: missing, reason: 'not_found' });
    return formatTasksDone(closed, missing, resolvePersonalLang({ profile, defaultLang }));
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

      let open = this.tasks.listOpenTasks(owner);
      if (!open.some((t) => isCreatedBeforeLocalNine(this.localClock.parts(t.createdAt), local.date))) {
        this.store.setKv(kvKey, local.date, now);
        continue;
      }

      const targetChatId = pickMostRecentTaskChatId(open)!;
      if (!(await this.auth.isPersonalDirectAuthorized(owner, targetChatId))) continue;
      if (local.weekday === 'Mon') open = this.tasks.compactTasks(owner);

      const personId = this.store.resolve({ jid: targetChatId }, this.clock.now()).personId;
      const lang = resolvePersonalLang({
        profile: this.store.getProfile(personId),
        fallbackText: open.map((t) => t.text).join(' '),
        defaultLang: this.direct.defaultLang(owner),
      });
      const sent = await this.direct.sendDirect(targetChatId, formatTaskReminder(open, lang));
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
}
