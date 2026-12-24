import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { buildRespondUserPrompt } from '../src/ai/prompts.ts';
import { SinoBridgeEngine } from '../src/app/engine.ts';
import type { RespondInput } from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import { createLocalClock, isCreatedBeforeLocalNine, isWeekday, parseTaskCommand } from '../src/domain/tasks.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { TaskStore } from '../src/memory/tasks-store.ts';
import { FakeClock, FakeLlm, FakeLogSink, FakeWhatsApp, makeTestConfig } from './fakes.ts';

const ADMIN1 = '5511999991111@s.whatsapp.net';
const ADMIN2 = '5511999993333@s.whatsapp.net';
const ICE = '5511999992222@s.whatsapp.net';
const OTHER_AUTH = '5511999994444@s.whatsapp.net';
const UNAUTH = '5511900008888@s.whatsapp.net';
const GROUP_ID = '1203630111@g.us';

function setupTasks(opts: { initialIso?: string; logMessageContent?: boolean; dbPath?: string } = {}) {
  const clock = new FakeClock(opts.initialIso ?? '2026-12-21T11:30:00Z'); // Mon 08:30 America/Sao_Paulo
  const config = makeTestConfig({
    AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333,5511999994444',
    ICE_ID: '5511999992222',
    ADMIN_NUMBERS: '5511999991111,5511999993333',
    TIMEZONE: 'America/Sao_Paulo',
    DM_DEFAULT_LANG: 'pt',
  });
  const db = openDatabase(opts.dbPath ?? ':memory:');
  const store = new Store(db);
  const budget = new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const wa = new FakeWhatsApp();
  wa.groups.set(GROUP_ID, [{ jid: ADMIN1 }, { jid: ICE }]);
  const llm = new FakeLlm();
  const sink = new FakeLogSink({ clock, logMessageContent: opts.logMessageContent ?? false });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
  return { engine, store, db, budget, wa, llm, clock, sink };
}

let msgSeq = 1;
function dmMsg(
  chatId: string,
  text: string | undefined,
  ts: number,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    chatId,
    chatType: 'direct',
    messageId: `task_m_${msgSeq++}`,
    sender: { jid: chatId },
    senderName: chatId === ICE ? 'ICE' : 'Daniel',
    timestamp: ts,
    kind: 'text',
    text,
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('Fatia 3 — User tasks (Admin & ICE DMs)', () => {
  it('parses /t and multi-ID /ok commands, checks local weekday/09:00 rules, and adds tasks additively to legacy v5 DBs', () => {
    assert.deepEqual(parseTaskCommand('  /T  '), { kind: 'list' });
    assert.deepEqual(parseTaskCommand('/t Enviar fatura\npara Deborah'), { kind: 'add', text: 'Enviar fatura para Deborah' });
    assert.deepEqual(parseTaskCommand('/OK 2'), { kind: 'done', ids: [2] });
    assert.deepEqual(parseTaskCommand('/ok 1 3'), { kind: 'done', ids: [1, 3] });
    assert.deepEqual(parseTaskCommand('/ok #1, #3, 1'), { kind: 'done', ids: [1, 3] });
    for (const bad of ['/ok', '/ok 0', '/ok abc', '/ok 1 abc']) {
      assert.deepEqual(parseTaskCommand(bad), { kind: 'done', ids: [] }, bad);
    }
    for (const nonCmd of ['/trabalho', '/okay', 't', 'bom dia t']) {
      assert.equal(parseTaskCommand(nonCmd), null, nonCmd);
    }

    const spClock = createLocalClock('America/Sao_Paulo');
    assert.equal(isWeekday(spClock(Date.parse('2026-12-28T01:30:00Z')).weekday), false); // Sun 22:30 SP
    const monNine = spClock(Date.parse('2026-12-21T12:00:00Z')); // Mon 09:00 SP
    assert.equal(isWeekday(monNine.weekday) && monNine.hour === 9, true);
    assert.equal(isCreatedBeforeLocalNine(spClock(Date.parse('2026-12-21T11:59:00Z')), monNine.date), true);
    assert.equal(isCreatedBeforeLocalNine(spClock(Date.parse('2026-12-21T12:00:00Z')), monNine.date), false);

    const basePrompt: RespondInput = {
      chatId: ADMIN1, chatType: 'direct', chatName: 'Daniel', intent: 'ask', instruction: 'o que tenho?',
      responseLang: 'pt', requesterName: 'Daniel', targets: [], context: [],
      targetUnavailable: false, quotedFallbackText: null, model: GEMINI_MODEL, maxOutputTokens: 1024,
    };
    assert.equal(buildRespondUserPrompt(basePrompt).includes('<OPEN_TASKS>'), false);
    assert.match(buildRespondUserPrompt({ ...basePrompt, tasks: ['#1 Revisar BL'] }), /<OPEN_TASKS>\n#1 Revisar BL\n<\/OPEN_TASKS>/);

    // Additive v5 schema check on a legacy v5 database without `tasks`.
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-tasks-v5-'));
    try {
      const legacyFile = path.join(dir, 'legacy-v5.db');
      const legacy = new DatabaseSync(legacyFile);
      legacy.exec(`
        CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE chats (id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT, status TEXT NOT NULL DEFAULT 'unknown',
          status_reason TEXT, leave_after INTEGER, ice_member TEXT, ice_since INTEGER, memory_scope TEXT,
          memory_through INTEGER NOT NULL DEFAULT 0, evaluated_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), wa_id TEXT NOT NULL,
          sender_id TEXT NOT NULL, sender_name TEXT, ts INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT,
          lang TEXT NOT NULL DEFAULT 'und', quoted_wa_id TEXT, quoted_text TEXT, is_bot INTEGER NOT NULL DEFAULT 0,
          is_forwarded INTEGER NOT NULL DEFAULT 0, ice_audience TEXT, audio_seconds INTEGER, media_ref TEXT,
          transcript TEXT, transcript_lang TEXT, transcript_status TEXT NOT NULL DEFAULT 'none',
          transcript_attempts INTEGER NOT NULL DEFAULT 0, transcript_model TEXT, transcript_next_retry_at INTEGER,
          audio_sha256 TEXT, created_at INTEGER NOT NULL, UNIQUE (chat_id, wa_id));
        CREATE VIRTUAL TABLE message_fts USING fts5 (body, tokenize = 'unicode61 remove_diacritics 2');
        CREATE TABLE requests (id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id),
          trigger_message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id), requester_id TEXT NOT NULL,
          intent TEXT NOT NULL, instruction TEXT NOT NULL, target_kind TEXT NOT NULL,
          target_message_id INTEGER REFERENCES messages(id), response_lang TEXT, status TEXT NOT NULL,
          status_reason TEXT, response_message_id INTEGER REFERENCES messages(id), sources TEXT, model TEXT,
          cost_micros INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        PRAGMA user_version=5;
      `);
      legacy.close();

      const migrated = openDatabase(legacyFile);
      try {
        assert.equal(migrated.prepare('PRAGMA user_version').get()!.user_version, 5);
        const cols = (migrated.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name);
        assert.deepEqual(cols, ['owner', 'id', 'chat_id', 'text', 'created_at']);
        new Store(migrated).ensureChat(ADMIN1, 'direct', 'Daniel', 1000);
        assert.equal(new TaskStore(migrated).createTask('admin', ADMIN1, 'Revisar BL', 1000).id, 1);
        assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps task traffic out of message history/FTS5, supports multi-/ok, numbering reset, ICE zh fallback, dedup, and strict Admin/ICE isolation', async () => {
    const { engine, db, budget, wa, llm, clock } = setupTasks();

    // Empty /t uses pt for Admin and zh fallback for ICE even with DM_DEFAULT_LANG=pt and empty profile.
    assert.equal((await engine.onMessage(dmMsg(ADMIN1, '/t', clock.now()))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /Nenhuma tarefa aberta/i);
    assert.equal((await engine.onMessage(dmMsg(ICE, '/t', clock.now()))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /目前没有待办事项/);
    assert.equal((await engine.onMessage(dmMsg(ICE, '/ok', clock.now()))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /请提供有效的编号/);

    // Unified Admin across admin1/admin2 + in-memory dedup by messageId.
    const dupMsg = dmMsg(ADMIN1, '/T Confirmar fatura Alpha', clock.now() + 1000, { messageId: 'dup_t1' });
    assert.equal((await engine.onMessage(dupMsg)).status, 'task_replied');
    assert.deepEqual(await engine.onMessage(dupMsg), { status: 'ignored', reason: 'duplicate' });
    await engine.onMessage(dmMsg(ADMIN2, '/t Pagar despachante Beta', clock.now() + 2000));
    await engine.onMessage(dmMsg(ADMIN1, '/t Conferir embarque Gama', clock.now() + 3000));

    // Delete #2 -> open are #1, #3 -> next task gets #4 (MAX(open) + 1).
    await engine.onMessage(dmMsg(ADMIN2, '/ok 2', clock.now() + 4000));
    assert.match(wa.sent.at(-1)!.text, /Tarefa #2 concluída/i);
    await engine.onMessage(dmMsg(ADMIN1, '/t Revisar seguro Delta', clock.now() + 5000));
    assert.match(wa.sent.at(-1)!.text, /#4.*Revisar seguro Delta/);

    // ICE is completely independent (#1), cannot close Admin tasks.
    await engine.onMessage(dmMsg(ICE, '/t 确认货柜号', clock.now() + 6000));
    assert.match(wa.sent.at(-1)!.text, /#1.*确认货柜号/);
    await engine.onMessage(dmMsg(ICE, '/ok 3 4', clock.now() + 7000));
    assert.match(wa.sent.at(-1)!.text, /未找到待办 #3、#4/);

    // Multi-ID /ok with comma/# and partial missing reports both closed and missing; emptying resets next ID to #1.
    await engine.onMessage(dmMsg(ADMIN1, '/OK #1, #3, #9', clock.now() + 8000));
    assert.match(wa.sent.at(-1)!.text, /Tarefas #1, #3 concluídas.*Não encontrada: #9/i);
    await engine.onMessage(dmMsg(ADMIN2, '/ok 4', clock.now() + 9000));
    assert.deepEqual(engine.tasks.listOpenTasks('admin'), []);
    await engine.onMessage(dmMsg(ADMIN1, '/t Nova primeira tarefa', clock.now() + 10_000));
    assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [1]);
    assert.deepEqual(engine.tasks.listOpenTasks('ice:5511999992222').map((t) => t.id), [1]);

    // Zero persistence in messages, message_fts, requests, memories, and 0 spend!
    await engine.memory.idle();
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM message_fts').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM requests').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c, 0);
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(llm.consolidateCalls.length, 0);
    assert.equal(budget.snapshot(clock.now()).monthSpentMicros, 0);

    // Strict exclusions: unauthorized DM, forwarded, non-text media, other authorized DM, and group never touch tasks.
    assert.equal((await engine.onMessage(dmMsg(UNAUTH, '/t invadir', clock.now() + 11_000))).status, 'ignored');
    await engine.onMessage(dmMsg(ADMIN1, '/t encaminhada', clock.now() + 12_000, { isForwarded: true }));
    await engine.onMessage(
      dmMsg(ADMIN1, '/t legenda imagem', clock.now() + 13_000, {
        kind: 'image',
        media: { mimeType: 'image/jpeg', fileBytes: 100, mediaRef: 'img_1' },
      }),
    );
    await engine.onMessage(dmMsg(OTHER_AUTH, '/t outro autorizador', clock.now() + 14_000));
    await engine.onMessage({
      chatId: GROUP_ID, chatType: 'group', chatName: 'Comex', messageId: 'grp_t_1',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now() + 15_000,
      kind: 'text', text: '@SinoBridge /t no grupo', mentions: ['999000111@lid'], isForwarded: false, fromMe: false,
    });
    assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [1]);
    await engine.flushBatches();
  });

  it('injects open tasks read-only only in Admin/ICE DM non-forward queries when pending', async () => {
    const { engine, wa, llm, clock } = setupTasks();

    await engine.onMessage(dmMsg(ADMIN1, 'Qual o status do embarque?', clock.now()));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    await engine.onMessage(dmMsg(ADMIN1, '/t Revisar contrato Porto', clock.now() + 1000));
    await engine.onMessage(dmMsg(ICE, '/t 确认提单', clock.now() + 2000));

    // Unified Admin DM query + own non-forwarded voice query receive ONLY Admin tasks; ICE receives ONLY ICE tasks.
    await engine.onMessage(dmMsg(ADMIN2, 'O que tenho pendente hoje?', clock.now() + 3000));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 Revisar contrato Porto']);

    wa.audios.set('v_admin', { bytes: Uint8Array.of(1, 2, 3), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'Quais pendências tenho?', lang: 'pt', usage: { inputTokens: 10, outputTokens: 5 } });
    await engine.onMessage(
      dmMsg(ADMIN1, undefined, clock.now() + 4000, {
        kind: 'audio',
        audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'v_admin' },
      }),
    );
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 Revisar contrato Porto']);

    await engine.onMessage(dmMsg(ICE, '我有什么待办？', clock.now() + 5000));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 确认提单']);

    // Forwarded message in Admin/ICE DM, group, other authorized DM, and cleared list omit `tasks`.
    await engine.onMessage(dmMsg(ICE, '运费已确认', clock.now() + 6000, { isForwarded: true }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.onMessage({
      chatId: GROUP_ID, chatType: 'group', chatName: 'Comex', messageId: 'grp_ask_t',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now() + 7000,
      kind: 'text', text: '@SinoBridge quais tarefas existem?', mentions: ['999000111@lid'], isForwarded: false, fromMe: false,
    });
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.onMessage(dmMsg(OTHER_AUTH, 'Quais tarefas existem?', clock.now() + 8000));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    await engine.onMessage(dmMsg(ADMIN2, '/ok 1', clock.now() + 9000));
    await engine.onMessage(dmMsg(ADMIN1, 'E agora?', clock.now() + 10_000));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.flushBatches();
  });

  it('sends weekday 09:00 reminder via maintenance/reconnect, compacts Monday IDs to #1..#N, avoids same-day retroactive fire, and redacts logs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-tasks-rem-'));
    const secret = 'Pagar_Fornecedor_Secreto_8842';
    try {
      const dbPath = path.join(dir, 'sinobridge.db');
      const { engine, wa, llm, clock, db, budget, sink } = setupTasks({
        initialIso: '2026-12-21T11:30:00Z', // Mon 08:30 SP
        dbPath,
      });

      // Create #1 (admin1), #2 (admin1), #3 (admin2), close #1 -> gapped [#2, #3] before Mon 09:00 SP; ICE has numeric task (tests zh fallback).
      await engine.onMessage(dmMsg(ADMIN1, '/t Remover antes', clock.now()));
      clock.advance(10_000);
      await engine.onMessage(dmMsg(ADMIN1, `/t ${secret}`, clock.now()));
      clock.advance(10_000);
      await engine.onMessage(dmMsg(ADMIN2, '/t Tarefa DM2', clock.now()));
      await engine.onMessage(dmMsg(ADMIN1, '/ok 1', clock.now()));
      await engine.onMessage(dmMsg(ICE, '/t 12345', clock.now()));
      const sentBefore = wa.sent.length;

      // Mon 08:59 SP -> before 09:00; disconnected at 09:00 -> no send and day not consumed.
      clock.set('2026-12-21T11:59:00Z');
      await engine.runMaintenance();
      assert.equal(wa.sent.length, sentBefore);
      clock.set('2026-12-21T12:00:00Z');
      wa.connected = false;
      await engine.runMaintenance();
      assert.equal(wa.sent.length, sentBefore);

      // Reconnect Mon 09:40 SP -> compacts Admin [#2, #3] -> [#1, #2], sends to admin2 & ICE (zh fallback), never writes to messages/FTS5.
      wa.connected = true;
      clock.set('2026-12-21T12:40:00Z');
      await engine.onReconnect();
      const monSent = wa.sent.slice(sentBefore);
      assert.equal(monSent.length, 2);
      const adminRem = monSent.find((m) => m.chatId === ADMIN2)!;
      const iceRem = monSent.find((m) => m.chatId === ICE)!;
      assert.ok(adminRem.text.includes(`#1 ${secret}\n#2 Tarefa DM2`), 'Monday 09:00 must compact gapped IDs to #1..#N preserving order');
      assert.match(iceRem.text, /每日提醒.*#1 12345/s);
      assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [1, 2]);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c, 0);

      // Default logs must never leak task text; next task on Monday gets #3.
      assert.equal(sink.lines.join('\n').includes(secret), false);
      assert.ok(sink.entries().some((e) => e.event === 'task.reminder_sent' && e.count === 2));

      // Repeated maintenance on Monday + disk reopen/reconnect must NOT duplicate.
      clock.set('2026-12-21T13:00:00Z');
      await engine.runMaintenance();
      assert.equal(wa.sent.length, sentBefore + 2);
      db.close();
      budget.close();

      const reopened = setupTasks({ initialIso: '2026-12-21T14:00:00Z', dbPath });
      try {
        await reopened.engine.onReconnect();
        assert.equal(reopened.wa.sent.length, 0);

        // Close Admin #2 (admin2) & ICE #1 -> Tue 09:00 routes Admin reminder back to admin1; ICE gets nothing & Tue marked checked.
        await reopened.engine.onMessage(dmMsg(ADMIN2, '/ok 2', reopened.clock.now()));
        await reopened.engine.onMessage(dmMsg(ICE, '/ok 1', reopened.clock.now()));
        const beforeTue = reopened.wa.sent.length;

        reopened.clock.set('2026-12-22T12:00:00Z'); // Tue 09:00 SP
        await reopened.engine.runMaintenance();
        assert.equal(reopened.wa.sent.length, beforeTue + 1);
        assert.equal(reopened.wa.sent.at(-1)!.chatId, ADMIN1);

        // ICE creates task Tue 10:30 SP (after 09:00) -> NO same-day retroactive reminder.
        reopened.clock.set('2026-12-22T13:30:00Z');
        await reopened.engine.onMessage(dmMsg(ICE, '/t 下午任务', reopened.clock.now()));
        reopened.clock.set('2026-12-22T13:35:00Z');
        const beforeRetro = reopened.wa.sent.length;
        await reopened.engine.runMaintenance();
        assert.equal(reopened.wa.sent.length, beforeRetro);

        // Admin clears #1, then creates new task Fri 14:00 SP (first Fri check after 09:00) -> Admin NOT reminded Fri, ICE IS reminded Fri.
        await reopened.engine.onMessage(dmMsg(ADMIN1, '/ok 1', reopened.clock.now()));
        reopened.clock.set('2026-12-25T17:00:00Z'); // Fri 14:00 SP
        await reopened.engine.onMessage(dmMsg(ADMIN1, '/t Sexta tarde', reopened.clock.now()));
        reopened.clock.set('2026-12-25T17:05:00Z');
        const beforeFri = reopened.wa.sent.length;
        await reopened.engine.runMaintenance();
        assert.deepEqual(reopened.wa.sent.slice(beforeFri).map((m) => m.chatId), [ICE]);

        // Weekend (Sat 09:00 SP, Sun 09:00 SP, Sun 22:00 SP = Mon 01:00Z) -> 0 reminders; next Mon 09:00 SP -> BOTH reminded!
        const beforeWknd = reopened.wa.sent.length;
        for (const iso of ['2026-12-26T12:00:00Z', '2026-12-27T12:00:00Z', '2026-12-28T01:00:00Z']) {
          reopened.clock.set(iso);
          await reopened.engine.runMaintenance();
        }
        assert.equal(reopened.wa.sent.length, beforeWknd);

        reopened.clock.set('2026-12-28T12:00:00Z'); // Mon 09:00 SP
        await reopened.engine.runMaintenance();
        assert.deepEqual(new Set(reopened.wa.sent.slice(beforeWknd).map((m) => m.chatId)), new Set([ADMIN1, ICE]));
        assert.equal(llm.respondCalls.length + reopened.llm.respondCalls.length, 0);
      } finally {
        reopened.db.close();
        reopened.budget.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // LOG_MESSAGE_CONTENT=true exposes taskText explicitly.
    const verbose = setupTasks({ logMessageContent: true });
    await verbose.engine.onMessage(dmMsg(ADMIN1, `/t ${secret}`, verbose.clock.now()));
    assert.ok(verbose.sink.entries().some((e) => e.event === 'task.created' && e.taskText === secret));
  });
});
