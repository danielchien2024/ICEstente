import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildRespondUserPrompt } from '../src/ai/prompts.ts';
import type { RespondInput } from '../src/app/ports.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import { createLocalClock, isWeekday } from '../src/domain/local-clock.ts';
import { isCreatedBeforeLocalNine, parseTaskCommand } from '../src/domain/tasks.ts';
import { AUTH_JID, BOT_LID, createTestEngine, ICE_JID, makeDmMsg, makeGroupMsg } from './fakes.ts';

const ADMIN1 = AUTH_JID;
const ADMIN2 = '5511999993333@s.whatsapp.net';
const OTHER_AUTH = '5511999994444@s.whatsapp.net';
const UNAUTH = '5511900008888@s.whatsapp.net';
const GROUP_ID = '1203630111@g.us';

function setupTasks(opts: { initialIso?: string; logMessageContent?: boolean; dbPath?: string } = {}) {
  return createTestEngine({
    initialIso: opts.initialIso ?? '2026-12-21T11:30:00Z', // Mon 08:30 America/Sao_Paulo
    dbPath: opts.dbPath,
    logMessageContent: opts.logMessageContent ?? false,
    groupId: GROUP_ID,
    groupName: 'Comex',
    members: [{ jid: ADMIN1 }, { jid: ICE_JID }],
    env: {
      AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333,5511999994444',
      ICE_ID: '5511999992222',
      ADMIN_NUMBERS: '5511999991111,5511999993333',
      TIMEZONE: 'America/Sao_Paulo',
      DM_DEFAULT_LANG: 'pt',
    },
  });
}

describe('User tasks (Admin & ICE DMs)', () => {
  it('parses /t and multi-ID /ok commands, checks local weekday/09:00 rules, and renders <OPEN_TASKS> only when non-empty', () => {
    assert.deepEqual(parseTaskCommand('  /T  '), { kind: 'list' });
    assert.deepEqual(parseTaskCommand('/t Enviar fatura\npara Deborah'), { kind: 'add', text: 'Enviar fatura para Deborah' });
    assert.deepEqual(parseTaskCommand('/OK 2'), { kind: 'done', ids: [2] });
    assert.deepEqual(parseTaskCommand('/ok 1 3'), { kind: 'done', ids: [1, 3] });
    assert.deepEqual(parseTaskCommand('/ok #1, #3, 1'), { kind: 'done', ids: [1, 3] });
    for (const bad of ['/ok', '/ok 0', '/ok abc', '/ok 1 abc']) {
      assert.deepEqual(parseTaskCommand(bad), { kind: 'done', ids: [] }, bad);
    }
    for (const nonCmd of ['/trabalho', '/okay', 'bom dia']) {
      assert.equal(parseTaskCommand(nonCmd), null, nonCmd);
    }

    const spClock = createLocalClock('America/Sao_Paulo');
    assert.equal(isWeekday(spClock.parts(Date.parse('2026-12-28T01:30:00Z')).weekday), false); // Sun 22:30 SP
    const monNine = spClock.parts(Date.parse('2026-12-21T12:00:00Z')); // Mon 09:00 SP
    assert.equal(isWeekday(monNine.weekday) && monNine.hour === 9, true);
    assert.equal(isCreatedBeforeLocalNine(spClock.parts(Date.parse('2026-12-21T11:59:00Z')), monNine.date), true);
    assert.equal(isCreatedBeforeLocalNine(spClock.parts(Date.parse('2026-12-21T12:00:00Z')), monNine.date), false);

    const basePrompt: RespondInput = {
      chatId: ADMIN1, chatType: 'direct', chatName: 'Daniel', intent: 'ask', instruction: 'o que tenho?',
      responseLang: 'pt', requesterName: 'Daniel', targets: [], context: [],
      targetUnavailable: false, quotedFallbackText: null, model: GEMINI_MODEL, maxOutputTokens: 1024,
    };
    assert.equal(buildRespondUserPrompt(basePrompt).includes('<OPEN_TASKS>'), false);
    assert.match(buildRespondUserPrompt({ ...basePrompt, tasks: ['#1 Revisar BL'] }), /<OPEN_TASKS>\n#1 Revisar BL\n<\/OPEN_TASKS>/);
  });

  it('keeps task traffic out of message history/FTS5, supports multi-/ok, numbering reset, ICE zh fallback, dedup, and strict Admin/ICE isolation', async () => {
    const { engine, db, budget, wa, llm, clock } = setupTasks();

    assert.equal((await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t', timestamp: clock.now() }))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /Nenhuma tarefa aberta/i);
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: '/t', timestamp: clock.now() }))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /目前没有待办事项/);
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: '/ok', timestamp: clock.now() }))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /请提供有效的编号/);

    const dupMsg = makeDmMsg(ADMIN1, { messageId: 'dup_t1', text: '/T Confirmar fatura Alpha', timestamp: clock.now() + 1000 });
    assert.equal((await engine.onMessage(dupMsg)).status, 'task_replied');
    assert.deepEqual(await engine.onMessage(dupMsg), { status: 'ignored', reason: 'duplicate' });
    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/t Pagar despachante Beta', timestamp: clock.now() + 2000 }));
    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t Conferir embarque Gama', timestamp: clock.now() + 3000 }));

    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/ok 2', timestamp: clock.now() + 4000 }));
    assert.match(wa.sent.at(-1)!.text, /Tarefa #2 concluída/i);
    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t Revisar seguro Delta', timestamp: clock.now() + 5000 }));
    assert.match(wa.sent.at(-1)!.text, /#4.*Revisar seguro Delta/);

    await engine.onMessage(makeDmMsg(ICE_JID, { text: '/t 确认货柜号', timestamp: clock.now() + 6000 }));
    assert.match(wa.sent.at(-1)!.text, /#1.*确认货柜号/);
    await engine.onMessage(makeDmMsg(ICE_JID, { text: '/ok 3 4', timestamp: clock.now() + 7000 }));
    assert.match(wa.sent.at(-1)!.text, /未找到待办 #3、#4/);

    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/OK #1, #3, #9', timestamp: clock.now() + 8000 }));
    assert.match(wa.sent.at(-1)!.text, /Tarefas #1, #3 concluídas.*Não encontrada: #9/i);
    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/ok 4', timestamp: clock.now() + 9000 }));
    assert.deepEqual(engine.tasks.listOpenTasks('admin'), []);
    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t Nova primeira tarefa', timestamp: clock.now() + 10_000 }));
    assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [1]);
    assert.deepEqual(engine.tasks.listOpenTasks('ice:5511999992222').map((t) => t.id), [1]);

    const sentBeforeOffline = wa.sent.length;
    for (const m of [
      makeDmMsg(ADMIN1, { text: '/t tarefa offline', timestamp: clock.now() + 10_100, offline: true }),
      makeDmMsg(ICE_JID, { text: '/ok 1', timestamp: clock.now() + 10_200, offline: true }),
    ]) {
      assert.deepEqual(await engine.onMessage(m), { status: 'ignored', reason: 'offline_task_command' });
    }
    assert.equal(wa.sent.length, sentBeforeOffline);

    await engine.memory.idle();
    for (const table of ['messages', 'message_fts', 'requests', 'memories']) {
      assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c, 0, table);
    }
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(budget.snapshot(clock.now()).monthSpentMicros, 0);

    // Strict exclusions: unauthorized DM, forwarded, media, other authorized DM, and group never touch tasks.
    assert.equal((await engine.onMessage(makeDmMsg(UNAUTH, { text: '/t invadir', timestamp: clock.now() + 11_000 }))).status, 'ignored');
    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t encaminhada', isForwarded: true, timestamp: clock.now() + 12_000 }));
    await engine.onMessage(makeDmMsg(ADMIN1, { kind: 'image', text: '/t legenda imagem', media: { mimeType: 'image/jpeg', fileBytes: 100, mediaRef: 'img_1' }, timestamp: clock.now() + 13_000 }));
    await engine.onMessage(makeDmMsg(OTHER_AUTH, { text: '/t outro autorizador', timestamp: clock.now() + 14_000 }));
    await engine.onMessage(makeGroupMsg(GROUP_ID, { sender: { jid: ADMIN1 }, text: '@ICEstente /t no grupo', mentions: [BOT_LID], timestamp: clock.now() + 15_000 }));
    assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [1]);
    await engine.flushBatches();
  });

  it('injects open tasks read-only only in Admin/ICE DM non-forward queries when pending', async () => {
    const { engine, wa, llm, clock } = setupTasks();

    await engine.onMessage(makeDmMsg(ADMIN1, { text: 'Qual o status do embarque?', timestamp: clock.now() }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t Revisar contrato Porto', timestamp: clock.now() + 1000 }));
    await engine.onMessage(makeDmMsg(ICE_JID, { text: '/t 确认提单', timestamp: clock.now() + 2000 }));

    await engine.onMessage(makeDmMsg(ADMIN2, { text: 'O que tenho pendente hoje?', timestamp: clock.now() + 3000 }));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 Revisar contrato Porto']);

    wa.audios.set('v_admin', { bytes: Uint8Array.of(1, 2, 3), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'Quais pendências tenho?', lang: 'pt', usage: { inputTokens: 10, outputTokens: 5 } });
    await engine.onMessage(makeDmMsg(ADMIN1, { kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'v_admin' }, timestamp: clock.now() + 4000 }));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 Revisar contrato Porto']);

    await engine.onMessage(makeDmMsg(ICE_JID, { text: '我有什么待办？', timestamp: clock.now() + 5000 }));
    assert.deepEqual(llm.respondCalls.at(-1)!.tasks, ['#1 确认提单']);

    await engine.onMessage(makeDmMsg(ICE_JID, { text: '运费已确认', isForwarded: true, timestamp: clock.now() + 6000 }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.onMessage(makeGroupMsg(GROUP_ID, { sender: { jid: ADMIN1 }, text: '@ICEstente quais tarefas existem?', mentions: [BOT_LID], timestamp: clock.now() + 7000 }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.onMessage(makeDmMsg(OTHER_AUTH, { text: 'Quais tarefas existem?', timestamp: clock.now() + 8000 }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);

    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/ok 1', timestamp: clock.now() + 9000 }));
    await engine.onMessage(makeDmMsg(ADMIN1, { text: 'E agora?', timestamp: clock.now() + 10_000 }));
    assert.equal(llm.respondCalls.at(-1)!.tasks, undefined);
    await engine.flushBatches();
  });

  it('sends weekday 09:00 reminder via maintenance/reconnect, compacts Monday IDs to #1..#N, avoids same-day retroactive fire, and redacts logs', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'icestente-tasks-rem-'));
    const secret = 'Pagar_Fornecedor_Secreto_8842';
    try {
      const dbPath = path.join(dir, 'icestente.db');
      const { engine, wa, llm, clock, db, budget, sink } = setupTasks({ dbPath });

      await engine.onMessage(makeDmMsg(ADMIN1, { text: '/t Remover antes', timestamp: clock.now() }));
      clock.advance(10_000);
      await engine.onMessage(makeDmMsg(ADMIN1, { text: `/t ${secret}`, timestamp: clock.now() }));
      clock.advance(10_000);
      await engine.onMessage(makeDmMsg(ADMIN2, { text: '/t Tarefa DM2', timestamp: clock.now() }));
      await engine.onMessage(makeDmMsg(ADMIN1, { text: '/ok 1', timestamp: clock.now() }));
      await engine.onMessage(makeDmMsg(ICE_JID, { text: '/t 12345', timestamp: clock.now() }));
      const sentBefore = wa.sent.length;

      clock.set('2026-12-21T11:59:00Z');
      await engine.runMaintenance();
      assert.equal(wa.sent.length, sentBefore);
      clock.set('2026-12-21T12:00:00Z');
      wa.connected = false;
      await engine.runMaintenance();
      assert.equal(wa.sent.length, sentBefore);

      wa.connected = true;
      clock.set('2026-12-21T12:40:00Z');
      await engine.onReconnect();
      const monSent = wa.sent.slice(sentBefore);
      assert.equal(monSent.length, 2);
      assert.ok(monSent.find((m) => m.chatId === ADMIN2)!.text.includes(`#1 ${secret}\n#2 Tarefa DM2`));
      assert.match(monSent.find((m) => m.chatId === ICE_JID)!.text, /每日提醒.*#1 12345/s);
      assert.deepEqual(engine.tasks.listOpenTasks('admin').map((t) => t.id), [1, 2]);
      assert.equal((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c, 0);
      assert.equal(sink.lines.join('\n').includes(secret), false);
      assert.ok(sink.entries().some((e) => e.event === 'task.reminder_sent' && e.count === 2));

      clock.set('2026-12-21T13:00:00Z');
      await engine.runMaintenance();
      assert.equal(wa.sent.length, sentBefore + 2);
      db.close();
      budget.close();

      const reopened = setupTasks({ initialIso: '2026-12-21T14:00:00Z', dbPath });
      try {
        await reopened.engine.onReconnect();
        assert.equal(reopened.wa.sent.length, 0);

        await reopened.engine.onMessage(makeDmMsg(ADMIN2, { text: '/ok 2', timestamp: reopened.clock.now() }));
        await reopened.engine.onMessage(makeDmMsg(ICE_JID, { text: '/ok 1', timestamp: reopened.clock.now() }));
        const beforeTue = reopened.wa.sent.length;

        reopened.clock.set('2026-12-22T12:00:00Z');
        await reopened.engine.runMaintenance();
        assert.equal(reopened.wa.sent.length, beforeTue + 1);
        assert.equal(reopened.wa.sent.at(-1)!.chatId, ADMIN1);

        // Task created after 09:00 must not fire retroactively the same day.
        reopened.clock.set('2026-12-22T13:30:00Z');
        await reopened.engine.onMessage(makeDmMsg(ICE_JID, { text: '/t 下午任务', timestamp: reopened.clock.now() }));
        reopened.clock.set('2026-12-22T13:35:00Z');
        const beforeRetro = reopened.wa.sent.length;
        await reopened.engine.runMaintenance();
        assert.equal(reopened.wa.sent.length, beforeRetro);

        // Weekend -> 0 reminders; next Monday 09:00 -> fires.
        for (const iso of ['2026-12-26T12:00:00Z', '2026-12-27T12:00:00Z', '2026-12-28T01:00:00Z']) {
          reopened.clock.set(iso);
          await reopened.engine.runMaintenance();
        }
        assert.equal(reopened.wa.sent.length, beforeRetro);

        reopened.clock.set('2026-12-28T12:00:00Z');
        await reopened.engine.runMaintenance();
        assert.deepEqual(new Set(reopened.wa.sent.slice(beforeRetro).map((m) => m.chatId)), new Set([ADMIN1, ICE_JID]));
        assert.equal(llm.respondCalls.length + reopened.llm.respondCalls.length, 0);
      } finally {
        reopened.db.close();
        reopened.budget.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const verbose = setupTasks({ logMessageContent: true });
    await verbose.engine.onMessage(makeDmMsg(ADMIN1, { text: `/t ${secret}`, timestamp: verbose.clock.now() }));
    assert.ok(verbose.sink.entries().some((e) => e.event === 'task.created' && e.taskText === secret));
  });
});
