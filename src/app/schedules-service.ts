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
import { resolvePersonalLang } from '../domain/text.ts';
import type { InboundMessage, Lang } from '../domain/types.ts';
import { ScheduleStore } from '../memory/schedules-store.ts';
import type { Store } from '../memory/store.ts';
import type { AuthService } from './auth-service.ts';
import { DirectCommandRunner, type DirectCommandContext, type DirectCommandOutcome } from './direct-command.ts';
import type { Clock, Logger, WhatsAppPort } from './ports.ts';

export type ScheduleCommandOutcome = DirectCommandOutcome<'schedule_replied'>;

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
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly isStopping: () => boolean;
  private readonly sendAndStore: SendAndStore;
  private readonly direct: DirectCommandRunner;
  private readonly localClock: LocalClock;
  private dispatchRun: Promise<void> | null = null;

  constructor(deps: ScheduleServiceDeps) {
    this.store = deps.store;
    this.schedules = new ScheduleStore(deps.store.db);
    this.auth = deps.auth;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.isStopping = deps.isStopping;
    this.sendAndStore = deps.sendAndStore;
    this.direct = new DirectCommandRunner(deps, 'schedule');
    this.localClock = createLocalClock(deps.config.timeZone);
  }

  listPending(owner: string): StoredSchedule[] {
    return this.schedules.listPending(owner);
  }

  /** Intercepts own non-forwarded text `/s` and `/sx` commands in Admin/ICE DMs before message persistence. */
  tryHandleDirectMessage(
    msg: InboundMessage,
    senderId: string,
    now: number,
    onMatch: () => void,
  ): Promise<ScheduleCommandOutcome | null> {
    return this.direct.tryHandle({
      msg,
      senderId,
      now,
      onMatch,
      parse: parseScheduleCommand,
      offlineReason: 'offline_schedule_command',
      replyStatus: 'schedule_replied',
      execute: (ctx) => this.executeCommand(ctx),
    });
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

  private executeCommand({ owner, chatId, senderId, cmd, defaultLang }: DirectCommandContext<ScheduleCommand>): string {
    const profile = this.store.getProfile(senderId);

    if (cmd.kind === 'list') {
      const pending = this.schedules.listPending(owner);
      const lang = resolvePersonalLang({
        profile,
        fallbackText: pending.map((s) => s.text).join(' '),
        defaultLang,
      });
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
    const { deleted, missing } = this.schedules.deleteByIds(owner, cmd.ids);
    if (deleted.length > 0) this.log.info('schedule.cancelled', { owner, chatId, scheduleIds: deleted, missingIds: missing });
    else this.log.info('schedule.cancel_rejected', { owner, chatId, scheduleIds: missing, reason: 'not_found' });
    return formatSchedulesCancelled(deleted, missing, resolvePersonalLang({ profile, defaultLang }));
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
    for (const owner of this.auth.personalScopes()) {
      if (deferredOwners.has(owner)) continue;
      const kvKey = `schedule_compact_date:${owner}`;
      if (this.store.getKv(kvKey) === local.date) continue;
      this.schedules.compact(owner);
      this.store.setKv(kvKey, local.date, this.clock.now());
    }
  }

  private async checkTargetAccess(owner: string, targetChatId: string): Promise<TargetAccessState> {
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
