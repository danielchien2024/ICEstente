import type { Config } from '../config.ts';
import type { InboundMessage, Lang } from '../domain/types.ts';
import type { AuthService } from './auth-service.ts';
import type { Logger, WhatsAppPort } from './ports.ts';

const COMMAND_MAX_AGE_MS = 10 * 60_000;
const MAX_SEEN_WA_IDS = 200;

export type DirectCommandOutcome<S extends string> =
  | { status: S; responseWaId: string }
  | { status: 'ignored'; reason: string };

export interface DirectCommandDeps {
  auth: AuthService;
  wa: WhatsAppPort;
  config: Config;
  log: Logger;
  enqueueChatTask: <T>(chatId: string, fn: () => Promise<T>) => Promise<T>;
}

export interface DirectCommandContext<TCmd> {
  owner: string;
  chatId: string;
  senderId: string;
  cmd: TCmd;
  defaultLang: Lang;
}

/**
 * Shared 0-token direct DM command runner for Admin and ICE personal commands (`/t`, `/ok`, `/s`, `/sx`):
 * handles principal resolution, offline/stale discard, bounded dedup, default language, authorization, and direct sending.
 */
export class DirectCommandRunner {
  private readonly auth: AuthService;
  private readonly wa: WhatsAppPort;
  private readonly config: Config;
  private readonly log: Logger;
  private readonly enqueueChatTask: DirectCommandDeps['enqueueChatTask'];
  private readonly logPrefix: string;
  private readonly seenWaIds = new Set<string>();

  constructor(deps: DirectCommandDeps, logPrefix: string) {
    this.auth = deps.auth;
    this.wa = deps.wa;
    this.config = deps.config;
    this.log = deps.log;
    this.enqueueChatTask = deps.enqueueChatTask;
    this.logPrefix = logPrefix;
  }

  defaultLang(owner: string): Lang {
    return owner === this.auth.iceMemoryScope ? 'zh' : this.config.dmLang;
  }

  async sendDirect(
    chatId: string,
    text: string,
    replyToWaId?: string,
  ): Promise<{ status: 'sent'; waId: string } | { status: 'send_failed' }> {
    try {
      const sent = await this.wa.sendMessage(chatId, text, replyToWaId ? { replyToWaId } : undefined);
      return { status: 'sent', waId: sent.waId };
    } catch (err) {
      this.log.warn(`${this.logPrefix}.send_failed`, { chatId, error: err instanceof Error ? err.message : String(err) });
      return { status: 'send_failed' };
    }
  }

  async tryHandle<TCmd, S extends string>(input: {
    msg: InboundMessage;
    senderId: string;
    now: number;
    onMatch: () => void;
    parse: (text: string | undefined) => TCmd | null;
    offlineReason: string;
    replyStatus: S;
    execute: (ctx: DirectCommandContext<TCmd>) => string;
  }): Promise<DirectCommandOutcome<S> | null> {
    const { msg, senderId, now, onMatch, parse, offlineReason, replyStatus, execute } = input;
    if (msg.kind !== 'text' || msg.isForwarded) return null;
    const owner = this.auth.personalDirectScope(msg.chatId, senderId);
    if (!owner) return null;
    const cmd = parse(msg.text);
    if (!cmd) return null;
    if (msg.offline) return { status: 'ignored', reason: offlineReason };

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
      const replyText = execute({ owner, chatId: msg.chatId, senderId, cmd, defaultLang: this.defaultLang(owner) });
      const sent = await this.sendDirect(msg.chatId, replyText, msg.messageId);
      return sent.status === 'sent'
        ? { status: replyStatus, responseWaId: sent.waId }
        : { status: 'ignored', reason: 'send_failed' };
    });
  }
}
