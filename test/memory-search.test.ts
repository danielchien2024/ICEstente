import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openDatabase, SCHEMA_VERSION } from '../src/memory/database.ts';
import { buildFtsQuery, extractTerms, findFocusedDocuments, retrieveContext } from '../src/memory/retrieval.ts';
import { Store } from '../src/memory/store.ts';

describe('memory v1, bilingual search & selective retrieval', () => {
  it('initializes clean v1 schema (no triggers), reopens, rejects unknown versions, and deduplicates messages', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'icestente-db-'));
    try {
      const file = path.join(dir, 'icestente.db');
      const db = openDatabase(file);
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, SCHEMA_VERSION);
      assert.equal(SCHEMA_VERSION, 1);
      assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger'").get(), undefined);
      const store = new Store(db);
      store.ensureChat('g1@g.us', 'group', 'Maré');
      const first = store.insertMessage({
        chatId: 'g1@g.us', waId: 'wa1', senderId: 'u1', senderName: 'Ana', timestamp: 1000, kind: 'text',
        text: 'Olá!', lang: 'pt', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
      });
      const dup = store.insertMessage({
        chatId: 'g1@g.us', waId: 'wa1', senderId: 'u1', senderName: 'Ana', timestamp: 1000, kind: 'text',
        text: 'Olá!', lang: 'pt', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
      });
      assert.equal(first.inserted, true);
      assert.equal(dup.inserted, false);
      assert.equal(dup.id, first.id);
      db.close();

      const reopened = openDatabase(file);
      assert.equal(new Store(reopened).getChat('g1@g.us')?.name, 'Maré');
      assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
      reopened.close();

      const foreign = path.join(dir, 'other.db');
      const old = new DatabaseSync(foreign);
      try {
        old.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('keep'); PRAGMA user_version=99");
      } finally {
        old.close();
      }
      assert.throws(() => openDatabase(foreign), /Unsupported conversation schema/);
      const check = new DatabaseSync(foreign, { readOnly: true });
      try {
        assert.equal(check.prepare('SELECT v FROM t').get()!.v, 'keep');
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('searches 1-2 char Han, PT accents/plurals, audio transcripts, and isolates chats', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'G1');
    store.ensureChat('g2@g.us', 'group', 'G2');

    const add = (chatId: string, waId: string, text: string | null, ts: number, kind: 'text' | 'audio' = 'text') =>
      store.insertMessage({
        chatId, waId, senderId: 'u1', senderName: 'Wei', timestamp: ts, kind, text, lang: 'und',
        isBot: false, isForwarded: false, audioSeconds: kind === 'audio' ? 20 : null,
        mediaRef: kind === 'audio' ? `ref_${waId}` : null, mediaStatus: kind === 'audio' ? 'pending' : 'none',
      });

    const mMoney = add('g1@g.us', 'm1', '钱已经转过去了', 1000);
    const mContract = add('g1@g.us', 'm2', '合同明天上午签', 2000);
    const mSupplier = add('g1@g.us', 'm3', 'O fornecedor confirmou a reunião sobre as amostras.', 3000);
    const mAudio = add('g1@g.us', 'm4', null, 4000, 'audio');
    add('g2@g.us', 'x1', '合同在另一个群里谈', 5000);

    store.completeAudio(mAudio.id, '关于发票的事情我明天发给你们', 'zh', 'hash_a');
    assert.equal(store.getMessage(mAudio.id)?.mediaRef, null);
    assert.equal(store.getMessage(mAudio.id)?.lang, 'zh');

    assert.deepEqual(store.search('g1@g.us', buildFtsQuery(['钱'])!, 10).map((m) => m.id), [mMoney.id]);
    assert.deepEqual(store.search('g1@g.us', buildFtsQuery(['合同'])!, 10).map((m) => m.id), [mContract.id]);
    assert.deepEqual(store.search('g1@g.us', buildFtsQuery(['发票'])!, 10).map((m) => m.id), [mAudio.id]);
    assert.deepEqual(store.search('g1@g.us', buildFtsQuery(['fornecedores', 'reunioes'])!, 10).map((m) => m.id), [mSupplier.id]);

    // Unified Han bigram extraction handles 2+ char runs (including 3-4 char runs with particles) & drops stop-only pairs.
    assert.deepEqual(extractTerms('发货了吗'), ['发货', '货了']);
    assert.deepEqual(extractTerms('王明呢'), ['王明', '明呢']);
    assert.deepEqual(extractTerms('钱'), ['钱']);
    assert.deepEqual(extractTerms('的'), []);
    const zhTerms = extractTerms('帮我看看王明关于合同发票说了什么');
    assert.ok(zhTerms.includes('王明') && zhTerms.includes('合同') && zhTerms.includes('发票'));
    assert.ok(store.search('g1@g.us', buildFtsQuery(zhTerms)!, 10).some((m) => m.id === mContract.id));
  });

  it('protects recent corrections under tight budget, retrieves older FTS matches, preserves related group window, and detects focused documents', () => {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    store.ensureChat('g1@g.us', 'group', 'Comex');

    for (let i = 0; i < 6; i++) {
      store.insertMessage({
        chatId: 'g1@g.us', waId: `old_${i}`, senderId: 'u1', senderName: 'Ana', timestamp: 1000 + i * 100, kind: 'text',
        text: `Proposta antiga ${i} do contrato de frete com valor inicial de 12万 ${'detalhe '.repeat(18)}`,
        lang: 'pt', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
      });
    }
    const revised = store.insertMessage({
      chatId: 'g1@g.us', waId: 'rev', senderId: 'u2', senderName: 'Wei', timestamp: 50_000, kind: 'text',
      text: 'Atualização final: fechamos em 11.5万 na terça.',
      lang: 'pt', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
    });
    const doc = store.insertMessage({
      chatId: 'g1@g.us', waId: 'doc1', senderId: 'u2', senderName: 'Wei', timestamp: 55_000, kind: 'document',
      text: null, lang: 'und', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
      mediaMime: 'application/pdf', mediaName: 'Contrato.pdf', mediaStatus: 'done', mediaText: 'Resumo\n---\nCláusula 1',
    });
    const trigger = store.insertMessage({
      chatId: 'g1@g.us', waId: 'ask', senderId: 'u1', senderName: 'Ana', timestamp: 60_000, kind: 'text',
      text: '@ICEstente qual é o valor do contrato?', lang: 'pt', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null,
    });

    const ctx = retrieveContext(
      store,
      { recentMessages: 4, contextTokenBudget: 120 },
      { triggerMessage: store.getMessage(trigger.id)!, intent: 'ask', terms: extractTerms('qual é o valor do contrato?') },
    );
    assert.ok(ctx.sourceIds.includes(revised.id));
    assert.ok(ctx.estimatedTokens <= 120);

    const focused = findFocusedDocuments(store, {
      triggerId: trigger.id, hasQuote: false, targetRef: { kind: 'none' }, targets: [],
      personalChatIds: ['g1@g.us'], contextualExtractedDocs: false,
      contextMessages: ctx.messages, fullMediaIds: ctx.fullMediaIds, readable: () => true,
    });
    assert.equal(focused.hasDocument, true);
    assert.deepEqual(focused.focusedDocs.map((d) => d.id), [doc.id]);

    // Chinese topic match + related group keeps its recent slice even when DM has many newer messages.
    const put = (chatId: string, waId: string, senderId: string, senderName: string, ts: number, text: string) =>
      store.insertMessage({ chatId, waId, senderId, senderName, timestamp: ts, kind: 'text', text, lang: 'zh', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: null }).id;
    store.ensureChat('dm@s.whatsapp.net', 'direct', 'ICE');
    store.ensureChat('g_sz@g.us', 'group', '深圳工厂');
    store.setChatStatus('g_sz@g.us', 'active', null, 1000);
    store.setIcePresence('g_sz@g.us', 'ice1', 1000);
    const gIds = [0, 1, 2, 3].map((i) => put('g_sz@g.us', `sz_${i}`, 'u1', '王明', 2000 + i * 100, `深圳出货批次 ${i}`));
    for (let i = 0; i < 6; i++) put('dm@s.whatsapp.net', `dm_${i}`, 'ice1', 'ICE', 90_000 + i * 100, `私聊闲聊 ${i}`);
    store.activateMemory('g_sz@g.us', 'g_sz@g.us', 4, gIds);
    const mem = store.memory('g_sz@g.us')!;
    store.saveMemory('g_sz@g.us', mem.cursor, mem.wanted, [{ text: '王明昨天确认发货', sources: [gIds[0]!], audience: 'ice1' }]);
    const dmAskId = put('dm@s.whatsapp.net', 'dm_ask', 'ice1', 'ICE', 99_000, '帮我看看王明昨天确认了什么');
    const cross = retrieveContext(
      store,
      { recentMessages: 6, contextTokenBudget: 4000 },
      {
        triggerMessage: store.getMessage(dmAskId)!, intent: 'ask', terms: extractTerms('帮我看看王明昨天确认了什么'),
        readable: () => true, ice: { id: 'ice1', groups: new Map([['g_sz@g.us', '深圳工厂']]), named: [] },
      },
    );
    assert.ok(cross.memory.some((n) => n.includes('王明昨天确认发货')));
    assert.ok(gIds.every((id) => cross.sourceIds.includes(id)));
    db.close();
  });
});
