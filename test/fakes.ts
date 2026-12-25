import { ICEstenteEngine } from '../src/app/engine.ts';
import {
  MediaTooLargeError,
  type Clock,
  type ConsolidateInput,
  type ExtractMediaInput,
  type ExtractMediaOutput,
  type GroupInfo,
  type LlmPort,
  type Logger,
  type MemoryNote,
  type OutboundDocument,
  type RespondInput,
  type RespondOutput,
  type SelectMediaInput,
  type SelectMediaOutput,
  type TranscribeInput,
  type TranscribeOutput,
  type WhatsAppPort,
} from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { loadConfig, type Config } from '../src/config.ts';
import type { BotIdentity } from '../src/domain/interaction.ts';
import type { InboundMessage, PersonRef } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { createLogger } from '../src/ops/logger.ts';

export const BOT_JID = '5511900000000@s.whatsapp.net';
export const BOT_LID = '999000111@lid';
export const AUTH_JID = '5511999991111@s.whatsapp.net';
export const ICE_JID = '5511999992222@s.whatsapp.net';
export const FRIEND_JID = '8613800138000@s.whatsapp.net';
export const DEFAULT_GROUP_ID = '1203630100@g.us';

export class FakeClock implements Clock {
  private current: number;
  constructor(initialIso = '2026-12-09T15:00:00Z') {
    this.current = Date.parse(initialIso);
  }
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
  set(isoOrMs: string | number): void {
    this.current = typeof isoOrMs === 'string' ? Date.parse(isoOrMs) : isoOrMs;
  }
}

export class FakeLogSink {
  readonly lines: string[] = [];
  readonly logger: Logger;
  constructor(opts: { logMessageContent?: boolean; clock?: Clock } = {}) {
    this.logger = createLogger({
      level: 'debug',
      logMessageContent: opts.logMessageContent ?? false,
      clock: opts.clock,
      write: (line) => this.lines.push(line),
    });
  }
  entries(): Array<Record<string, unknown>> {
    return this.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

export class FakeWhatsApp implements WhatsAppPort {
  bot: BotIdentity = {
    ids: new Set([BOT_JID, BOT_LID]),
    name: 'ICEstente',
  };
  readonly groups = new Map<string, PersonRef[] | null>();
  readonly groupNames = new Map<string, string>();
  readonly metadataErrorChats = new Set<string>();
  readonly audios = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  readonly downloadErrorRefs = new Set<string>();
  readonly mediaFiles = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  readonly mediaDownloadErrors = new Map<string, Error>();
  readonly leftGroups: string[] = [];
  readonly sent: Array<{ chatId: string; text: string; replyToWaId?: string; waId: string }> = [];
  readonly sentDocuments: Array<{ chatId: string; doc: OutboundDocument; replyToWaId?: string; waId: string }> = [];
  readonly rejectedCalls: Array<{ callId: string; fromJid: string }> = [];
  rejectCallResult: boolean | 'throw' = true;
  connected = true;
  sendError: Error | null = null;
  downloadCalls = 0;
  mediaDownloadCalls = 0;
  private seq = 1;

  getBotIdentity(): BotIdentity {
    return this.bot;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async getGroupMetadata(chatId: string): Promise<GroupInfo | null> {
    if (this.metadataErrorChats.has(chatId)) throw new Error('metadata_fetch_failed');
    const participants = this.groups.get(chatId);
    if (!participants) return null;
    const name = this.groupNames.get(chatId);
    return { ...(name ? { name } : {}), participants };
  }

  async leaveGroup(chatId: string): Promise<void> {
    this.leftGroups.push(chatId);
  }

  async downloadAudio(mediaRef: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    this.downloadCalls++;
    if (this.downloadErrorRefs.has(mediaRef)) throw new Error('download_network_error');
    return this.audios.get(mediaRef) ?? null;
  }

  async downloadMedia(mediaRef: string, opts?: { maxBytes?: number }): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    this.mediaDownloadCalls++;
    const err = this.mediaDownloadErrors.get(mediaRef);
    if (err) throw err;
    const file = this.mediaFiles.get(mediaRef);
    if (!file) return null;
    if (opts?.maxBytes !== undefined && file.bytes.byteLength > opts.maxBytes) {
      throw new MediaTooLargeError(opts.maxBytes, file.bytes.byteLength);
    }
    return file;
  }

  async sendMessage(chatId: string, text: string, opts?: { replyToWaId?: string }): Promise<{ waId: string }> {
    if (this.sendError) throw this.sendError;
    const waId = `bot_msg_${this.seq++}`;
    this.sent.push({ chatId, text, replyToWaId: opts?.replyToWaId, waId });
    return { waId };
  }

  async sendDocument(
    chatId: string,
    doc: OutboundDocument,
    opts?: { replyToWaId?: string },
  ): Promise<{ waId: string; suppressed?: boolean }> {
    if (this.sendError) throw this.sendError;
    const waId = `bot_doc_${this.seq++}`;
    this.sentDocuments.push({ chatId, doc, replyToWaId: opts?.replyToWaId, waId });
    return { waId };
  }

  async rejectCall(callId: string, fromJid: string): Promise<boolean> {
    if (this.rejectCallResult === 'throw') throw new Error('reject_unsupported');
    if (this.rejectCallResult) this.rejectedCalls.push({ callId, fromJid });
    return this.rejectCallResult;
  }
}

export class FakeLlm implements LlmPort {
  readonly transcribeCalls: TranscribeInput[] = [];
  readonly consolidateCalls: ConsolidateInput[] = [];
  readonly extractMediaCalls: ExtractMediaInput[] = [];
  readonly selectMediaCalls: SelectMediaInput[] = [];
  readonly respondCalls: RespondInput[] = [];

  onConsolidate: (input: ConsolidateInput) => Promise<{ notes: MemoryNote[] | null; usage: { inputTokens: number; outputTokens: number } }> =
    async () => ({ notes: null, usage: { inputTokens: 100, outputTokens: 20 } });

  onTranscribe: (input: TranscribeInput) => Promise<TranscribeOutput> = async () => ({
    text: 'Transcrição simulada',
    lang: 'pt',
    usage: { inputTokens: 400, audioInputTokens: 320, outputTokens: 40 },
  });

  onExtractMedia: (input: ExtractMediaInput) => Promise<ExtractMediaOutput> = async (input) => ({
    extract: `Tipo: ${input.kind}\nResumo: Extração simulada (${input.mimeType}).`,
    usage: { inputTokens: 800, outputTokens: 120 },
  });

  onSelectMedia: (input: SelectMediaInput) => Promise<SelectMediaOutput> = async () => ({
    selectedIds: [],
    usage: { inputTokens: 200, outputTokens: 20 },
  });

  onRespond: (input: RespondInput) => Promise<RespondOutput> = async (input) => ({
    text: input.responseLang === 'zh' ? `模拟回复(${input.intent})` : `Resposta simulada (${input.intent})`,
    usage: { inputTokens: 500, outputTokens: 80 },
    ...(input.checkMemory ? { shouldConsolidate: true } : {}),
  });

  consolidate(input: ConsolidateInput) {
    this.consolidateCalls.push(input);
    return this.onConsolidate(input);
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeOutput> {
    this.transcribeCalls.push(input);
    return this.onTranscribe(input);
  }

  async extractMedia(input: ExtractMediaInput): Promise<ExtractMediaOutput> {
    this.extractMediaCalls.push(input);
    return this.onExtractMedia(input);
  }

  async selectMedia(input: SelectMediaInput): Promise<SelectMediaOutput> {
    this.selectMediaCalls.push(input);
    return this.onSelectMedia(input);
  }

  async respond(input: RespondInput): Promise<RespondOutput> {
    this.respondCalls.push(input);
    return this.onRespond(input);
  }
}

export function makeTestConfig(envOverrides: Record<string, string | undefined> = {}): Config {
  return loadConfig(
    {
      NODE_ENV: 'test',
      BOT_NAME: 'ICEstente',
      AUTHORIZED_NUMBERS: '5511999991111,5511999992222',
      FORWARD_BATCH_WINDOW_MS: '0',
      ...envOverrides,
    },
    'linux',
    '/tmp',
  );
}

/** Shared offline engine harness reused across engine, media, file-gen, task, and schedule suites. */
export function createTestEngine(opts: {
  env?: Record<string, string | undefined>;
  budget?: BudgetLedger;
  initialIso?: string;
  dbPath?: string;
  logMessageContent?: boolean;
  groupId?: string;
  groupName?: string;
  members?: PersonRef[];
} = {}) {
  const db = openDatabase(opts.dbPath ?? ':memory:');
  const store = new Store(db);
  const clock = new FakeClock(opts.initialIso ?? '2026-12-09T15:00:00Z');
  const wa = new FakeWhatsApp();
  const llm = new FakeLlm();
  const config = makeTestConfig(opts.env);
  const budget = opts.budget ?? new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const sink = new FakeLogSink({ logMessageContent: opts.logMessageContent ?? config.logMessageContent, clock });
  const engine = new ICEstenteEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
  const groupId = opts.groupId ?? DEFAULT_GROUP_ID;
  wa.groups.set(
    groupId,
    opts.members ?? [
      { jid: BOT_JID, phone: '5511900000000' },
      { jid: AUTH_JID, phone: '5511999991111' },
      { jid: FRIEND_JID, phone: '8613800138000' },
    ],
  );
  if (opts.groupName) wa.groupNames.set(groupId, opts.groupName);
  return { db, store, clock, wa, llm, config, budget, sink, engine, groupId };
}

let testMsgSeq = 1;

export function makeGroupMsg(groupId: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    chatId: groupId,
    chatType: 'group',
    chatName: 'Amigos BR-CN',
    messageId: `gm_${testMsgSeq++}`,
    sender: { jid: FRIEND_JID, phone: '8613800138000' },
    senderName: 'Wei',
    timestamp: Date.parse('2026-12-09T15:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

export function makeDmMsg(chatId: string, overrides: Partial<InboundMessage> = {}): InboundMessage {
  const phone = chatId.endsWith('@s.whatsapp.net') ? chatId.split('@')[0] : undefined;
  return {
    chatId,
    chatType: 'direct',
    messageId: `dm_${testMsgSeq++}`,
    sender: { jid: chatId, ...(phone ? { phone } : {}) },
    senderName: chatId === ICE_JID ? 'ICE' : 'Daniel',
    timestamp: Date.parse('2026-12-09T15:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}
