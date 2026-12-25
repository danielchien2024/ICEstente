import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { DisconnectReason, type BaileysEventMap, type GroupMetadata, type WAMessage } from 'baileys';
import { ICEstenteEngine } from '../src/app/engine.ts';
import { initialMediaMeta } from '../src/app/media-extractor.ts';
import { LlmError } from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { MAX_DOCUMENT_BYTES, MAX_IMAGE_BYTES } from '../src/domain/media.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { createSqliteAuthState } from '../src/whatsapp/auth-store.ts';
import { BaileysAdapter, type BaileysSocketLike } from '../src/whatsapp/baileys-adapter.ts';
import {
  buildPersonRef,
  extractIdentityRefFromLidMapping,
  extractIdentityRefsFromContacts,
  extractIdentityRefsFromKey,
  normalizeCall,
  normalizeGroupParticipants,
  normalizeMessage,
  normalizeReaction,
} from '../src/whatsapp/normalize.ts';
import { AUTH_JID, BOT_LID, FakeClock, FakeLlm, FakeLogSink, FRIEND_JID, makeTestConfig } from './fakes.ts';

class FakeBaileysSocket implements BaileysSocketLike {
  user = { id: '5511900000000:1@s.whatsapp.net', lid: '999000111:1@lid', name: 'ICEstente' };
  readonly lidPnMap = new Map<string, string>();
  signalRepository = {
    lidMapping: {
      getPNsForLIDs: async (lids: string[]) => {
        const out: Array<{ lid: string; pn: string }> = [];
        for (const lid of lids) {
          const pn = this.lidPnMap.get(lid);
          if (pn) out.push({ lid, pn });
        }
        return out.length > 0 ? out : null;
      },
    },
  };
  private readonly listeners = new Map<string, Array<(arg: never) => void>>();
  readonly sent: Array<{ jid: string; text: string; quoted?: WAMessage }> = [];
  readonly sentDocuments: Array<{ jid: string; document: Buffer; mimetype: string; fileName: string; caption?: string; quoted?: WAMessage }> = [];
  readonly left: string[] = [];
  readonly rejectedCalls: Array<{ callId: string; callFrom: string }> = [];
  readonly groups = new Map<string, GroupMetadata>();
  ended = false;
  pairingRequestedFor: string | null = null;

  ev = {
    on: <K extends keyof BaileysEventMap>(event: K, listener: (arg: BaileysEventMap[K]) => void): void => {
      const list = this.listeners.get(event) ?? [];
      list.push(listener as (arg: never) => void);
      this.listeners.set(event, list);
    },
    removeAllListeners: (): void => {
      this.listeners.clear();
    },
  };

  emit<K extends keyof BaileysEventMap>(event: K, payload: BaileysEventMap[K]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(payload as never);
  }

  end(): void {
    this.ended = true;
  }

  async sendMessage(
    jid: string,
    content: { text: string } | { document: Buffer; mimetype: string; fileName: string; caption?: string },
    options?: { quoted?: WAMessage },
  ): Promise<WAMessage | undefined> {
    if ('text' in content) {
      this.sent.push({ jid, text: content.text, quoted: options?.quoted });
      return { key: { remoteJid: jid, id: `wa_out_${this.sent.length}`, fromMe: true } } as WAMessage;
    }
    this.sentDocuments.push({ jid, ...content, quoted: options?.quoted });
    return { key: { remoteJid: jid, id: `wa_doc_${this.sentDocuments.length}`, fromMe: true } } as WAMessage;
  }

  async groupMetadata(jid: string): Promise<GroupMetadata> {
    const meta = this.groups.get(jid);
    if (!meta) throw new Error(`Group not found: ${jid}`);
    return meta;
  }

  async groupLeave(jid: string): Promise<void> {
    this.left.push(jid);
  }

  async rejectCall(callId: string, callFrom: string): Promise<void> {
    this.rejectedCalls.push({ callId, callFrom });
  }

  async requestPairingCode(phoneNumber: string): Promise<string> {
    this.pairingRequestedFor = phoneNumber;
    return '12345678';
  }

  async updateMediaMessage(msg: WAMessage): Promise<WAMessage> {
    return msg;
  }
}

function waMeta(id: string, subject: string, participants: Array<{ id: string; phoneNumber?: string }>): GroupMetadata {
  return { id, subject, owner: undefined, participants } as unknown as GroupMetadata;
}

function waMention(
  remoteJid: string,
  id: string,
  participant: string,
  text: string,
  messageTimestamp: number,
  extraContext: Record<string, unknown> = {},
): WAMessage {
  return {
    key: { remoteJid, id, fromMe: false, participant },
    pushName: participant === FRIEND_JID ? 'Wei' : 'Daniel',
    messageTimestamp,
    message: { extendedTextMessage: { text, contextInfo: { mentionedJid: [BOT_LID], ...extraContext } } },
  } as unknown as WAMessage;
}

function waAudio(
  remoteJid: string,
  id: string,
  participant: string,
  messageTimestamp: number,
  extra: Record<string, unknown> = {},
): WAMessage {
  return {
    key: { remoteJid, id, fromMe: false, participant },
    pushName: 'Wei',
    messageTimestamp,
    message: { audioMessage: { seconds: 10, mimetype: 'audio/ogg; codecs=opus', ptt: true, ...extra } },
  } as unknown as WAMessage;
}

async function createWaHarness(opts: {
  clock?: FakeClock;
  db?: ReturnType<typeof openDatabase>;
  authHandle?: ReturnType<typeof createSqliteAuthState>;
  budget?: BudgetLedger;
  llm?: FakeLlm;
  env?: Record<string, string | undefined>;
  setupSocket?: (sock: FakeBaileysSocket) => void;
  mediaDownloader?: NonNullable<ConstructorParameters<typeof BaileysAdapter>[0]['mediaDownloader']>;
  onQr?: (qr: string) => void;
  open?: boolean;
} = {}) {
  const clock = opts.clock ?? new FakeClock('2026-12-09T15:00:00Z');
  const ownsDb = !opts.db;
  const db = opts.db ?? openDatabase(':memory:');
  const store = new Store(db);
  const config = makeTestConfig(opts.env);
  const sink = new FakeLogSink({ clock });
  const ownsBudget = !opts.budget;
  const budget = opts.budget ?? new BudgetLedger(':memory:');
  const llm = opts.llm ?? new FakeLlm();
  const ownsAuth = !opts.authHandle;
  const authHandle = opts.authHandle ?? createSqliteAuthState(':memory:');
  const sockets: FakeBaileysSocket[] = [];

  const wa = new BaileysAdapter({
    config,
    store,
    log: sink.logger,
    clock,
    authHandle,
    fetchVersion: async () => [2, 3000, 1],
    socketFactory: (cfg) => {
      assert.equal(cfg.logger?.level, 'silent');
      assert.equal(cfg.logger?.child({ class: 'test' }).level, 'silent');
      const s = new FakeBaileysSocket();
      opts.setupSocket?.(s);
      sockets.push(s);
      return s;
    },
    ...(opts.mediaDownloader ? { mediaDownloader: opts.mediaDownloader } : {}),
    ...(opts.onQr ? { onQr: opts.onQr } : {}),
  });

  const engine = new ICEstenteEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
  wa.bindHooks({
    onMessage: (m) => engine.onMessage(m),
    onReaction: (r) => engine.onReaction(r),
    onCall: (c) => engine.onCall(c),
    onParticipantsChanged: (id, change) => engine.onParticipantsChanged(id, change),
    onDisconnect: () => engine.onDisconnect(),
    onReconnect: () => engine.onReconnect(),
    registerIdentities: (refs) => engine.auth.registerIdentities(refs),
    runMaintenance: () => engine.runMaintenance(),
    drainTranscriptions: () => engine.drainTranscriptions(),
  });

  const settle = async () => {
    await wa.waitForInFlight();
    await engine.flushBatches();
    await wa.waitForInFlight();
  };

  await wa.start();
  const sock = sockets[0]!;
  if (opts.open) {
    sock.emit('connection.update', { connection: 'open' });
    await settle();
  }

  const close = async () => {
    await wa.stop();
    if (ownsBudget) budget.close();
    if (ownsAuth) authHandle.close();
    if (ownsDb) db.close();
  };

  return { clock, db, store, config, sink, budget, llm, authHandle, sockets, sock, wa, engine, settle, close };
}

describe('WhatsApp adapter (Baileys v7 offline)', () => {
  it('persists Baileys v7 creds and signal keys (Buffer/Uint8Array, lid-mapping, message-secret) in node:sqlite across reopens', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icestente-wa-auth-'));
    const dbFile = path.join(tmpDir, 'wa-session.db');
    try {
      const h1 = createSqliteAuthState(dbFile);
      h1.state.creds.registered = true;
      h1.state.creds.me = { id: '5511900000000@s.whatsapp.net', lid: BOT_LID, name: 'ICEstente' };
      await h1.saveCreds();

      await h1.state.keys.set({
        'lid-mapping': { '5511999991111': '123456789' },
        'device-list': { '5511999991111': ['0', '1'] },
        session: { '123456789.0': new Uint8Array([10, 20, 30, 40]) },
        'message-secret': { 'chat:m1': { secret: new Uint8Array([1, 2, 3, 4]), timestampS: 1700000000 } },
        tctoken: { [AUTH_JID]: { token: Buffer.from([7, 8, 9]), timestamp: '1700000000' } },
      });
      h1.close();

      const h2 = createSqliteAuthState(dbFile);
      assert.equal(h2.state.creds.registered, true);
      assert.equal(h2.state.creds.me?.lid, BOT_LID);
      assert.ok(h2.state.creds.noiseKey.public instanceof Uint8Array);

      const lidMap = await h2.state.keys.get('lid-mapping', ['5511999991111', 'missing']);
      assert.equal(lidMap['5511999991111'], '123456789');
      assert.equal(lidMap['missing'], undefined);

      const sess = await h2.state.keys.get('session', ['123456789.0']);
      assert.deepEqual(Array.from(sess['123456789.0']!), [10, 20, 30, 40]);

      const sec = await h2.state.keys.get('message-secret', ['chat:m1']);
      assert.deepEqual(Array.from(sec['chat:m1']!.secret), [1, 2, 3, 4]);

      const ids: string[] = [];
      for await (const id of h2.state.keys.listIds!('device-list')) ids.push(id);
      assert.deepEqual(ids, ['5511999991111']);

      await h2.state.keys.set({ 'lid-mapping': { '5511999991111': null } });
      assert.deepEqual(await h2.state.keys.get('lid-mapping', ['5511999991111']), {});

      await h2.resetSession();
      assert.deepEqual(await h2.state.keys.get('session', ['123456789.0']), {});
      h2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes Baileys v7 messages, ephemeral wrappers, audio, media caps, quotes, forwards, LIDs, participants and calls', () => {
    const rawAudio = {
      key: { remoteJid: '1203630100@g.us', id: 'wa_a1', fromMe: false, participant: '111222333@lid', participantAlt: FRIEND_JID },
      pushName: 'Wei',
      messageTimestamp: 1765280000,
      message: {
        ephemeralMessage: {
          message: {
            audioMessage: { seconds: 24, mimetype: 'audio/ogg; codecs=opus', ptt: true, contextInfo: { isForwarded: true, forwardingScore: 2 } },
          },
        },
      },
    } as unknown as WAMessage;

    const audioMsg = normalizeMessage(rawAudio, { chatName: 'Importação', mediaRef: '1203630100@g.us:wa_a1' });
    assert.ok(audioMsg);
    assert.equal(audioMsg.kind, 'audio');
    assert.equal(audioMsg.chatType, 'group');
    assert.equal(audioMsg.sender.lid, '111222333@lid');
    assert.equal(audioMsg.sender.phone, '8613800138000');
    assert.equal(audioMsg.audio?.seconds, 24);
    assert.equal(audioMsg.isForwarded, true);
    assert.equal(audioMsg.timestamp, 1765280000 * 1000);

    const replyMsg = normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'wa_t2', fromMe: false, participant: AUTH_JID },
      pushName: 'Daniel',
      messageTimestamp: 1765280010,
      message: {
        extendedTextMessage: {
          text: '@ICEstente',
          contextInfo: { mentionedJid: ['999000111:1@lid'], stanzaId: 'wa_a1', participant: '111222333@lid', quotedMessage: { conversation: '合同明天签' } },
        },
      },
    } as unknown as WAMessage);
    assert.ok(replyMsg);
    assert.equal(replyMsg.kind, 'text');
    assert.deepEqual(replyMsg.mentions, [BOT_LID]);
    assert.equal(replyMsg.quoted?.messageId, 'wa_a1');
    assert.equal(replyMsg.quoted?.text, '合同明天签');

    assert.equal(normalizeMessage({ key: { remoteJid: 'status@broadcast', id: 's1' }, message: { conversation: 'hi' } } as WAMessage), null);
    assert.equal(normalizeMessage({ key: { remoteJid: '123@newsletter', id: 'n1' }, message: { conversation: 'hi' } } as WAMessage), null);
    assert.equal(normalizeMessage({ key: { remoteJid: '1203630100@g.us', id: 'p1' }, message: { reactionMessage: { text: '👍' } } } as WAMessage), null);
    assert.equal(normalizeMessage({ key: { remoteJid: '1203630100@g.us', id: 'stk1' }, message: { stickerMessage: { mimetype: 'image/webp' } } } as WAMessage), null);

    const okImg = normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'img_ok', participant: FRIEND_JID },
      messageTimestamp: 1765280020,
      message: {
        imageMessage: {
          mimetype: 'image/jpeg', fileLength: 500_000, directPath: '/v/img',
          mediaKey: new Uint8Array([1, 2, 3]), jpegThumbnail: new Uint8Array([9, 9, 9, 9]), caption: 'Comprovante',
        },
      },
    } as unknown as WAMessage);
    assert.ok(okImg?.media?.mediaRef);
    assert.equal(okImg.media.mimeType, 'image/jpeg');
    assert.equal(okImg.media.mediaRef.includes('jpegThumbnail'), false);
    assert.equal(okImg.text, 'Comprovante');

    const bigImgMeta = initialMediaMeta(normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'img_big', participant: FRIEND_JID },
      messageTimestamp: 1765280021,
      message: { imageMessage: { mimetype: 'image/png', fileLength: 7 * 1024 * 1024, directPath: '/v/big' } },
    } as unknown as WAMessage)!, 'none');
    assert.equal(bigImgMeta.mediaStatus, 'skipped');
    assert.equal(bigImgMeta.mediaRef, null);

    const xlsxMeta = initialMediaMeta(normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'doc_xlsx', participant: FRIEND_JID },
      messageTimestamp: 1765280022,
      message: {
        documentMessage: { mimetype: 'application/octet-stream', fileName: 'Custos_Dezembro.xlsx', fileLength: 2_000_000, directPath: '/v/xlsx', mediaKey: new Uint8Array([4, 5]) },
      },
    } as unknown as WAMessage)!, 'none');
    assert.equal(xlsxMeta.mediaMime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(xlsxMeta.mediaName, 'Custos_Dezembro.xlsx');
    assert.equal(xlsxMeta.mediaStatus, 'none');
    assert.ok(xlsxMeta.mediaRef);

    const zipMeta = initialMediaMeta(normalizeMessage({
      key: { remoteJid: '1203630100@g.us', id: 'doc_zip', participant: FRIEND_JID },
      messageTimestamp: 1765280023,
      message: { documentMessage: { mimetype: 'application/zip', fileName: 'backup.zip', fileLength: 1000 } },
    } as unknown as WAMessage)!, 'none');
    assert.equal(zipMeta.mediaStatus, 'skipped');
    assert.equal(zipMeta.mediaRef, null);

    assert.equal(buildPersonRef('111@lid', AUTH_JID).phone, '5511999991111');
    assert.equal(extractIdentityRefFromLidMapping({ lid: '111@lid', pn: AUTH_JID })?.phone, '5511999991111');
    assert.equal(extractIdentityRefsFromContacts([{ id: '111@lid', phoneNumber: AUTH_JID }]).length, 1);
    assert.equal(extractIdentityRefsFromKey(rawAudio.key).length, 1);
    const parts = normalizeGroupParticipants([{ id: '111@lid', phoneNumber: AUTH_JID }]);
    assert.deepEqual(parts[0], { jid: '111@lid', lid: '111@lid', phone: '5511999991111' });

    const offer = normalizeCall({ id: 'call_1', chatId: '1203630100@g.us', from: '5511888880000@s.whatsapp.net', isGroup: true, isVideo: true, status: 'offer', offline: false, date: new Date() });
    assert.ok(offer?.isGroup && offer.isVideo);
    assert.equal(normalizeCall({ id: 'call_2', chatId: 'x@s.whatsapp.net', from: 'x@s.whatsapp.net', status: 'terminate', offline: false, date: new Date() }), null);
  });

  it('resumes a paired session without requesting a code from a transferred pairing number', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const db = openDatabase(':memory:');
    const authHandle = createSqliteAuthState(':memory:');
    const socket = new FakeBaileysSocket();
    authHandle.state.creds.me = socket.user;
    const wa = new BaileysAdapter({
      config: makeTestConfig({ WA_PAIRING_NUMBER: '5511900000000' }),
      store: new Store(db), log: new FakeLogSink().logger, authHandle,
      fetchVersion: async () => [2, 3000, 1], socketFactory: () => socket,
      onPairingCode: () => assert.fail('unexpected pairing'),
    });
    try {
      await wa.start();
      t.mock.timers.tick(3000);
      assert.equal(wa.getPhase(), 'connecting');
      assert.equal(socket.pairingRequestedFor, null);
    } finally {
      await wa.stop();
      authHandle.close();
      db.close();
    }
  });

  it('rejects pre-cutover notifications and sync replays but keeps later offline traffic', async () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const start = Date.now();
    store.setKv('history_start_ms', String(start), start);
    const authHandle = createSqliteAuthState(':memory:');
    const socket = new FakeBaileysSocket();
    const received: string[] = [];
    const wa = new BaileysAdapter({
      config: makeTestConfig(), store, log: new FakeLogSink().logger, authHandle,
      fetchVersion: async () => [2, 3000, 1], socketFactory: () => socket,
    });
    const noop = async () => {};
    wa.bindHooks({
      onMessage: async (m) => { received.push(m.messageId + (m.quoted?.text ?? '')); },
      onCall: noop, onParticipantsChanged: noop, onReconnect: noop, registerIdentities: () => {},
      runMaintenance: noop, drainTranscriptions: noop,
    });
    try {
      await wa.start();
      const message = (id: string, messageTimestamp?: number): WAMessage => ({
        key: { remoteJid: AUTH_JID, id }, messageTimestamp,
        message: { extendedTextMessage: { text: 'new', contextInfo: { stanzaId: 'previous', quotedMessage: { conversation: 'purged' } } } },
      });
      socket.emit('messages.upsert', { type: 'notify', messages: [message('old', start - 1)] });
      socket.emit('messages.upsert', { type: 'append', messages: [message('old-sync', start - 2000), message('undated'), message('later', start + 1000)] });
      await wa.waitForInFlight();
      assert.deepEqual(received, ['later']);
    } finally {
      await wa.stop();
      authHandle.close();
      db.close();
    }
  });

  it('runs shadow mode end-to-end: 0 outgoing sends, LID auth, passive audio, call rejection, offline catch-up & loggedOut halt', async () => {
    const groupId = '1203630555@g.us';
    const qrs: string[] = [];
    const h = await createWaHarness({
      env: { WA_SHADOW_MODE: 'true', AUDIO_TRANSCRIPTION: 'eager' },
      mediaDownloader: async () => Buffer.from([1, 2, 3, 4]),
      onQr: (qr) => qrs.push(qr),
      setupSocket: (s) => {
        s.groups.set(groupId, waMeta(groupId, 'Despacho Santos', [{ id: BOT_LID }, { id: 'auth_lid_1@lid' }, { id: FRIEND_JID }]));
      },
    });
    h.llm.onTranscribe = async () => ({ text: 'Amostra pronta para embarque', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 } });

    try {
      h.sock.emit('connection.update', { qr: 'fake-qr-payload' });
      assert.deepEqual(qrs, ['fake-qr-payload']);
      assert.equal(h.wa.getPhase(), 'qr');

      h.sock.emit('connection.update', { connection: 'open' });
      await h.settle();
      assert.equal(h.wa.getPhase(), 'open');
      h.sock.emit('lid-mapping.update', { lid: 'auth_lid_1@lid', pn: AUTH_JID });

      const tsSec = Math.floor(h.clock.now() / 1000) + 1;
      h.sock.emit('messages.upsert', {
        type: 'notify',
        messages: [
          waAudio(groupId, 'm_aud_1', FRIEND_JID, tsSec),
          waMention(groupId, 'm_ask_1', 'auth_lid_1@lid', '@ICEstente', tsSec + 1),
        ],
      });
      await h.settle();

      assert.equal(h.store.getChat(groupId)?.name, 'Despacho Santos');
      assert.equal(h.llm.respondCalls[0]?.chatName, 'Despacho Santos');
      assert.equal(h.store.getMessageByWaId(groupId, 'm_aud_1')?.transcript, 'Amostra pronta para embarque');
      assert.equal(h.store.getMessageByWaId(groupId, 'm_aud_1')?.mediaRef, null);
      assert.equal(h.sock.sent.length, 0);

      const respondCountBeforeOffline = h.llm.respondCalls.length;
      h.sock.emit('messages.upsert', {
        type: 'append',
        messages: [waMention(groupId, 'm_off_1', 'auth_lid_1@lid', '@ICEstente mensagem antiga', tsSec - 30)],
      });
      await h.settle();
      assert.ok(h.store.getMessageByWaId(groupId, 'm_off_1'));
      assert.equal(h.llm.respondCalls.length, respondCountBeforeOffline);

      h.sock.emit('call', [{ id: 'c_99', chatId: groupId, from: FRIEND_JID, isGroup: true, isVideo: true, status: 'offer', offline: false, date: new Date() }]);
      await h.settle();
      assert.deepEqual(h.sock.rejectedCalls, [{ callId: 'c_99', callFrom: FRIEND_JID }]);

      h.sock.groups.set(groupId, waMeta(groupId, 'Despacho Santos', [{ id: BOT_LID }, { id: FRIEND_JID }]));
      h.sock.emit('group-participants.update', { id: groupId, author: 'auth_lid_1@lid', participants: [{ id: 'auth_lid_1@lid' }], action: 'remove' });
      await h.settle();
      assert.equal(h.store.getChat(groupId)?.status, 'pending_leave');

      h.sock.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } as never, date: new Date() },
      });
      await h.settle();
      assert.equal(h.wa.getPhase(), 'logged_out');
      assert.equal(h.sockets.length, 1);
    } finally {
      await h.close();
    }
  });

  it('recovers pending audio across restarts via persisted metadata, isolates shadow replies, enriches LID/PN on metadata & add, and ignores promote', async () => {
    const clock = new FakeClock('2026-12-09T16:00:00Z');
    const db = openDatabase(':memory:');
    const authHandle = createSqliteAuthState(':memory:');
    const budget = new BudgetLedger(':memory:');
    const llm = new FakeLlm();
    const groupId = '1203630777@g.us';

    let downloadCount = 0;
    let fail503 = true;
    llm.onTranscribe = async () => {
      if (fail503) throw new LlmError('Gemini server error (503)', { retryable: true, possiblyBilled: true });
      return { text: 'Áudio recuperado após reinício', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 20 } };
    };

    const bootInstance = () =>
      createWaHarness({
        clock, db, authHandle, budget, llm,
        env: { AUTHORIZED_NUMBERS: '554188881111', WA_SHADOW_MODE: 'true', AUDIO_TRANSCRIPTION: 'eager' },
        open: true,
        setupSocket: (s) => {
          s.lidPnMap.set('owner_lid@lid', '554188881111:0@s.whatsapp.net');
          s.groups.set(groupId, waMeta(groupId, 'Comex Paraná', [{ id: BOT_LID }, { id: 'owner_lid@lid' }, { id: FRIEND_JID }]));
        },
        mediaDownloader: async (raw) => {
          downloadCount++;
          assert.ok(raw.message?.audioMessage?.directPath);
          return Buffer.from([5, 6, 7, 8]);
        },
      });

    try {
      const s1 = await bootInstance();
      const tsSec = Math.floor(clock.now() / 1000) + 1;
      s1.sock.emit('messages.upsert', {
        type: 'notify',
        messages: [
          waAudio(groupId, 'aud_503', FRIEND_JID, tsSec, { directPath: '/v/t62.7117-24/sample', mediaKey: new Uint8Array([1, 2, 3, 4]) }),
          waMention(groupId, 'ask_shadow_1', 'owner_lid@lid', '@ICEstente explica o contexto', tsSec + 1),
        ],
      });
      await s1.settle();

      assert.equal(s1.store.getChat(groupId)?.status, 'active');
      assert.equal(downloadCount, 1);
      const pendingAudio = s1.store.getMessageByWaId(groupId, 'aud_503');
      assert.equal(pendingAudio?.transcriptStatus, 'pending');
      assert.ok(pendingAudio?.mediaRef?.startsWith('{'));
      const botRows = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE is_bot = 1').get() as { c: number };
      assert.equal(botRows.c, 0);
      await s1.close();

      clock.advance(35_000);
      fail503 = false;
      const s2 = await bootInstance();
      try {
        assert.equal(downloadCount, 2);
        const recovered = s2.store.getMessageByWaId(groupId, 'aud_503');
        assert.equal(recovered?.transcriptStatus, 'done');
        assert.equal(recovered?.transcript, 'Áudio recuperado após reinício');
        assert.equal(recovered?.mediaRef, null);

        s2.sock.emit('group-participants.update', { id: groupId, author: 'owner_lid@lid', participants: [{ id: 'owner_lid@lid' }], action: 'remove' });
        s2.sock.emit('group-participants.update', { id: groupId, author: 'owner_lid@lid', participants: [{ id: FRIEND_JID }], action: 'promote' });
        await s2.settle();
        assert.equal(s2.store.getChat(groupId)?.status, 'pending_leave');

        s2.sock.groups.set(groupId, waMeta(groupId, 'Comex Paraná', [{ id: BOT_LID }, { id: FRIEND_JID }]));
        s2.sock.emit('group-participants.update', { id: groupId, author: FRIEND_JID, participants: [{ id: 'owner_lid@lid' }], action: 'add' });
        await s2.settle();
        assert.equal(s2.store.getChat(groupId)?.status, 'active');
      } finally {
        await s2.close();
      }
    } finally {
      budget.close();
      authHandle.close();
      db.close();
    }
  });

  it('invalidates authorization on disconnect and stops new inbound traffic during graceful shutdown while letting in-flight replies send', async () => {
    const groupId = '1203630888@g.us';
    const h = await createWaHarness({
      clock: new FakeClock('2026-12-09T17:00:00Z'),
      env: { WA_SHADOW_MODE: 'false', AUDIO_TRANSCRIPTION: 'eager' },
      open: true,
      setupSocket: (s) => {
        s.groups.set(groupId, waMeta(groupId, 'Grupo Shutdown', [{ id: BOT_LID }, { id: AUTH_JID }, { id: FRIEND_JID }]));
      },
    });

    try {
      let releaseLlm!: () => void;
      const gateLlm = (text: string) =>
        new Promise<void>((res) => {
          h.llm.onRespond = async () => {
            res();
            await new Promise<void>((r) => { releaseLlm = r; });
            return { text, usage: { inputTokens: 100, outputTokens: 20 } };
          };
        });

      const tsSec = Math.floor(h.clock.now() / 1000) + 1;
      let started = gateLlm('Não enviar após desconexão');
      h.sock.emit('messages.upsert', { type: 'notify', messages: [waMention(groupId, 'disc_1', FRIEND_JID, '@ICEstente oi', tsSec)] });
      await started;

      h.sock.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionLost } } as never, date: new Date() },
      });
      assert.equal(h.wa.isConnected(), false);
      assert.equal(h.store.getChat(groupId)?.evaluatedAt, null);
      releaseLlm();
      await h.settle();
      assert.equal(h.sock.sent.length, 0);

      h.sock.emit('connection.update', { connection: 'open' });
      await h.settle();
      assert.equal(h.wa.isConnected(), true);
      assert.notEqual(h.store.getChat(groupId)?.evaluatedAt, null);

      started = gateLlm('Resposta concluída no dreno');
      h.sock.emit('messages.upsert', { type: 'notify', messages: [waMention(groupId, 'shut_ok_1', FRIEND_JID, '@ICEstente antes do shutdown', tsSec + 5)] });
      await started;

      h.wa.stopReceiving();
      h.engine.beginShutdown();
      h.sock.emit('messages.upsert', { type: 'notify', messages: [waMention(groupId, 'shut_ignored_2', FRIEND_JID, '@ICEstente durante shutdown', tsSec + 6)] });
      h.sock.emit('call', [{ id: 'c_shut', chatId: groupId, from: FRIEND_JID, isGroup: true, isVideo: false, status: 'offer', offline: false, date: new Date() }]);

      releaseLlm();
      await h.settle();
      await h.wa.stop();

      assert.equal(h.sock.sent.length, 1);
      assert.equal(h.sock.sent[0]?.text, 'Resposta concluída no dreno');
      assert.equal(h.store.getMessageByWaId(groupId, 'shut_ignored_2'), null);
      assert.equal(h.sock.rejectedCalls.length, 0);
      assert.equal(h.wa.getPhase(), 'stopped');
    } finally {
      await h.close();
    }
  });

  it('sends automatic pt-BR group intro on bot add over socket and respects shadow mode', async () => {
    const groupId = '1203630123@g.us';
    for (const shadow of [true, false]) {
      const h = await createWaHarness({
        clock: new FakeClock('2026-12-09T19:00:00Z'),
        env: { BOT_NAME: 'ICEstente', WA_SHADOW_MODE: String(shadow) },
        open: true,
        setupSocket: (s) => { s.groups.set(groupId, waMeta(groupId, 'Grupo Intro', [{ id: BOT_LID }, { id: AUTH_JID }])); },
      });
      try {
        h.sock.emit('group-participants.update', { id: groupId, author: AUTH_JID, participants: [{ id: BOT_LID }], action: 'add' });
        await h.settle();
        assert.equal(h.store.getChat(groupId)?.status, 'active');
        if (shadow) {
          assert.equal(h.sock.sent.length, 0);
          assert.ok(h.sink.entries().some((e) => e.event === 'wa.shadow_suppressed_send'));
        } else {
          assert.equal(h.sock.sent.length, 1);
          assert.match(h.sock.sent[0]!.text, /@ICEstente help/);
        }
      } finally {
        await h.close();
      }
    }
  });

  it('aborts streamed Baileys media downloads immediately on exceeding 6 MB / 12 MB caps without reliable metadata size', async () => {
    const groupId = '1203630444@g.us';
    const chunkSize = 1024 * 1024;
    const stats = new Map<string, { yielded: number; totalChunks: number; aborted: boolean; destroyed: boolean }>();

    const h = await createWaHarness({
      clock: new FakeClock('2026-12-18T15:00:00Z'),
      env: { BOT_NAME: 'ICEstente', WA_SHADOW_MODE: 'false' },
      open: true,
      setupSocket: (s) => { s.groups.set(groupId, waMeta(groupId, 'Grupo Mídia', [{ id: BOT_LID }, { id: AUTH_JID }, { id: FRIEND_JID }])); },
      mediaDownloader: async (raw, _sock, opts) => {
        const id = raw.key.id ?? 'unknown';
        const totalChunks = raw.message?.imageMessage ? 10 : 16;
        const entry = { yielded: 0, totalChunks, aborted: false, destroyed: false };
        stats.set(id, entry);
        opts?.signal?.addEventListener('abort', () => { entry.aborted = true; });
        let sent = 0;
        return new Readable({
          read() {
            if (sent >= totalChunks) { this.push(null); return; }
            sent++;
            entry.yielded = sent;
            this.push(Buffer.alloc(chunkSize, sent));
          },
          destroy(err, cb) { entry.destroyed = true; cb(err); },
        });
      },
    });

    try {
      const tsSec = Math.floor(h.clock.now() / 1000) + 1;
      h.sock.emit('messages.upsert', {
        type: 'notify',
        messages: [
          {
            key: { remoteJid: groupId, id: 'stream_big_img', fromMe: false, participant: FRIEND_JID },
            pushName: 'Wei', messageTimestamp: tsSec,
            message: { imageMessage: { mimetype: 'image/jpeg', directPath: '/v/stream_img', mediaKey: new Uint8Array([1, 2, 3]) } },
          } as unknown as WAMessage,
          waMention(groupId, 'ask_stream_img', AUTH_JID, '@ICEstente', tsSec + 1, { stanzaId: 'stream_big_img', quotedMessage: { imageMessage: {} } }),
          {
            key: { remoteJid: groupId, id: 'stream_big_pdf', fromMe: false, participant: FRIEND_JID },
            pushName: 'Wei', messageTimestamp: tsSec + 2,
            message: { documentMessage: { mimetype: 'application/pdf', fileName: 'Grande.pdf', fileLength: 2048, directPath: '/v/stream_pdf', mediaKey: new Uint8Array([4, 5, 6]) } },
          } as unknown as WAMessage,
          waMention(groupId, 'ask_stream_pdf', AUTH_JID, '@ICEstente', tsSec + 3, { stanzaId: 'stream_big_pdf', quotedMessage: { documentMessage: {} } }),
        ],
      });
      await h.settle();

      for (const [id, cap] of [['stream_big_img', MAX_IMAGE_BYTES], ['stream_big_pdf', MAX_DOCUMENT_BYTES]] as const) {
        const st = stats.get(id)!;
        assert.equal(st.aborted, true);
        assert.equal(st.destroyed, true);
        assert.ok(st.yielded < st.totalChunks);
        const row = h.store.getMessageByWaId(groupId, id)!;
        assert.equal(row.mediaStatus, 'skipped');
        assert.equal(row.mediaRef, null);
        assert.ok((row.mediaBytes ?? 0) > cap);
      }
      assert.equal(h.llm.extractMediaCalls.length, 0);
      assert.equal(h.llm.respondCalls.length, 0);
      assert.match(h.sock.sent[0]!.text, /6 MB/);
      assert.match(h.sock.sent[1]!.text, /12 MB/);
    } finally {
      await h.close();
    }
  });

  it('sends generated documents zero-copy in live mode and suppresses upload/content logs in shadow mode', async () => {
    const groupId = '1203630445@g.us';
    const payload = new Uint8Array([80, 75, 3, 4, 10, 20]);
    const doc = {
      bytes: payload,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileName: 'Custos_Confidenciais.xlsx',
      caption: 'Planilha secreta do embarque',
    };

    for (const shadow of [true, false]) {
      const h = await createWaHarness({ clock: new FakeClock('2026-12-19T12:00:00Z'), env: { WA_SHADOW_MODE: String(shadow) }, open: true });
      try {
        const res = await h.wa.sendDocument(groupId, doc);
        if (shadow) {
          assert.equal(res.suppressed, true);
          assert.equal(h.sock.sentDocuments.length, 0);
          const logs = h.sink.lines.join('\n');
          assert.equal(logs.includes('Custos_Confidenciais.xlsx'), false);
          assert.equal(logs.includes('Planilha secreta'), false);
          assert.ok(h.sink.entries().some((e) => e.event === 'wa.shadow_suppressed_send' && e.kind === 'document' && e.bytes === 6));
        } else {
          assert.equal(res.suppressed, undefined);
          assert.equal(h.sock.sentDocuments.length, 1);
          assert.equal(h.sock.sentDocuments[0]?.fileName, 'Custos_Confidenciais.xlsx');
          assert.equal(h.sock.sentDocuments[0]?.document.buffer, payload.buffer);
        }
      } finally {
        await h.close();
      }
    }
  });

  it('captures messages.reaction passively on persisted bot messages with LID enrichment and ignores non-bot reactions', async () => {
    const groupId = '1203630499@g.us';
    const adminLid = '444555666@lid';
    const h = await createWaHarness({
      clock: new FakeClock('2026-12-20T12:00:00Z'),
      env: { WA_SHADOW_MODE: 'false', AUTHORIZED_NUMBERS: '5511999991111,5511999992222', ICE_ID: '5511999992222', ADMIN_NUMBERS: '5511999991111' },
      setupSocket: (s) => {
        s.lidPnMap.set(adminLid, AUTH_JID);
        s.groups.set(groupId, waMeta(groupId, 'Operação', [{ id: BOT_LID }, { id: adminLid, phoneNumber: AUTH_JID }, { id: '5511999992222@s.whatsapp.net' }]));
      },
      open: true,
    });
    try {
      const tsSec = Math.floor(h.clock.now() / 1000);
      h.sock.emit('messages.upsert', { type: 'notify', messages: [waMention(groupId, 'm_ask', AUTH_JID, '@ICEstente tudo bem?', tsSec)] });
      await h.settle();
      const botMsg = h.store.getMessageByWaId(groupId, 'wa_out_1')!;
      assert.ok(botMsg?.isBot);

      h.sock.emit('messages.reaction', [
        { key: { remoteJid: groupId, id: 'wa_out_1', fromMe: true }, reaction: { key: { remoteJid: groupId, id: 'r1', fromMe: false, participant: adminLid }, text: '👍🏾', senderTimestampMs: h.clock.now() + 2000 } },
        { key: { remoteJid: groupId, id: 'm_ask', fromMe: false }, reaction: { key: { remoteJid: groupId, id: 'r2', fromMe: false, participant: adminLid }, text: '👍', senderTimestampMs: h.clock.now() + 2500 } },
      ]);
      await h.settle();
      const recorded = h.store.listReactions(botMsg.id);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0]?.participantId, AUTH_JID);
      assert.equal(recorded[0]?.participantRole, 'admin');
      assert.equal(recorded[0]?.emoji, '👍');
      assert.ok(recorded[0]?.requestId !== null);

      h.sock.emit('messages.reaction', [{ key: { remoteJid: groupId, id: 'wa_out_1', fromMe: true }, reaction: { key: { remoteJid: groupId, id: 'r3', fromMe: false, participant: adminLid }, text: '👎', senderTimestampMs: h.clock.now() + 3000 } }]);
      await h.settle();
      assert.equal(h.store.listReactions(botMsg.id)[0]?.emoji, '👎');

      h.sock.emit('messages.reaction', [{ key: { remoteJid: groupId, id: 'wa_out_1', fromMe: true }, reaction: { key: { remoteJid: groupId, id: 'r4', fromMe: false, participant: adminLid }, text: '', senderTimestampMs: h.clock.now() + 4000 } }]);
      await h.settle();
      assert.equal(h.store.listReactions(botMsg.id).length, 0);
      assert.equal(h.sock.sent.length, 1);

      assert.equal(normalizeReaction({ key: { remoteJid: 'status@broadcast', id: 'x' }, reaction: { text: '👍' } }), null);
      assert.equal(normalizeReaction({ key: { remoteJid: groupId, id: 'wa_out_1' }, reaction: { key: { remoteJid: groupId, fromMe: false }, text: '👍' } }), null);
    } finally {
      await h.close();
    }
  });
});
