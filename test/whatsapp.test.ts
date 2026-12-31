import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { DisconnectReason, type BaileysEventMap, type GroupMetadata, type WAMessage } from 'baileys';
import { ICEstenteEngine } from '../src/app/engine.ts';
import { BudgetLedger } from '../src/budget.ts';
import { MAX_IMAGE_BYTES } from '../src/domain/media.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { createSqliteAuthState } from '../src/whatsapp/auth-store.ts';
import { BaileysAdapter, type BaileysSocketLike } from '../src/whatsapp/baileys-adapter.ts';
import { normalizeCall, normalizeMessage, normalizeReaction } from '../src/whatsapp/normalize.ts';
import { AUTH_JID, BOT_LID, FakeClock, FakeLlm, FakeLogSink, FRIEND_JID, makeTestConfig } from './fakes.ts';

class FakeSocket implements BaileysSocketLike {
  user = { id: '5511900000000:1@s.whatsapp.net', lid: '999000111:1@lid', name: 'ICEstente' };
  readonly lidPnMap = new Map<string, string>();
  signalRepository = {
    lidMapping: {
      getPNsForLIDs: async (lids: string[]) => {
        const out = lids.flatMap((lid) => (this.lidPnMap.has(lid) ? [{ lid, pn: this.lidPnMap.get(lid)! }] : []));
        return out.length ? out : null;
      },
    },
  };
  private readonly listeners = new Map<string, Array<(arg: never) => void>>();
  readonly sent: Array<{ jid: string; text: string }> = [];
  readonly sentDocs: Array<{ jid: string; fileName: string; bytes: number; caption?: string }> = [];
  readonly groups = new Map<string, GroupMetadata>();

  ev = {
    on: <K extends keyof BaileysEventMap>(event: K, fn: (arg: BaileysEventMap[K]) => void) => {
      const list = this.listeners.get(event) ?? [];
      list.push(fn as (arg: never) => void);
      this.listeners.set(event, list);
    },
    removeAllListeners: () => this.listeners.clear(),
  };
  emit<K extends keyof BaileysEventMap>(event: K, payload: BaileysEventMap[K]) {
    for (const fn of this.listeners.get(event) ?? []) fn(payload as never);
  }
  end() {}
  async sendMessage(jid: string, content: { text: string } | { document: Buffer; mimetype: string; fileName: string; caption?: string }) {
    if ('text' in content) {
      this.sent.push({ jid, text: content.text });
      return { key: { remoteJid: jid, id: `out_${this.sent.length}`, fromMe: true } } as WAMessage;
    }
    this.sentDocs.push({ jid, fileName: content.fileName, bytes: content.document.byteLength, caption: content.caption });
    return { key: { remoteJid: jid, id: `doc_${this.sentDocs.length}`, fromMe: true } } as WAMessage;
  }
  async groupMetadata(jid: string) {
    const m = this.groups.get(jid);
    if (!m) throw new Error('missing');
    return m;
  }
  async groupLeave() {}
  async rejectCall() {}
  async requestPairingCode() { return '12345678'; }
  async updateMediaMessage(m: WAMessage) { return m; }
}

async function createHarness(opts: {
  env?: Record<string, string | undefined>;
  db?: ReturnType<typeof openDatabase>;
  authHandle?: ReturnType<typeof createSqliteAuthState>;
  setup?: (s: FakeSocket) => void;
  mediaDownloader?: NonNullable<ConstructorParameters<typeof BaileysAdapter>[0]['mediaDownloader']>;
} = {}) {
  const clock = new FakeClock('2026-12-09T15:00:00Z');
  const db = opts.db ?? openDatabase(':memory:');
  const store = new Store(db);
  const config = makeTestConfig(opts.env);
  const sink = new FakeLogSink({ clock });
  const budget = new BudgetLedger(':memory:');
  const llm = new FakeLlm();
  const authHandle = opts.authHandle ?? createSqliteAuthState(':memory:');
  let sock!: FakeSocket;
  let socketCfg: Parameters<NonNullable<ConstructorParameters<typeof BaileysAdapter>[0]['socketFactory']>>[0] | undefined;
  const wa = new BaileysAdapter({
    config, store, log: sink.logger, clock, authHandle,
    fetchVersion: async () => [2, 3000, 1],
    socketFactory: (cfg) => { socketCfg = cfg; sock = new FakeSocket(); opts.setup?.(sock); return sock; },
    ...(opts.mediaDownloader ? { mediaDownloader: opts.mediaDownloader } : {}),
  });
  const engine = new ICEstenteEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
  wa.bindHooks({
    onMessage: (m) => engine.onMessage(m),
    onReaction: (r) => engine.onReaction(r),
    onCall: (c) => engine.onCall(c),
    onParticipantsChanged: (id, c) => engine.onParticipantsChanged(id, c),
    onDisconnect: () => engine.onDisconnect(),
    onReconnect: () => engine.onReconnect(),
    registerIdentities: (r) => engine.auth.registerIdentities(r),
    runMaintenance: () => engine.runMaintenance(),
    drainTranscriptions: () => engine.drainTranscriptions(),
  });
  await wa.start();
  sock.emit('connection.update', { connection: 'open' });
  const settle = async () => { await wa.waitForInFlight(); await engine.flushBatches(); await wa.waitForInFlight(); };
  await settle();
  return { clock, db, store, sink, budget, llm, sock, socketCfg, wa, engine, settle, close: async () => { await wa.stop(); budget.close(); if (!opts.authHandle) authHandle.close(); if (!opts.db) db.close(); } };
}

describe('WhatsApp adapter (Baileys v7 offline)', () => {
  it('persists creds & signal keys in node:sqlite and normalizes messages, reactions, and calls', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icestente-wa-'));
    const file = path.join(dir, 'wa-session.db');
    try {
      const h1 = createSqliteAuthState(file);
      h1.state.creds.registered = true;
      h1.state.creds.me = { id: '5511900000000:1@s.whatsapp.net', name: 'ICEstente' };
      await h1.saveCreds();
      await h1.state.keys.set({ 'lid-mapping': { '100': '5511999991111' }, session: { s1: new Uint8Array([1, 2, 3]) } });
      h1.close();

      const h2 = createSqliteAuthState(file);
      assert.equal(h2.state.creds.registered, true);
      assert.equal((await h2.state.keys.get('lid-mapping', ['100']))['100'], '5511999991111');
      assert.deepEqual(Array.from((await h2.state.keys.get('session', ['s1'])).s1!), [1, 2, 3]);
      await h2.resetSession();
      assert.equal(Object.keys(await h2.state.keys.get('session', ['s1'])).length, 0);
      h2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const msg = normalizeMessage({
      key: { remoteJid: 'g@g.us', id: 'm1', fromMe: false, participant: '200@lid', participantAlt: AUTH_JID },
      pushName: 'Daniel', messageTimestamp: 1765292400,
      message: { ephemeralMessage: { message: { extendedTextMessage: { text: '@ICEstente oi', contextInfo: { mentionedJid: [BOT_LID], isForwarded: true } } } } },
    } as unknown as WAMessage);
    assert.equal(msg?.sender.phone, '5511999991111');
    assert.equal(msg?.isForwarded, true);
    assert.equal(normalizeMessage({ key: { remoteJid: 'g@g.us', id: 'st' }, message: { stickerMessage: {} } } as unknown as WAMessage), null);
    assert.equal(normalizeCall({ id: 'c1', from: FRIEND_JID, chatId: FRIEND_JID, status: 'offer', isVideo: true } as never)?.isVideo, true);
    assert.equal(normalizeReaction({ key: { remoteJid: 'g@g.us', id: 'b1' }, reaction: { text: '👍', key: { participant: '200@lid' } } } as never)?.emoji, '👍');
  });

  it('enforces history_start_ms cutover, shadow mode, disconnect/loggedOut, group intro, reactions, sendDocument, and streamed media caps', async () => {
    const db = openDatabase(':memory:');
    const start = Date.parse('2026-12-09T15:00:00Z');
    new Store(db).setKv('history_start_ms', String(start));

    const g = '1203630900@g.us';
    let aborted = false;
    const h = await createHarness({
      db,
      env: { WA_SHADOW_MODE: 'false', ICE_ID: '5511999992222' },
      setup: (s) => {
        s.lidPnMap.set('500@lid', AUTH_JID);
        s.groups.set(g, { id: g, subject: 'Comex', participants: [{ id: '500@lid' }, { id: FRIEND_JID }] } as unknown as GroupMetadata);
      },
      mediaDownloader: async (raw, _sock, dlOpts) => {
        if (raw.key?.id === 'big_img') {
          dlOpts?.signal?.addEventListener('abort', () => { aborted = true; });
          const chunk = new Uint8Array(2 * 1024 * 1024);
          return Readable.from((async function* () { for (let i = 0; i < 6; i++) yield chunk; })());
        }
        return Buffer.from('ogg-bytes');
      },
    });

    try {
      // Pre-cutover message rejected; post-cutover bot add sends pt-BR intro.
      h.sock.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { remoteJid: g, id: 'pre1', participant: FRIEND_JID }, messageTimestamp: Math.floor((start - 5000) / 1000), message: { conversation: 'antigo' } } as unknown as WAMessage],
      });
      await h.settle();
      assert.equal(h.store.getMessageByWaId(g, 'pre1'), null);

      h.sock.emit('group-participants.update', { id: g, author: AUTH_JID, action: 'add', participants: [BOT_LID] as never });
      await h.settle();
      assert.equal(h.sock.sent.length, 1);
      assert.match(h.sock.sent[0]!.text, /\*@ICEstente help\*/);

      // Passive reaction on persisted bot intro with LID enrichment + getMessage restricted strictly to own bot messages.
      const introWaId = 'out_1';
      assert.deepEqual(await h.socketCfg?.getMessage?.({ remoteJid: g, id: introWaId, fromMe: true }), { conversation: h.sock.sent[0]!.text });
      assert.equal(await h.socketCfg?.getMessage?.({ remoteJid: g, id: introWaId, fromMe: false }), undefined);
      h.sock.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { remoteJid: g, id: 'human_1', participant: FRIEND_JID }, messageTimestamp: Math.floor((start + 500) / 1000), message: { conversation: 'segredo humano' } } as unknown as WAMessage],
      });
      await h.settle();
      assert.equal(await h.socketCfg?.getMessage?.({ remoteJid: g, id: 'human_1', fromMe: true }), undefined);
      h.sock.emit('messages.reaction', [{ key: { remoteJid: g, id: introWaId }, reaction: { text: '👍', key: { participant: '500@lid' }, senderTimestampMs: start + 1000 } } as never]);
      await h.settle();
      assert.equal(h.store.db.prepare('SELECT COUNT(*) AS c FROM reactions').get()!.c, 1);

      // Streamed media exceeding 6 MB aborts immediately without buffering whole file.
      h.sock.emit('messages.upsert', {
        type: 'notify',
        messages: [
          { key: { remoteJid: g, id: 'big_img', participant: FRIEND_JID }, messageTimestamp: Math.floor((start + 2000) / 1000), message: { imageMessage: { mimetype: 'image/jpeg' } } } as unknown as WAMessage,
          { key: { remoteJid: g, id: 'ask_img', participant: '500@lid' }, messageTimestamp: Math.floor((start + 3000) / 1000), message: { extendedTextMessage: { text: '@ICEstente', contextInfo: { mentionedJid: [BOT_LID] } } } } as unknown as WAMessage,
        ],
      });
      await h.settle();
      assert.equal(aborted, true);
      assert.equal(h.store.getMessageByWaId(g, 'big_img')?.mediaStatus, 'skipped');
      assert.ok((h.store.getMessageByWaId(g, 'big_img')?.mediaBytes ?? 0) > MAX_IMAGE_BYTES);

      // Zero-copy sendDocument in live mode.
      await h.wa.sendDocument(AUTH_JID, { bytes: new Uint8Array([80, 75, 3, 4]), mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileName: 'out.xlsx', caption: 'Ok' });
      assert.equal(h.sock.sentDocs[0]?.fileName, 'out.xlsx');

      // loggedOut halts, sanitizes disconnect error, and invalidates authorization.
      h.sock.emit('connection.update', { connection: 'close', lastDisconnect: { date: new Date(start), error: Object.assign(new Error('loggedOut https://x.test?token=abc'), { output: { statusCode: DisconnectReason.loggedOut } }) } });
      await h.settle();
      assert.equal(h.wa.isConnected(), false);
      assert.ok(h.sink.entries().some((e) => e.event === 'wa.disconnected' && String(e.error).includes('<url>') && !String(e.error).includes('token=abc')));
      assert.ok(h.sink.entries().some((e) => e.event === 'wa.session_invalid'));
      assert.equal(await h.engine.auth.isChatAuthorized(g), false);
    } finally {
      await h.close();
      db.close();
    }

    // Shadow mode suppresses sends completely.
    const sh = await createHarness({ env: { WA_SHADOW_MODE: 'true' } });
    try {
      const res = await sh.wa.sendMessage(AUTH_JID, 'oculto');
      assert.equal(res.suppressed, true);
      assert.equal(sh.sock.sent.length, 0);
    } finally {
      await sh.close();
    }
  });
});
