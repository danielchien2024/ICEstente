import type { Config } from '../config.ts';
import { evaluateGroupAccess, isAuthorizer, isGroupJid, normalizeJid, phoneJid, refIds, type ResolvedPerson } from '../domain/identity.ts';
import type { ParticipantRole, PersonRef, StoredMessage } from '../domain/types.ts';
import { ADMIN_MEMORY_SCOPE, type ChatRow, type ChatStatus, type ResolvedIdentity, type Store } from '../memory/store.ts';
import type { Clock, Logger, ParticipantChange, WhatsAppPort } from './ports.ts';

export type AccessScope = 'local' | 'ice' | 'admin';
type ScheduleTargetAccess = 'authorized' | 'revoked' | 'defer';

interface DirectAuthResult {
  authorized: boolean;
  identity: ResolvedIdentity;
}

/** Re-verify cached group status periodically even if a WhatsApp participant event is missed. */
const STATUS_RECHECK_TTL_MS = 2 * 60_000;
/** Window compensating for WhatsApp's eventually-consistent `groupMetadata` right after add/remove. */
const TRANSIENT_OVERRIDE_TTL_MS = 60_000;
/** Tolerance for network/audio-upload delay on a group's very first live evaluation. */
const FIRST_CHECK_ICE_SLACK_MS = 60_000;

interface TransientGroupState {
  removed: Map<string, number>;
  added: Map<string, { ref: PersonRef; expiresAt: number }>;
}

/**
 * Presence-based authorization manager:
 * - A group is active iff at least one confirmed authorizer is present.
 * - Uncertainty (missing metadata or unresolved LIDs with no confirmed authorizer) suspends without leaving.
 * - Unauthorized groups enter `pending_leave` immediately and are left after `leaveConfirmDelayMs` + fresh recheck.
 * - Direct messages are processed exclusively for authorizers, with unified scope rules for `local`, `ice`, and `admin`.
 */
export class AuthService {
  private readonly store: Store;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly inFlightEval = new Map<string, Promise<ChatStatus>>();
  private readonly transient = new Map<string, TransientGroupState>();
  private readonly iceEntries: ReadonlySet<string>;
  private evalGeneration = 0;

  constructor(deps: { store: Store; wa: WhatsAppPort; config: Config; clock: Clock; log: Logger }) {
    this.store = deps.store;
    this.wa = deps.wa;
    this.config = deps.config;
    this.clock = deps.clock;
    this.log = deps.log;
    this.iceEntries = new Set(deps.config.iceId ? [deps.config.iceId] : []);
  }

  /** Persists LID↔phone links whenever the transport reports contacts or participants. */
  registerIdentities(refs: readonly PersonRef[]): void {
    for (const ref of refs) this.store.resolve(ref);
  }

  checkDirectSender(sender: PersonRef): DirectAuthResult {
    const identity = this.store.resolve(sender);
    const person: ResolvedPerson = { jid: identity.jid, phone: identity.phone };
    const authorized = isAuthorizer(person, this.config.authorizers);
    return { authorized, identity };
  }

  get iceMemoryScope(): string | undefined {
    return this.config.iceId ? 'ice:' + this.config.iceId : undefined;
  }

  get adminMemoryScope(): string | undefined {
    return this.config.admins.size > 0 ? ADMIN_MEMORY_SCOPE : undefined;
  }

  /** Configured personal scopes (Admin and/or ICE). */
  personalScopes(): string[] {
    return [this.adminMemoryScope, this.iceMemoryScope].filter((s): s is string => Boolean(s));
  }

  /** Resolves the personal memory/command owner scope for an ICE or Admin DM (null for other chats/senders). */
  personalDirectScope(chatId: string, senderId = chatId): string | null {
    const senderRole = this.participantRole({ jid: senderId });
    if (senderRole === 'member') return null;
    const chatRole = senderId === chatId ? senderRole : this.participantRole({ jid: chatId });
    if (senderRole !== chatRole) return null;
    return senderRole === 'ice' ? (this.iceMemoryScope ?? null) : (this.adminMemoryScope ?? null);
  }

  /** Verifies that `chatId` is an active authorized DM belonging to `scope`. */
  async isPersonalDirectAuthorized(scope: string, chatId: string): Promise<boolean> {
    return this.personalDirectScope(chatId) === scope && (await this.isChatAuthorized(chatId));
  }

  private matchesResolved(resolved: ResolvedIdentity, lid: string | null, entries: ReadonlySet<string>): boolean {
    if (entries.size === 0) return false;
    if (isAuthorizer({ jid: resolved.jid, phone: resolved.phone }, entries)) return true;
    if (lid && entries.has(lid)) return true;
    for (const entry of entries) {
      const target = this.store.resolve({ jid: entry.includes('@') ? entry : phoneJid(entry) });
      if (resolved.jid === target.jid || resolved.personId === target.personId) return true;
    }
    return false;
  }

  isIce(ref: PersonRef): boolean {
    if (this.iceEntries.size === 0) return false;
    return this.matchesResolved(this.store.resolve(ref), refIds(ref).lid, this.iceEntries);
  }

  /** Unified Admin identity (all configured ADMIN_NUMBERS/LIDs, strictly distinct from ICE). */
  isAdmin(ref: PersonRef): boolean {
    return this.participantRole(ref) === 'admin';
  }

  /** Validates whether `owner` may still dispatch a scheduled message to `targetChatId`. */
  async checkScheduleTarget(owner: string, targetChatId: string): Promise<ScheduleTargetAccess> {
    if (!this.isConnected()) return 'defer';
    if (!isGroupJid(targetChatId)) {
      return (await this.isPersonalDirectAuthorized(owner, targetChatId)) ? 'authorized' : 'revoked';
    }
    const isAdminOwner = owner === this.adminMemoryScope;
    const isIceOwner = owner === this.iceMemoryScope;
    if (!this.config.iceId || (!isAdminOwner && !isIceOwner)) return 'revoked';
    const existing = this.store.getChat(targetChatId);
    if (!existing || existing.status === 'left' || existing.status === 'unauthorized') return 'revoked';

    const status = await this.checkGroupForMessage(targetChatId);
    if (!this.isConnected() || status === 'suspended') return 'defer';
    if (status !== 'active') return 'revoked';

    const hasIce = this.store.hasIcePresence(targetChatId, this.config.iceId);
    return hasIce && (isIceOwner || this.store.hasAdminPresence(targetChatId)) ? 'authorized' : 'revoked';
  }

  participantRole(ref: PersonRef): ParticipantRole {
    if (this.iceEntries.size === 0 && this.config.admins.size === 0) return 'member';
    const resolved = this.store.resolve(ref);
    const lid = refIds(ref).lid;
    if (this.matchesResolved(resolved, lid, this.iceEntries)) return 'ice';
    if (this.matchesResolved(resolved, lid, this.config.admins)) return 'admin';
    return 'member';
  }

  /** All active DM chat IDs currently belonging to the unified Admin principal. */
  adminDirectChatIds(currentChatId?: string): string[] {
    const ids = new Set<string>();
    if (currentChatId && this.isAdmin({ jid: currentChatId })) ids.add(currentChatId);
    for (const chat of this.store.listChats('direct', ['active'])) {
      if (this.isAdmin({ jid: chat.id })) ids.add(chat.id);
    }
    return [...ids];
  }

  /** Project the resolved author for the model without changing the stored WhatsApp name. */
  contextMessage(message: StoredMessage): StoredMessage {
    return !message.isBot && this.isIce({ jid: message.senderId }) ? { ...message, senderName: 'ICE' } : message;
  }

  private async confirmScopedGroup(chatId: string, scope: 'ice' | 'admin'): Promise<boolean> {
    if (!this.config.iceId) return false;
    if (scope === 'admin' && this.config.admins.size === 0) return false;
    if (!(await this.isChatAuthorized(chatId))) return false;
    if (!this.store.hasIcePresence(chatId, this.config.iceId)) return false;
    return scope === 'ice' || this.store.hasAdminPresence(chatId);
  }

  /** Active groups readable by `scope` (`ice` = ICE present; `admin` = `Admin ∩ ICE`; `local` = none). */
  async accessibleGroups(scope: AccessScope): Promise<ChatRow[]> {
    if (scope === 'local' || !this.config.iceId) return [];
    if (scope === 'admin' && this.config.admins.size === 0) return [];
    const groups = this.store.listChats('group', ['active']);
    const confirmed = await Promise.all(groups.map((g) => this.confirmScopedGroup(g.id, scope)));
    return groups.filter((_, i) => confirmed[i]);
  }

  /** Authorize every original source of earlier private replies as well as the selected messages. */
  evidence(chatId: string, scope: AccessScope, groups: ReadonlyMap<string, string>) {
    const direct = this.store.getChat(chatId)?.type === 'direct';
    const checked = new Map<number, boolean>();
    const readable = (message: StoredMessage): boolean => {
      const known = checked.get(message.id);
      if (known !== undefined) return known;
      checked.set(message.id, false);
      let allowed = message.chatId === chatId;
      if (!allowed && scope !== 'local') {
        if (this.config.iceId && groups.has(message.chatId)) {
          allowed =
            this.store.hasIcePresence(message.chatId, this.config.iceId) &&
            (scope === 'ice' || this.store.hasAdminPresence(message.chatId)) &&
            this.store.wasVisible(message.id, this.config.iceId);
        } else {
          const otherChat = this.store.getChat(message.chatId);
          if (otherChat?.type === 'direct') {
            if (scope === 'ice') {
              allowed = !message.isBot && this.isIce({ jid: message.chatId }) && this.isIce({ jid: message.senderId });
            } else if (otherChat.status === 'active') {
              allowed = this.isAdmin({ jid: message.chatId }) && (message.isBot || this.isAdmin({ jid: message.senderId }));
            }
          }
        }
      }
      if (allowed && message.isBot && direct) {
        const req = this.store.requestByResponseMessage(message.id);
        allowed = !!req && req.sources.every((id) => {
          const original = this.store.getMessage(id);
          return !!original && readable(original);
        });
      }
      checked.set(message.id, allowed);
      return allowed;
    };
    return readable;
  }

  private collectSourceOrigins(ids: readonly number[]): Set<string> {
    const origins = new Set<string>();
    const visited = new Set<number>();
    const queue = [...ids];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const m = this.store.getMessage(id);
      if (!m) continue;
      origins.add(m.chatId);
      if (m.isBot) {
        for (const srcId of this.store.requestByResponseMessage(m.id)?.sources ?? []) {
          if (!visited.has(srcId)) queue.push(srcId);
        }
      }
    }
    return origins;
  }

  /** Unified pre-call and pre-send authorization over chat and referenced source origins for `local`, `ice`, or `admin`. */
  async canUseSources(
    chatId: string,
    scope: AccessScope,
    groups: ReadonlyMap<string, string>,
    ids: readonly number[],
  ): Promise<boolean> {
    if (scope === 'local') return this.isChatAuthorized(chatId);
    const ownsChat = scope === 'ice' ? this.isIce({ jid: chatId }) : this.isAdmin({ jid: chatId });
    if (!(await this.isChatAuthorized(chatId)) || !ownsChat) return false;
    const sources = ids.map((id) => this.store.getMessage(id));
    const origins = this.collectSourceOrigins(ids);
    const used = [...groups.keys()].filter((id) => origins.has(id));
    if (used.length > 0) {
      const confirmed = await Promise.all(used.map((id) => this.confirmScopedGroup(id, scope)));
      if (confirmed.includes(false)) return false;
    }
    const readable = this.evidence(chatId, scope, groups);
    return this.isConnected() && sources.every((m) => m && readable(m));
  }

  isConnected(): boolean {
    return this.wa.isConnected();
  }

  /** Single source of truth for whether a chat may process requests, call Gemini, or receive replies. */
  async isChatAuthorized(chatId: string): Promise<boolean> {
    if (!this.isConnected()) return false;
    const chat = this.store.getChat(chatId);
    if (!chat) return false;
    if (chat.type === 'direct') return chat.status === 'active' && this.checkDirectSender({ jid: chatId }).authorized;
    return (await this.isGroupActive(chatId)) && (await this.checkGroupForMessage(chatId)) === 'active';
  }

  /** Checks whether a group is still authorized, awaiting any in-flight evaluation first. */
  private async isGroupActive(chatId: string): Promise<boolean> {
    if (!this.isConnected()) return false;
    await this.inFlightEval.get(chatId);
    if (!this.isConnected()) return false;
    const chat = this.store.getChat(chatId);
    return chat?.status === 'active' && chat.evaluatedAt !== null;
  }

  /** Fast path for inbound group messages: awaits in-flight eval and reuses fresh status within TTL. */
  async checkGroupForMessage(chatId: string, chatName?: string, liveMessageTs?: number): Promise<ChatStatus> {
    if (!this.isConnected()) return 'suspended';
    await this.inFlightEval.get(chatId);
    if (!this.isConnected()) return 'suspended';
    const existing = this.store.getChat(chatId);
    const fresh = existing?.evaluatedAt != null && this.clock.now() - existing.evaluatedAt < STATUS_RECHECK_TTL_MS;
    if (fresh && (existing.status === 'active' || existing.status === 'pending_leave' || existing.status === 'unauthorized')) {
      if (chatName && existing.name !== chatName) this.store.ensureChat(chatId, 'group', chatName);
      return existing.status;
    }
    return this.evaluateGroup(chatId, { chatName, liveMessageTs });
  }

  /** Evaluates a group's membership (serialized per chat) and persists its status. */
  async evaluateGroup(
    chatId: string,
    opts: { chatName?: string; liveMessageTs?: number; ignoreTransientOverrides?: boolean; trigger?: string } = {},
  ): Promise<ChatStatus> {
    return this.enqueueEval(chatId, () => this.runEvaluateGroup(chatId, opts));
  }

  async onParticipantsChanged(chatId: string, change?: ParticipantChange): Promise<ChatStatus> {
    if (!change) return this.evaluateGroup(chatId, { trigger: 'participants_changed' });
    const now = this.clock.now();

    if (change.action === 'remove') {
      const botRemoved = this.includesBot(change.participants);
      if (change.participants.some((p) => this.isIce(p)) || botRemoved) this.store.setIcePresence(chatId, null, now);
      if (change.participants.some((p) => this.isAdmin(p)) || botRemoved) this.store.setAdminPresence(chatId, false);
      if (botRemoved) {
        this.transient.delete(chatId);
        return this.enqueueEval(chatId, async () => {
          const existing = this.store.ensureChat(chatId, 'group', null);
          if (existing.status !== 'left') {
            this.store.setChatStatus(chatId, 'left', null, this.clock.now());
            this.log.info('auth.group_bot_removed', { chatId, prevStatus: existing.status });
          }
          return 'left';
        });
      }
      if (this.store.getChat(chatId)?.status === 'left') return 'left';
      this.applyTransientChange(chatId, 'remove', change.participants, now);
      this.store.invalidateActiveGroups(chatId);
    } else if (change.action === 'add') {
      this.applyTransientChange(chatId, 'add', change.participants, now);
    } else if (this.store.getChat(chatId)?.status === 'left') {
      return 'left';
    }

    return this.evaluateGroup(chatId, { trigger: `participants_${change.action}` });
  }

  onDisconnect(): void {
    this.evalGeneration++;
    this.store.clearIcePresence();
    this.store.clearAdminPresence();
    for (const s of this.transient.values()) s.added.clear();
    this.store.invalidateActiveGroups();
  }

  async onReconnect(): Promise<void> {
    for (const s of this.transient.values()) s.added.clear();
    this.store.invalidateActiveGroups();
    for (const g of this.store.listChats('group', ['active', 'suspended', 'pending_leave', 'unknown'])) {
      if (!this.isConnected()) return;
      await this.evaluateGroup(g.id, { trigger: 'reconnect' });
    }
  }

  async processPendingLeaves(): Promise<string[]> {
    if (this.config.unauthorizedGroupAction !== 'leave') return [];
    const now = this.clock.now();
    const left: string[] = [];

    for (const g of this.store.listChats('group', ['pending_leave'])) {
      if (g.leaveAfter === null || g.leaveAfter > now) continue;
      const rechecked = await this.evaluateGroup(g.id, { ignoreTransientOverrides: true, trigger: 'pending_leave_confirm' });
      if (rechecked !== 'pending_leave') continue;
      try {
        await this.wa.leaveGroup(g.id);
        this.transient.delete(g.id);
        this.store.setChatStatus(g.id, 'left', null, this.clock.now());
        this.log.info('auth.group_left', { chatId: g.id });
        left.push(g.id);
      } catch (err) {
        this.log.error('auth.group_leave_failed', { chatId: g.id, error: err });
      }
    }
    return left;
  }

  private async enqueueEval(chatId: string, fn: () => Promise<ChatStatus>): Promise<ChatStatus> {
    const prev = this.inFlightEval.get(chatId);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(fn);
    this.inFlightEval.set(chatId, run);
    try {
      return await run;
    } finally {
      if (this.inFlightEval.get(chatId) === run) this.inFlightEval.delete(chatId);
    }
  }

  private async runEvaluateGroup(
    chatId: string,
    opts: { chatName?: string; liveMessageTs?: number; ignoreTransientOverrides?: boolean; trigger?: string },
  ): Promise<ChatStatus> {
    const now = this.clock.now();
    const gen = this.evalGeneration;
    const prev = this.store.ensureChat(chatId, 'group', opts.chatName ?? null);
    if (!this.isConnected()) return 'suspended';

    let rawParticipants: readonly PersonRef[] | null;
    let subject: string | null = null;
    try {
      const meta = await this.wa.getGroupMetadata(chatId);
      rawParticipants = meta?.participants ?? null;
      subject = meta?.name?.trim() || null;
    } catch (err) {
      this.log.warn('auth.metadata_error', { chatId, error: err });
      rawParticipants = null;
    }
    if (this.evalGeneration !== gen || !this.isConnected()) return 'suspended';
    if (subject && subject !== prev.name) this.store.ensureChat(chatId, 'group', subject);

    const { access, others, participantCount, staleRemovedFiltered, staleAddedMerged } = this.evaluateParticipants(
      chatId,
      rawParticipants,
      now,
      opts.ignoreTransientOverrides === true,
    );
    const ice = this.config.iceId;
    const firstLive = prev.status === 'unknown' && prev.evaluatedAt === null && opts.liveMessageTs !== undefined;
    const iceSince =
      firstLive && opts.liveMessageTs! <= now && now - opts.liveMessageTs! <= FIRST_CHECK_ICE_SLACK_MS
        ? opts.liveMessageTs!
        : now;
    const toRef = (p: ResolvedPerson): PersonRef => ({ jid: p.jid, ...(p.phone ? { phone: p.phone } : {}) });
    const icePresent = access.status === 'authorized' && !!ice && others.some((p) => this.isIce(toRef(p)));
    this.store.setIcePresence(chatId, icePresent ? ice : null, iceSince);
    const adminPresent = access.status === 'authorized' && this.config.admins.size > 0 && others.some((p) => this.isAdmin(toRef(p)));
    this.store.setAdminPresence(chatId, adminPresent);
    const trigger = opts.trigger ?? 'evaluate';

    if (staleRemovedFiltered > 0 || staleAddedMerged > 0) {
      this.log.warn('auth.group_stale_metadata_adjusted', { chatId, staleRemovedFiltered, staleAddedMerged, trigger });
    }

    if (access.status === 'authorized') {
      this.store.setChatStatus(chatId, 'active', null, now);
      if (prev.status !== 'active' || opts.trigger) {
        this.log.info('auth.group_authorized', {
          chatId,
          prevStatus: prev.status,
          participantCount,
          authorizerCount: access.authorizers.length,
          trigger,
        });
      }
      return 'active';
    }

    if (access.status === 'uncertain') {
      this.store.setChatStatus(chatId, 'suspended', null, now);
      this.log.warn('auth.group_suspended', { chatId, prevStatus: prev.status, reason: access.reason, participantCount, trigger });
      return 'suspended';
    }

    if (this.config.unauthorizedGroupAction === 'ignore') {
      this.store.setChatStatus(chatId, 'unauthorized', null, now);
      this.log.info('auth.group_unauthorized_ignored', { chatId, prevStatus: prev.status, participantCount });
      return 'unauthorized';
    }

    const leaveAfter =
      prev.status === 'pending_leave' && prev.leaveAfter !== null ? prev.leaveAfter : now + this.config.leaveConfirmDelayMs;
    this.store.setChatStatus(chatId, 'pending_leave', leaveAfter, now);
    if (prev.status !== 'pending_leave' || opts.trigger) {
      this.log.info('auth.group_pending_leave', { chatId, prevStatus: prev.status, participantCount, leaveAfter, trigger });
    }
    return 'pending_leave';
  }

  private evaluateParticipants(
    chatId: string,
    raw: readonly PersonRef[] | null,
    now: number,
    ignoreTransient: boolean,
  ) {
    if (raw === null) {
      return { access: evaluateGroupAccess(null, this.config.authorizers), others: [] as ResolvedPerson[], participantCount: 0, staleRemovedFiltered: 0, staleAddedMerged: 0 };
    }
    const { removed, added } = ignoreTransient ? { removed: null, added: [] } : this.activeTransient(chatId, now);
    if (raw.length === 0 && added.length === 0) {
      return { access: evaluateGroupAccess([], this.config.authorizers), others: [] as ResolvedPerson[], participantCount: 0, staleRemovedFiltered: 0, staleAddedMerged: 0 };
    }

    const botIds = this.wa.getBotIdentity().ids;
    const others: ResolvedPerson[] = [];
    const seen = new Set<string>();
    let staleRemovedFiltered = 0;
    let staleAddedMerged = 0;

    for (const p of raw) {
      const resolved = this.store.resolve(p);
      const keys = this.identityKeys(p, resolved);
      if (keys.some((k) => botIds.has(k))) continue;
      if (removed && keys.some((k) => removed.has(k))) {
        staleRemovedFiltered++;
        continue;
      }
      for (const k of keys) seen.add(k);
      others.push({ jid: resolved.jid, phone: resolved.phone });
    }

    for (const p of added) {
      const resolved = this.store.resolve(p);
      const keys = this.identityKeys(p, resolved);
      if (keys.some((k) => botIds.has(k) || seen.has(k) || (removed?.has(k) ?? false))) continue;
      for (const k of keys) seen.add(k);
      others.push({ jid: resolved.jid, phone: resolved.phone });
      staleAddedMerged++;
    }

    if (others.length === 0) {
      return { access: { status: 'unauthorized' as const }, others, participantCount: 0, staleRemovedFiltered, staleAddedMerged };
    }
    return { access: evaluateGroupAccess(others, this.config.authorizers), others, participantCount: others.length, staleRemovedFiltered, staleAddedMerged };
  }

  includesBot(refs: readonly PersonRef[]): boolean {
    const botIds = this.wa.getBotIdentity().ids;
    return botIds.size > 0 && refs.some((ref) => this.identityKeys(ref, this.store.resolve(ref)).some((k) => botIds.has(k)));
  }

  private identityKeys(ref: PersonRef, resolved: ResolvedIdentity): string[] {
    const ids = refIds(ref);
    const out = [normalizeJid(resolved.jid), normalizeJid(resolved.personId)];
    if (ids.lid) out.push(ids.lid);
    if (resolved.phone) out.push(resolved.phone, phoneJid(resolved.phone));
    return out;
  }

  private applyTransientChange(chatId: string, action: 'add' | 'remove', refs: readonly PersonRef[], now: number): void {
    if (refs.length === 0) return;
    let state = this.transient.get(chatId);
    if (!state) {
      state = { removed: new Map(), added: new Map() };
      this.transient.set(chatId, state);
    }
    const expiresAt = now + TRANSIENT_OVERRIDE_TTL_MS;
    for (const ref of refs) {
      const resolved = this.store.resolve(ref);
      const keys = this.identityKeys(ref, resolved);
      if (action === 'remove') {
        for (const k of keys) state.removed.set(k, expiresAt);
        for (const [personId, entry] of state.added) {
          if (this.identityKeys(entry.ref, this.store.resolve(entry.ref)).some((k) => keys.includes(k))) {
            state.added.delete(personId);
          }
        }
      } else {
        for (const k of keys) state.removed.delete(k);
        state.added.set(resolved.personId, { ref, expiresAt });
      }
    }
  }

  private activeTransient(chatId: string, now: number): { removed: Set<string> | null; added: PersonRef[] } {
    const state = this.transient.get(chatId);
    if (!state) return { removed: null, added: [] };
    const removed = new Set<string>();
    for (const [k, exp] of state.removed) {
      if (exp > now) removed.add(k);
      else state.removed.delete(k);
    }
    const added: PersonRef[] = [];
    for (const [k, entry] of state.added) {
      if (entry.expiresAt > now) added.push(entry.ref);
      else state.added.delete(k);
    }
    if (state.removed.size === 0 && state.added.size === 0) this.transient.delete(chatId);
    return { removed: removed.size > 0 ? removed : null, added };
  }
}
