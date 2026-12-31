import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildRespondJsonSchema } from '../src/ai/prompts.ts';
import { createLocalClock } from '../src/domain/local-clock.ts';
import { parseScheduleCommand, resolvePersonalLang, resolveScheduleSendAt } from '../src/domain/personal.ts';
import { ADMIN_MEMORY_SCOPE } from '../src/memory/store.ts';
import { AUTH_JID, BOT_JID, createTestEngine, FRIEND_JID, ICE_JID, makeDmMsg } from './fakes.ts';

function setupPersonal(initialIso = '2026-12-14T11:30:00Z', env: Record<string, string | undefined> = {}) {
  return createTestEngine({
    initialIso,
    groupId: '1203630700@g.us',
    groupName: 'Operações',
    env: {
      AUTHORIZED_NUMBERS: '5511999991111,5511999992222,8613800139999',
      ICE_ID: '5511999992222',
      ADMIN_NUMBERS: '5511999991111,8613800139999',
      ...env,
    },
    members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
  });
}

describe('Personal scheduled messages (Admin & ICE DMs)', () => {
  it('parses /s and /sx, resolves local business-opening timestamps, and composes modular respond schema', () => {
    assert.deepEqual(parseScheduleCommand('/S'), { kind: 'list' });
    assert.deepEqual(parseScheduleCommand('/sx #2, 1 #2 3'), { kind: 'cancel', ids: [2, 1, 3] });
    assert.deepEqual(parseScheduleCommand('/sx 1 abc'), { kind: 'cancel', ids: [] });
    assert.equal(parseScheduleCommand('/t teste'), null);
    assert.equal(parseScheduleCommand('/ok 1'), null);
    assert.equal(resolvePersonalLang({ profile: { pt: 3, zh: 1 }, defaultLang: 'zh' }), 'pt');
    assert.equal(resolvePersonalLang({ profile: null, fallbackText: '中文定时', defaultLang: 'pt' }), 'zh');
    assert.equal(resolvePersonalLang({ profile: null, defaultLang: 'zh' }), 'zh');

    const tz = createLocalClock('America/Sao_Paulo');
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

  it('handles 0-token /s and /sx outside messages/FTS5 with dedup, offline ignore, numbering reset, ICE zh fallback, and isolation', async () => {
    const { engine, wa, llm, store, clock } = setupPersonal();

    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'off_s', text: '/s', offline: true, timestamp: clock.now() }))).status, 'ignored');

    store.ensureChat(ICE_JID, 'direct', 'ICE');
    store.createSchedule('ice:5511999992222', ICE_JID, '确认付款', clock.now() + 3600_000);
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 's_a', text: '/s', timestamp: clock.now() + 1000 }))).status, 'schedule_replied');
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 's_a', text: '/s', timestamp: clock.now() + 1000 }))).status, 'ignored');
    assert.match(wa.sent.at(-1)!.text, /Nenhum agendamento/);

    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'sx_i', text: '/sx 1 9', timestamp: clock.now() + 2000 }))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /已取消定时消息 #1.*#9/);
    assert.equal(store.createSchedule('ice:5511999992222', ICE_JID, '再次确认', clock.now() + 7200_000).id, 1);

    assert.equal(llm.respondCalls.length, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM messages').get()!.c, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM message_fts').get()!.c, 0);
  });

  it('creates natural schedules with target validation & rollback, and dispatches due items with revalidation', async () => {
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
    assert.equal(store.listPendingSchedules(ADMIN_MEMORY_SCOPE).length, 0);

    llm.onRespond = async () => ({
      text: 'Combinado.',
      shouldConsolidate: false,
      scheduledMessage: { targetChatId: groupId, text: 'Segredo Agendado Operacoes', sendAt: null },
      usage: { inputTokens: 100, outputTokens: 30 },
    });
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Avise Operações na segunda', timestamp: clock.now() + 1000 }));
    const created = store.listPendingSchedules(ADMIN_MEMORY_SCOPE);
    assert.equal(created.length, 1);
    assert.match(wa.sent.at(-1)!.text, /#1.*2026-12-21 09:00.*\/sx 1/);

    // 2. Rollback atomicity if confirmation send fails.
    wa.sendError = new Error('network_fail');
    const failed = await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Outro aviso', timestamp: clock.now() + 2000 }));
    assert.equal(failed.status, 'failed');
    assert.equal(store.listPendingSchedules(ADMIN_MEMORY_SCOPE).length, 1);
    wa.sendError = null;

    // 3. Create #2 (future schedule) & #3 (revoked group), then advance to Mon 09:05 SP.
    store.createSchedule(ADMIN_MEMORY_SCOPE, AUTH_JID, 'Futuro terça', Date.parse('2026-12-22T15:00:00Z'));
    store.ensureChat('revoked@g.us', 'group', 'Revogado');
    store.setChatStatus('revoked@g.us', 'left', null, clock.now());
    store.createSchedule(ADMIN_MEMORY_SCOPE, 'revoked@g.us', 'Descartar', Date.parse('2026-12-21T11:00:00Z'));

    // Suspended group defers without deleting; once active, dispatches due item and preserves future #2.
    clock.set('2026-12-21T12:05:00Z');
    wa.groups.set(groupId, null);
    store.invalidateActiveGroups(groupId);
    await engine.runMaintenance();
    assert.equal(store.listPendingSchedules(ADMIN_MEMORY_SCOPE).some((s) => s.id === 1), true);
    assert.equal(store.listPendingSchedules(ADMIN_MEMORY_SCOPE).some((s) => s.targetChatId === 'revoked@g.us'), false);

    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }]);
    await engine.runMaintenance();
    assert.equal(wa.sent.at(-1)?.chatId, groupId);
    assert.equal(wa.sent.at(-1)?.text, 'Segredo Agendado Operacoes');
    assert.deepEqual(store.listPendingSchedules(ADMIN_MEMORY_SCOPE).map((s) => s.id), [2]);
    assert.equal(sink.lines.join('\n').includes('Segredo Agendado Operacoes'), false);
  });
});
