import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildRespondJsonSchema } from '../src/ai/prompts.ts';
import { createLocalClock } from '../src/domain/local-clock.ts';
import {
  formatTasksForPrompt,
  isCreatedBeforeLocalNine,
  parseScheduleCommand,
  parseTaskCommand,
  resolveScheduleSendAt,
} from '../src/domain/personal.ts';
import { ADMIN_MEMORY_SCOPE } from '../src/memory/store.ts';
import { AUTH_JID, BOT_JID, createTestEngine, FRIEND_JID, ICE_JID, makeDmMsg } from './fakes.ts';

const ADMIN_TWO_JID = '8613800139999@s.whatsapp.net';

function setupPersonal(initialIso = '2026-12-14T11:30:00Z', env: Record<string, string | undefined> = {}) {
  return createTestEngine({
    initialIso,
    groupId: '1203630700@g.us',
    groupName: 'Operações',
    env: {
      AUTHORIZED_NUMBERS: `5511999991111,5511999992222,8613800139999`,
      ICE_ID: '5511999992222',
      ADMIN_NUMBERS: '5511999991111,8613800139999',
      ...env,
    },
    members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
  });
}

describe('Personal tasks & scheduled messages (Admin & ICE DMs)', () => {
  it('parses /t, /ok, /s, /sx, resolves local business-opening timestamps, and composes modular respond schema', () => {
    assert.deepEqual(parseTaskCommand('/t'), { kind: 'list' });
    assert.deepEqual(parseTaskCommand('/t   Fechar   frete  '), { kind: 'add', text: 'Fechar frete' });
    assert.deepEqual(parseTaskCommand('/OK #1, 3 1'), { kind: 'done', ids: [1, 3] });
    assert.deepEqual(parseTaskCommand('/ok abc'), { kind: 'done', ids: [] });
    assert.deepEqual(parseScheduleCommand('/S'), { kind: 'list' });
    assert.deepEqual(parseScheduleCommand('/sx #2, 1'), { kind: 'cancel', ids: [2, 1] });
    assert.deepEqual(formatTasksForPrompt([{ owner: 'admin', id: 1, chatId: AUTH_JID, text: 'Revisar', createdAt: 1 }]), ['#1 Revisar']);

    const tz = createLocalClock('America/Sao_Paulo');
    assert.equal(isCreatedBeforeLocalNine(tz.parts(Date.parse('2026-12-14T11:59:00Z')), '2026-12-14'), true);
    assert.equal(isCreatedBeforeLocalNine(tz.parts(Date.parse('2026-12-14T12:00:00Z')), '2026-12-14'), false);

    // Null sendAt: weekday before 09:00 -> today 09:00; Friday 15:00 -> Monday 09:00; explicit past rejected.
    const mon08 = Date.parse('2026-12-14T11:00:00Z');
    assert.equal(tz.formatDateTime(resolveScheduleSendAt(null, mon08, tz)!), '2026-12-14 09:00');
    const fri15 = Date.parse('2026-12-18T18:00:00Z');
    assert.equal(tz.formatDateTime(resolveScheduleSendAt(null, fri15, tz)!), '2026-12-21 09:00');
    assert.equal(tz.formatDateTime(resolveScheduleSendAt('2026-12-19', fri15, tz)!), '2026-12-21 09:00');
    assert.equal(tz.formatDateTime(resolveScheduleSendAt('2026-12-18 16:30', fri15, tz)!), '2026-12-18 16:30');
    assert.equal(resolveScheduleSendAt('2026-12-18 14:00', fri15, tz), null);

    assert.equal(buildRespondJsonSchema({}), undefined);
    const full = buildRespondJsonSchema({ checkMemory: true, allowFile: true, allowSchedule: true }) as { required: string[] };
    assert.deepEqual(full.required, ['shouldConsolidate', 'reply', 'file', 'schedule']);
  });

  it('handles 0-token /t, /ok, /s, /sx outside messages/FTS5 with dedup, offline ignore, numbering reset, ICE zh fallback, and isolation', async () => {
    const { engine, wa, llm, store, clock } = setupPersonal();

    // Offline commands ignored completely
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'off_t', text: '/t offline', offline: true, timestamp: clock.now() }))).status, 'ignored');
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'off_s', text: '/s', offline: true, timestamp: clock.now() }))).status, 'ignored');

    // Tasks across unified Admin DMs + dedup + reset to #1 + ICE isolation in zh
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 't1', text: '/t Pagar frete', timestamp: clock.now() }))).status, 'task_replied');
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 't1', text: '/t Pagar frete', timestamp: clock.now() }))).status, 'ignored');
    assert.equal((await engine.onMessage(makeDmMsg(ADMIN_TWO_JID, { messageId: 't2', text: '/t Conferir BL', timestamp: clock.now() + 1000 }))).status, 'task_replied');
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'it1', text: '/t', timestamp: clock.now() + 2000 }))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /目前没有待办/);

    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'ok1', text: '/ok 1 2 9', timestamp: clock.now() + 3000 }))).status, 'task_replied');
    assert.match(wa.sent.at(-1)!.text, /#1, #2.*#9/);
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 't3', text: '/t Nova tarefa', timestamp: clock.now() + 4000 }))).status, 'task_replied');
    assert.equal(engine.personal.listOpenTasks(ADMIN_MEMORY_SCOPE)[0]?.id, 1);

    // Schedules /s & /sx isolation + numbering reset
    store.ensureChat(ICE_JID, 'direct', 'ICE', clock.now());
    store.createSchedule('ice:5511999992222', ICE_JID, '确认付款', clock.now() + 3600_000, clock.now());
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 's_a', text: '/s', timestamp: clock.now() + 5000 }))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /Nenhum agendamento/);
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'sx_i', text: '/sx 1', timestamp: clock.now() + 6000 }))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /已取消定时消息 #1/);

    assert.equal(llm.respondCalls.length, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM messages').get()!.c, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM message_fts').get()!.c, 0);
  });

  it('injects <OPEN_TASKS> read-only in Admin/ICE non-forward DMs and sends weekday 09:00 reminder with Monday compaction and log redaction', async () => {
    const { engine, wa, llm, store, clock, sink } = setupPersonal('2026-12-14T11:30:00Z'); // Mon 08:30 SP
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: '/t Segredo Alpha', timestamp: clock.now() }));
    await engine.onMessage(makeDmMsg(ADMIN_TWO_JID, { text: '/t Segredo Beta', timestamp: clock.now() + 1000 }));
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: '/ok 1', timestamp: clock.now() + 2000 })); // leaves #2 on ADMIN_TWO_JID

    // Non-forward query injects open tasks; forward query does not.
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Quais pendências tenho?', timestamp: clock.now() + 3000 }));
    assert.deepEqual(llm.respondCalls.at(-1)?.tasks, ['#2 Segredo Beta']);
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Texto encaminhado', isForwarded: true, timestamp: clock.now() + 4000 }));
    assert.equal(llm.respondCalls.at(-1)?.tasks, undefined);

    // Mon 09:05 SP -> compacts #2 -> #1 and sends once to most recent task DM (ADMIN_TWO_JID).
    clock.set('2026-12-14T12:05:00Z');
    await engine.runMaintenance();
    assert.equal(engine.personal.listOpenTasks(ADMIN_MEMORY_SCOPE)[0]?.id, 1);
    const reminder = wa.sent.at(-1)!;
    assert.equal(reminder.chatId, ADMIN_TWO_JID);
    assert.match(reminder.text, /#1 Segredo Beta/);

    // Same day re-run does not duplicate; new task after 09:00 for ICE does not fire retroactively same day.
    const countBefore = wa.sent.length;
    await engine.onMessage(makeDmMsg(ICE_JID, { text: '/t 下午确认', timestamp: clock.now() }));
    await engine.runMaintenance();
    assert.equal(wa.sent.length, countBefore + 1); // only /t creation reply, no reminder

    // Privacy: task texts never appear in default logs.
    assert.equal(sink.lines.join('\n').includes('Segredo Beta'), false);
    assert.equal(store.getKv(`task_reminder_date:${ADMIN_MEMORY_SCOPE}`), '2026-12-14');
  });

  it('creates natural schedules with target validation & rollback, and dispatches due items with revalidation and compaction', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupPersonal('2026-12-18T17:00:00Z'); // Fri 14:00 SP
    await engine.auth.evaluateGroup(groupId);

    // 1. Ineligible target ignored safely; valid target with null sendAt schedules Mon 09:00.
    llm.onRespond = async () => ({
      text: 'Ok.',
      shouldConsolidate: false,
      scheduledMessage: { targetChatId: 'forbidden@g.us', text: 'Não enviar', sendAt: null },
      usage: { inputTokens: 100, outputTokens: 30 },
    });
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Manda lá', timestamp: clock.now() }));
    assert.equal(engine.personal.listPendingSchedules(ADMIN_MEMORY_SCOPE).length, 0);

    llm.onRespond = async () => ({
      text: 'Combinado.',
      shouldConsolidate: false,
      scheduledMessage: { targetChatId: groupId, text: 'Segredo Agendado Operacoes', sendAt: null },
      usage: { inputTokens: 100, outputTokens: 30 },
    });
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Avise Operações na segunda', timestamp: clock.now() + 1000 }));
    const created = engine.personal.listPendingSchedules(ADMIN_MEMORY_SCOPE);
    assert.equal(created.length, 1);
    assert.match(wa.sent.at(-1)!.text, /#1.*2026-12-21 09:00.*\/sx 1/);

    // 2. Rollback atomicity if confirmation send fails.
    wa.sendError = new Error('network_fail');
    const failed = await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Outro aviso', timestamp: clock.now() + 2000 }));
    assert.equal(failed.status, 'failed');
    assert.equal(engine.personal.listPendingSchedules(ADMIN_MEMORY_SCOPE).length, 1);
    wa.sendError = null;

    // 3. Create #2 (to stay pending for Monday compaction) & #3 (revoked group), then advance to Mon 09:05 SP.
    store.createSchedule(ADMIN_MEMORY_SCOPE, AUTH_JID, 'Futuro terça', Date.parse('2026-12-22T15:00:00Z'), clock.now());
    store.ensureChat('revoked@g.us', 'group', 'Revogado', clock.now());
    store.setChatStatus('revoked@g.us', 'left', null, clock.now());
    store.createSchedule(ADMIN_MEMORY_SCOPE, 'revoked@g.us', 'Descartar', Date.parse('2026-12-21T11:00:00Z'), clock.now());

    // Suspended group defers without deleting; once active, dispatches & compacts remaining #2 -> #1.
    clock.set('2026-12-21T12:05:00Z');
    wa.groups.set(groupId, null);
    store.invalidateActiveGroups(groupId);
    await engine.runMaintenance();
    assert.equal(engine.personal.listPendingSchedules(ADMIN_MEMORY_SCOPE).some((s) => s.id === 1), true);
    assert.equal(engine.personal.listPendingSchedules(ADMIN_MEMORY_SCOPE).some((s) => s.targetChatId === 'revoked@g.us'), false);

    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }]);
    await engine.runMaintenance();
    assert.equal(wa.sent.at(-1)?.chatId, groupId);
    assert.equal(wa.sent.at(-1)?.text, 'Segredo Agendado Operacoes');
    assert.deepEqual(engine.personal.listPendingSchedules(ADMIN_MEMORY_SCOPE).map((s) => s.id), [1]);
    assert.equal(sink.lines.join('\n').includes('Segredo Agendado Operacoes'), false);
  });
});
