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
import {
  createLocalClock,
  isCreatedBeforeLocalNine,
  isWeekday,
  parseTaskCommand,
  pickMostRecentTaskChatId,
} from '../src/domain/tasks.ts';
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

function setupTasks(opts: {
  initialIso?: string;
  env?: Record<string, string | undefined>;
  logMessageContent?: boolean;
  dbPath?: string;
} = {}) {
  const clock = new FakeClock(opts.initialIso ?? '2026-12-21T11:30:00Z'); // Mon 08:30 America/Sao_Paulo
  const config = makeTestConfig({
    AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333,5511999994444',
    ICE_ID: '5511999992222',
    ADMIN_NUMBERS: '5511999991111,5511999993333',
    TIMEZONE: 'America/Sao_Paulo',
    DM_DEFAULT_LANG: 'pt',
    ...opts.env,
  });
  const db = openDatabase(opts.dbPath ?? ':memory:');
  const store = new Store(db);
  const budget = new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const wa = new FakeWhatsApp();
  wa.groups.set(GROUP_ID, [{ jid: ADMIN1 }, { jid: ICE }]);
  const llm = new FakeLlm();
  const sink = new FakeLogSink({ clock, logMessageContent: opts.logMessageContent ?? false });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
  return { engine, store, db, budget, wa, llm, clock, sink, config };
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
  it('parses task commands deterministically, checks local weekday/09:00 rules, and renders <OPEN_TASKS> only when non-empty', () => {
    assert.deepEqual(parseTaskCommand('/t'), { kind: 'list' });
    assert.deepEqual(parseTaskCommand('  /T  '), { kind: 'list' });
    assert.deepEqual(parseTaskCommand('/t Enviar fatura\npara Deborah'), { kind: 'add', text: 'Enviar fatura para Deborah' });
    assert.deepEqual(parseTaskCommand('/OK 3'), { kind: 'done', id: 3 });
    assert.deepEqual(parseTaskCommand('/ok #12'), { kind: 'done', id: 12 });
    assert.deepEqual(parseTaskCommand('/ok'), { kind: 'done', id: null });
    assert.deepEqual(parseTaskCommand('/ok 0'), { kind: 'done', id: null });
    assert.deepEqual(parseTaskCommand('/ok abc'), { kind: 'done', id: null });
    assert.equal(parseTaskCommand('/trabalho'), null);
    assert.equal(parseTaskCommand('/okay'), null);
    assert.equal(parseTaskCommand('t'), null);

    // Local timezone checks across UTC boundary (America/Sao_Paulo = UTC-3).
    const spClock = createLocalClock('America/Sao_Paulo');
    const sunNightSp = spClock(Date.parse('2026-12-28T01:30:00Z')); // Mon UTC, Sun 22:30 SP
    assert.equal(isWeekday(sunNightSp.weekday), false);
    const monNineSp = spClock(Date.parse('2026-12-21T12:00:00Z')); // Mon 09:00 SP
    assert.equal(isWeekday(monNineSp.weekday), true);
    assert.equal(monNineSp.hour, 9);
    assert.equal(isCreatedBeforeLocalNine(spClock(Date.parse('2026-12-21T11:59:00Z')), monNineSp.date), true);
    assert.equal(isCreatedBeforeLocalNine(spClock(Date.parse('2026-12-21T12:00:00Z')), monNineSp.date), false);

    assert.equal(
      pickMostRecentTaskChatId([
        { owner: 'admin', id: 1, chatId: ADMIN1, text: 'a', status: 'open', createdAt: 1000, doneAt: null },
        { owner: 'admin', id: 2, chatId: ADMIN2, text: 'b', status: 'open', createdAt: 1000, doneAt: null },
      ]),
      ADMIN2,
    );

    const baseInput: RespondInput = {
      chatId: ADMIN1, chatType: 'direct', chatName: 'Daniel', intent: 'ask', instruction: 'o que tenho?',
      responseLang: 'pt', requesterName: 'Daniel', targets: [], context: [],
      targetUnavailable: false, quotedFallbackText: null, model: GEMINI_MODEL, maxOutputTokens: 1024,
    };
    assert.equal(buildRespondUserPrompt(baseInput).includes('<OPEN_TASKS>'), false);
    const withTasks = buildRespondUserPrompt({ ...baseInput, tasks: ['#1 Ligar para despachante'] });
    assert.match(withTasks, /<OPEN_TASKS>\n#1 Ligar para despachante\n<\/OPEN_TASKS>/);
  });

  it('adds tasks table additively to legacy v5 databases without bumping schema version', () => {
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
        assert.ok(migrated.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tasks'").get());
        new Store(migrated).ensureChat(ADMIN1, 'direct', 'Daniel', 1000);
        const ts = new TaskStore(migrated);
        const created = ts.createTask('admin', ADMIN1, 'Revisar BL', 1000);
        assert.equal(created.id, 1);
        assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles 0-token commands with strict Admin/ICE DM scope, unified Admin DMs, and full Admin vs ICE isolation', async () => {
    const { engine, db, budget, wa, llm, clock } = setupTasks();

    // Empty /t in Admin DM.
    const rEmpty = await engine.onMessage(dmMsg(ADMIN1, '/t', clock.now()));
    assert.equal(rEmpty.status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /Nenhuma tarefa aberta/i);

    // Unified Admin across admin1 & admin2: case-insensitive /T and sequential #1, #2.
    await engine.onMessage(dmMsg(ADMIN1, '/T Confirmar fatura Alpha', clock.now() + 1000));
    assert.match(wa.sent.at(-1)!.text, /#1.*Confirmar fatura Alpha/);
    await engine.onMessage(dmMsg(ADMIN2, '/t Pagar despachante Beta', clock.now() + 2000));
    assert.match(wa.sent.at(-1)!.text, /#2.*Pagar despachante Beta/);

    // Listing from admin1 shows both #1 and #2 in #ID order.
    await engine.onMessage(dmMsg(ADMIN1, '/T', clock.now() + 3000));
    const adminList = wa.sent.at(-1)!.text;
    assert.ok(adminList.indexOf('#1 Confirmar fatura Alpha') < adminList.indexOf('#2 Pagar despachante Beta'));

    // ICE has completely independent #1 sequence and zh response.
    await engine.onMessage(dmMsg(ICE, '/t 确认货柜号', clock.now() + 4000));
    assert.match(wa.sent.at(-1)!.text, /#1.*确认货柜号/);
    await engine.onMessage(dmMsg(ICE, '/t', clock.now() + 5000));
    assert.ok(wa.sent.at(-1)!.text.includes('#1 确认货柜号'));
    assert.equal(wa.sent.at(-1)!.text.includes('Alpha'), false, 'ICE must never see Admin tasks');

    // ICE cannot close Admin's #2; invalid/missing /ok replies with short 0-token notice without calling LLM.
    for (const bad of ['/ok', '/OK abc', '/ok 0', '/ok 2']) {
      const res = await engine.onMessage(dmMsg(ICE, bad, clock.now() + 6000));
      assert.equal(res.status, 'task_replied', bad);
    }
    assert.equal(engine.tasks.listOpenTasks('admin').length, 2);

    // Admin closes #1 from admin2 (quoting a bot message still resolves deterministically to /ok!), and retrying /ok 1 warns at 0 tokens.
    const lastBotWaId = wa.sent.at(-1)!.waId;
    const rClose = await engine.onMessage(
      dmMsg(ADMIN2, '/OK 1', clock.now() + 7000, {
        quoted: { messageId: lastBotWaId, sender: { jid: [...wa.bot.ids][0]! } },
      }),
    );
    assert.equal(rClose.status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /#1.*concluída/i);
    assert.equal(engine.tasks.listOpenTasks('ice:5511999992222').length, 1, 'closing Admin #1 must not affect ICE #1');

    const rAgain = await engine.onMessage(dmMsg(ADMIN1, '/ok #1', clock.now() + 8000));
    assert.equal(rAgain.status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /não encontrada ou já concluída/i);

    // Zero AI calls, zero requests rows, zero budget ledger spend, zero memory consolidation!
    await engine.memory.idle();
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(llm.consolidateCalls.length, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM requests').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c, 0);
    assert.equal(budget.snapshot(clock.now()).monthSpentMicros, 0);

    // Strict access exclusions: unauthorized DM ignored; forwarded/media/other-auth/group never create or touch tasks.
    assert.equal((await engine.onMessage(dmMsg(UNAUTH, '/t invadir', clock.now() + 9000))).status, 'ignored');
    await engine.onMessage(dmMsg(ADMIN1, '/t encaminhada', clock.now() + 10_000, { isForwarded: true }));
    await engine.onMessage(
      dmMsg(ADMIN1, '/t legenda imagem', clock.now() + 11_000, {
        kind: 'image',
        media: { mimeType: 'image/jpeg', fileBytes: 100, mediaRef: 'img_1' },
      }),
    );
    await engine.onMessage(dmMsg(OTHER_AUTH, '/t tarefa outro autorizador', clock.now() + 12_000));
    await engine.onMessage({
      chatId: GROUP_ID, chatType: 'group', chatName: 'Comex', messageId: 'grp_t_1',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now() + 13_000,
      kind: 'text', text: '/t no grupo', mentions: [], isForwarded: false, fromMe: false,
    });
    await engine.onMessage({
      chatId: GROUP_ID, chatType: 'group', chatName: 'Comex', messageId: 'grp_t_2',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now() + 14_000,
      kind: 'text', text: '@SinoBridge /t no grupo mencionado', mentions: ['999000111@lid'], isForwarded: false, fromMe: false,
    });

    assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [2]);
    assert.deepEqual(engine.tasks.listOpenTasks('ice:5511999992222').map((t) => t.id), [1]);
    await engine.flushBatches();
  });

  it('injects open tasks read-only only in Admin/ICE DM non-translation non-forward queries when pending', async () => {
    const { engine, wa, llm, clock } = setupTasks();

    // Before any task exists: Admin DM query omits `tasks`.
    await engine.onMessage(dmMsg(ADMIN1, 'Qual o status do embarque?', clock.now()));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    // Create 1 Admin task (from admin1) and 1 ICE task.
    await engine.onMessage(dmMsg(ADMIN1, '/t Revisar contrato Porto', clock.now() + 1000));
    await engine.onMessage(dmMsg(ICE, '/t 确认提单', clock.now() + 2000));

    // Admin query from admin2 (unified) receives ONLY Admin open task.
    await engine.onMessage(dmMsg(ADMIN2, 'O que tenho pendente hoje?', clock.now() + 3000));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 Revisar contrato Porto']);

    // Admin own non-forwarded voice query also receives Admin open task.
    wa.audios.set('v_admin', { bytes: Uint8Array.of(1, 2, 3), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'Quais pendências eu tenho?', lang: 'pt', usage: { inputTokens: 10, outputTokens: 5 } });
    await engine.onMessage(
      dmMsg(ADMIN1, undefined, clock.now() + 4000, {
        kind: 'audio',
        audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'v_admin' },
      }),
    );
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 Revisar contrato Porto']);

    // ICE DM query receives ONLY ICE open task.
    await engine.onMessage(dmMsg(ICE, '我有什么待办？', clock.now() + 5000));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 确认提单']);

    // Direct translation & forward in Admin/ICE DM must NOT inject tasks.
    await engine.onMessage(dmMsg(ADMIN1, 'Bom dia t', clock.now() + 6000));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.onMessage(dmMsg(ICE, '运费已确认', clock.now() + 7000, { isForwarded: true }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    // Group & other authorized DM must NEVER inject tasks.
    await engine.onMessage({
      chatId: GROUP_ID, chatType: 'group', chatName: 'Comex', messageId: 'grp_ask_t',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now() + 8000,
      kind: 'text', text: '@SinoBridge quais tarefas existem?', mentions: ['999000111@lid'], isForwarded: false, fromMe: false,
    });
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.onMessage(dmMsg(OTHER_AUTH, 'Quais tarefas existem?', clock.now() + 9000));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    // Closing Admin's task removes `tasks` from subsequent Admin queries.
    await engine.onMessage(dmMsg(ADMIN2, '/ok 1', clock.now() + 10_000));
    await engine.onMessage(dmMsg(ADMIN1, 'E agora, o que tenho?', clock.now() + 11_000));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.flushBatches();
  });

  it('sends weekday 09:00 local reminder at most once per day to most-recent Admin DM and ICE DM without same-day retroactive firing', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sinobridge-tasks-rem-'));
    try {
      const dbPath = path.join(dir, 'sinobridge.db');
      const { engine, wa, llm, clock, db, budget } = setupTasks({
        initialIso: '2026-12-21T11:30:00Z', // Mon 08:30 America/Sao_Paulo
        dbPath,
      });

      // Create Admin #1 in admin1, Admin #2 in admin2, and ICE #1 in ICE DM (all before Mon 09:00 SP).
      await engine.onMessage(dmMsg(ADMIN1, '/t Tarefa DM1', clock.now()));
      clock.advance(60_000); // Mon 08:31 SP
      await engine.onMessage(dmMsg(ADMIN2, '/t Tarefa DM2', clock.now()));
      await engine.onMessage(dmMsg(ICE, '/t 确认价格', clock.now()));
      const sentBefore = wa.sent.length;

      // Mon 08:59 SP -> before 09:00, no reminder.
      clock.set('2026-12-21T11:59:00Z');
      assert.deepEqual(await engine.processTaskReminders(), []);
      assert.equal(wa.sent.length, sentBefore);

      // Disconnected at Mon 09:00 SP -> does NOT send and does NOT consume the day; reconnect at 09:40 fires once!
      clock.set('2026-12-21T12:00:00Z');
      wa.connected = false;
      assert.deepEqual(await engine.processTaskReminders(), []);
      wa.connected = true;
      clock.set('2026-12-21T12:40:00Z'); // Mon 09:40 SP
      await engine.onReconnect();

      const monSent = wa.sent.slice(sentBefore);
      assert.equal(monSent.length, 2);
      const adminRem = monSent.find((m) => m.chatId === ADMIN2);
      const iceRem = monSent.find((m) => m.chatId === ICE);
      assert.ok(adminRem, 'Admin reminder must route to admin2 (most recent open task DM)');
      assert.ok(adminRem.text.includes('#1 Tarefa DM1') && adminRem.text.includes('#2 Tarefa DM2'));
      assert.ok(iceRem && iceRem.text.includes('#1 确认价格') && !iceRem.text.includes('DM1'));

      // Repeated periodic ticks & restart/reconnect on Monday must NOT duplicate the reminder.
      clock.set('2026-12-21T13:00:00Z');
      assert.deepEqual(await engine.processTaskReminders(), []);
      db.close();
      budget.close();

      // Reopen on disk and reconnect at Mon 11:00 SP -> still 0 duplicates!
      const reopened = setupTasks({ initialIso: '2026-12-21T14:00:00Z', dbPath });
      try {
        await reopened.engine.onReconnect();
        assert.equal(reopened.wa.sent.length, 0);

        // Close Admin #2 (leaving only #1 from admin1) and close ICE #1 (no ICE tasks left).
        await reopened.engine.onMessage(dmMsg(ADMIN2, '/ok 2', reopened.clock.now()));
        await reopened.engine.onMessage(dmMsg(ICE, '/ok 1', reopened.clock.now()));
        const beforeTue = reopened.wa.sent.length;

        // Tue 09:00 SP -> Admin reminder shifts back to admin1; ICE has no tasks (0 reminders, Tue marked checked).
        reopened.clock.set('2026-12-22T12:00:00Z');
        const tueSent = await reopened.engine.processTaskReminders();
        assert.deepEqual(tueSent, [ADMIN1]);
        assert.equal(reopened.wa.sent.length, beforeTue + 1);
        assert.equal(reopened.wa.sent.at(-1)!.chatId, ADMIN1);
        assert.ok(reopened.wa.sent.at(-1)!.text.includes('#1 Tarefa DM1'));
        assert.equal(reopened.wa.sent.at(-1)!.text.includes('DM2'), false);

        // ICE creates a new task Tue 10:30 SP (after 09:00) -> NO retroactive reminder on Tuesday!
        reopened.clock.set('2026-12-22T13:30:00Z');
        await reopened.engine.onMessage(dmMsg(ICE, '/t 下午新建任务', reopened.clock.now()));
        reopened.clock.set('2026-12-22T13:35:00Z');
        assert.deepEqual(await reopened.engine.processTaskReminders(), []);

        // Close Admin #1 too; create a brand-new Admin task on Fri 14:00 SP (never checked Fri 09:00 before!) -> NO retroactive Fri reminder!
        await reopened.engine.onMessage(dmMsg(ADMIN1, '/ok 1', reopened.clock.now()));
        reopened.clock.set('2026-12-25T17:00:00Z'); // Fri 14:00 SP
        await reopened.engine.onMessage(dmMsg(ADMIN1, '/t Tarefa sexta tarde', reopened.clock.now()));
        reopened.clock.set('2026-12-25T17:05:00Z');
        // Note: ICE still has open task #2 created Tue -> ICE gets Fri reminder, Admin does NOT (created after Fri 09:00)!
        assert.deepEqual(await reopened.engine.processTaskReminders(), [ICE]);

        // Weekend checks (Sat 09:00 SP, Sun 09:00 SP, Sun 22:00 SP = Mon 01:00Z) -> 0 reminders!
        for (const iso of ['2026-12-26T12:00:00Z', '2026-12-27T12:00:00Z', '2026-12-28T01:00:00Z']) {
          reopened.clock.set(iso);
          assert.deepEqual(await reopened.engine.processTaskReminders(), [], iso);
        }

        // Next Monday 09:00 SP -> BOTH Admin (Fri afternoon task) and ICE get reminded!
        reopened.clock.set('2026-12-28T12:00:00Z');
        const nextMon = await reopened.engine.processTaskReminders();
        assert.deepEqual(new Set(nextMon), new Set([ADMIN1, ICE]));
        assert.equal(llm.respondCalls.length + reopened.llm.respondCalls.length, 0, 'reminders must stay strictly 0 tokens');
      } finally {
        reopened.db.close();
        reopened.budget.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts task text from default logs and exposes it only when LOG_MESSAGE_CONTENT=true', async () => {
    const secret = 'Pagar_Fornecedor_Secreto_8842';
    const quiet = setupTasks({ initialIso: '2026-12-21T11:30:00Z', logMessageContent: false });
    await quiet.engine.onMessage(dmMsg(ADMIN1, `/t ${secret}`, quiet.clock.now()));
    await quiet.engine.onMessage(dmMsg(ADMIN1, '/t', quiet.clock.now() + 1000));
    quiet.clock.set('2026-12-21T12:05:00Z');
    await quiet.engine.processTaskReminders();
    await quiet.engine.onMessage(dmMsg(ADMIN1, '/ok 1', quiet.clock.now() + 1000));
    assert.equal(quiet.sink.lines.join('\n').includes(secret), false, 'default logs must never leak task text');
    assert.ok(quiet.sink.entries().some((e) => e.event === 'task.created' && e.taskId === 1));
    assert.ok(quiet.sink.entries().some((e) => e.event === 'task.reminder_sent' && e.count === 1));

    const verbose = setupTasks({ initialIso: '2026-12-21T11:30:00Z', logMessageContent: true });
    await verbose.engine.onMessage(dmMsg(ADMIN1, `/t ${secret}`, verbose.clock.now()));
    assert.ok(verbose.sink.entries().some((e) => e.event === 'task.created' && e.taskText === secret));
  });
});
