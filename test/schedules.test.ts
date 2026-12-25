import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GenerateContentResponse } from '@google/genai';
import { GeminiLlmAdapter, type GeminiModelsClient } from '../src/ai/gemini.ts';
import { buildRespondUserPrompt } from '../src/ai/prompts.ts';
import type { RespondInput } from '../src/app/ports.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import { createLocalClock } from '../src/domain/local-clock.ts';
import { parseScheduleCommand, resolveScheduleSendAt } from '../src/domain/schedules.ts';
import { AUTH_JID, BOT_LID, createTestEngine, ICE_JID, makeDmMsg, makeGroupMsg } from './fakes.ts';

const ADMIN1 = AUTH_JID;
const ADMIN2 = '5511999993333@s.whatsapp.net';
const OTHER_AUTH = '5511999994444@s.whatsapp.net';
const UNAUTH = '5511900008888@s.whatsapp.net';
const G_BOTH = '1203630111@g.us';
const G_ADMIN_ONLY = '1203630222@g.us';
const G_ICE_ONLY = '1203630333@g.us';

function setupSchedules(opts: { initialIso?: string; logMessageContent?: boolean } = {}) {
  const ctx = createTestEngine({
    initialIso: opts.initialIso ?? '2026-12-25T20:00:00Z', // Fri 17:00 America/Sao_Paulo
    logMessageContent: opts.logMessageContent ?? false,
    groupId: G_BOTH,
    groupName: 'Porto',
    members: [{ jid: ADMIN1 }, { jid: ICE_JID }],
    env: {
      AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333,5511999994444',
      ICE_ID: '5511999992222',
      ADMIN_NUMBERS: '5511999991111,5511999993333',
      TIMEZONE: 'America/Sao_Paulo',
      DM_DEFAULT_LANG: 'pt',
    },
  });
  ctx.wa.groups.set(G_ADMIN_ONLY, [{ jid: ADMIN1 }]);
  ctx.wa.groupNames.set(G_ADMIN_ONLY, 'SoAdmin');
  ctx.wa.groups.set(G_ICE_ONLY, [{ jid: ICE_JID }]);
  ctx.wa.groupNames.set(G_ICE_ONLY, 'SoIce');
  return ctx;
}

describe('Scheduled messages (Admin & ICE DMs)', () => {
  it('parses /s & /sx commands, resolves explicit and next-business-opening times, and composes modular respond JSON schema', async () => {
    assert.deepEqual(parseScheduleCommand(' /S '), { kind: 'list' });
    assert.deepEqual(parseScheduleCommand('/sx 1'), { kind: 'cancel', ids: [1] });
    assert.deepEqual(parseScheduleCommand('/SX #1, #2, 1'), { kind: 'cancel', ids: [1, 2] });
    for (const bad of ['/sx', '/sx 0', '/sx abc', '/sx 1 abc']) {
      assert.deepEqual(parseScheduleCommand(bad), { kind: 'cancel', ids: [] }, bad);
    }
    for (const nonCmd of ['/s texto', '/status', '/sxy', 's']) {
      assert.equal(parseScheduleCommand(nonCmd), null, nonCmd);
    }

    const sp = createLocalClock('America/Sao_Paulo');
    const fri1700 = Date.parse('2026-12-25T20:00:00Z');
    const mon0730 = Date.parse('2026-12-28T10:30:00Z');
    const mon1100 = Date.parse('2026-12-28T14:00:00Z');

    const satExplicit = resolveScheduleSendAt('2026-12-26 19:30', fri1700, sp);
    assert.equal(satExplicit && sp.formatDateTime(satExplicit), '2026-12-26 19:30');
    assert.equal(resolveScheduleSendAt('2026-12-25 16:59', fri1700, sp), null);
    assert.equal(resolveScheduleSendAt('2026-02-31 10:00', fri1700, sp), null);
    assert.equal(resolveScheduleSendAt('amanhã', fri1700, sp), null);

    // Null sendAt always schedules for 09:00 of the next Mon–Fri opening.
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, fri1700, sp)!), '2026-12-28 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, mon0730, sp)!), '2026-12-28 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, mon1100, sp)!), '2026-12-29 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, Date.parse('2026-12-28T12:00:00Z'), sp)!), '2026-12-29 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt('2026-12-28 15:00', mon1100, sp)!), '2026-12-28 15:00');

    const seenConfigs: Array<Record<string, unknown>> = [];
    const client: GeminiModelsClient = {
      async generateContent(params) {
        seenConfigs.push((params.config ?? {}) as Record<string, unknown>);
        return {
          text: JSON.stringify({
            shouldConsolidate: false,
            reply: 'Agendado.',
            ...(seenConfigs.length === 2 ? { file: null } : {}),
            schedule: { targetChatId: G_BOTH, text: 'Bom dia, confirmar BL', sendAt: null },
          }),
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 40 },
        } as unknown as GenerateContentResponse;
      },
    };
    const adapter = new GeminiLlmAdapter({ client, timeZone: 'America/Sao_Paulo' });
    const baseInput: RespondInput = {
      chatId: ADMIN1, chatType: 'direct', chatName: 'Daniel', intent: 'ask', instruction: 'agende para o grupo Porto',
      responseLang: 'pt', requesterName: 'Daniel', targets: [], context: [],
      targetUnavailable: false, quotedFallbackText: null, checkMemory: true,
      currentTimeMs: fri1700,
      scheduleTargets: [
        { chatId: ADMIN1, type: 'direct', name: 'Daniel' },
        { chatId: G_BOTH, type: 'group', name: 'Porto' },
      ],
      model: GEMINI_MODEL, maxOutputTokens: 1024,
    };
    const promptText = buildRespondUserPrompt(baseInput, 'America/Sao_Paulo');
    assert.match(promptText, /current_local_time: 2026-12-25 17:00 \(Fri, America\/Sao_Paulo\)/);
    assert.match(promptText, /<SCHEDULE_TARGETS>\n5511999991111@s\.whatsapp\.net \| DM próprio \| Daniel\n1203630111@g\.us \| grupo \| Porto\n<\/SCHEDULE_TARGETS>/);

    const r1 = await adapter.respond(baseInput);
    assert.deepEqual(r1.scheduledMessage, { targetChatId: G_BOTH, text: 'Bom dia, confirmar BL', sendAt: null });
    assert.deepEqual((seenConfigs[0]?.['responseJsonSchema'] as { propertyOrdering?: string[] })?.propertyOrdering, [
      'shouldConsolidate', 'reply', 'schedule',
    ]);
    await adapter.respond({ ...baseInput, allowFile: true });
    assert.deepEqual((seenConfigs[1]?.['responseJsonSchema'] as { propertyOrdering?: string[] })?.propertyOrdering, [
      'shouldConsolidate', 'reply', 'file', 'schedule',
    ]);
  });

  it('creates schedules naturally in Admin/ICE DMs with target eligibility, safe fallback, and rollback atomicity', async () => {
    const { engine, wa, llm, clock } = setupSchedules();

    for (const [gid, name] of [[G_BOTH, 'Porto'], [G_ADMIN_ONLY, 'SoAdmin'], [G_ICE_ONLY, 'SoIce']] as const) {
      await engine.onMessage(makeGroupMsg(gid, { chatName: name, sender: { jid: gid === G_ICE_ONLY ? ICE_JID : ADMIN1 }, text: 'oi', timestamp: clock.now() }));
    }

    llm.onRespond = async (input) => {
      assert.deepEqual(input.scheduleTargets?.map((t) => t.chatId), [ADMIN1, G_BOTH]);
      return {
        text: 'Perfeito!', shouldConsolidate: false,
        scheduledMessage: { targetChatId: G_BOTH, text: 'Bom dia, confirmar embarque', sendAt: null },
        usage: { inputTokens: 100, outputTokens: 30 },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ADMIN1, { text: 'Manda pro grupo Porto em horário comercial', timestamp: clock.now() + 1000 }))).status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /#1.*2026-12-28 09:00.*Porto.*\/sx 1.*"Bom dia, confirmar embarque"/s);

    wa.audios.set('ice_sched_v', { bytes: Uint8Array.of(5, 6, 7), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: '明天上午十点在SoIce群提醒确认提单', lang: 'zh', usage: { inputTokens: 20, outputTokens: 10 } });
    llm.onRespond = async (input) => {
      assert.deepEqual(new Set(input.scheduleTargets?.map((t) => t.chatId)), new Set([ICE_JID, G_BOTH, G_ICE_ONLY]));
      return {
        text: '好的。', shouldConsolidate: false,
        scheduledMessage: { targetChatId: G_ICE_ONLY, text: '请确认提单', sendAt: '2026-12-26 10:00' },
        usage: { inputTokens: 100, outputTokens: 30 },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'audio', audio: { seconds: 4, mimeType: 'audio/ogg', mediaRef: 'ice_sched_v' }, timestamp: clock.now() + 2000 }))).status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /#1.*2026-12-26 10:00.*SoIce.*\/sx 1.*请确认提单/s);

    // Invalid/past time or ineligible target is safely ignored without failing the reply.
    llm.onRespond = async () => ({
      text: 'Não pude agendar.', shouldConsolidate: false,
      scheduledMessage: { targetChatId: G_BOTH, text: 'Passado', sendAt: '2026-12-20 09:00' },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    assert.equal((await engine.onMessage(makeDmMsg(ADMIN2, { text: 'Agende semana passada', timestamp: clock.now() + 3000 }))).status, 'replied');
    assert.equal(wa.sent.at(-1)!.text, 'Não pude agendar.');

    llm.onRespond = async () => ({
      text: 'Grupo indisponível.', shouldConsolidate: false,
      scheduledMessage: { targetChatId: G_ADMIN_ONLY, text: 'Bloqueado', sendAt: '2026-12-29 10:00' },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    assert.equal((await engine.onMessage(makeDmMsg(ADMIN1, { text: 'Agende no SoAdmin', timestamp: clock.now() + 4000 }))).status, 'replied');
    assert.equal(engine.schedules.listPending('admin').length, 1);

    // Atomicity: rollback when DM confirmation fails to send OR is denied mid-flight.
    llm.onRespond = async () => ({
      text: 'Agendado.', shouldConsolidate: false,
      scheduledMessage: { targetChatId: ADMIN1, text: 'Não deve persistir', sendAt: '2026-12-29 10:00' },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    wa.sendError = new Error('dm_confirm_send_failed');
    assert.equal((await engine.onMessage(makeDmMsg(ADMIN1, { text: 'Agende no privado', timestamp: clock.now() + 4200 }))).status, 'failed');
    wa.sendError = null;
    assert.equal(engine.schedules.listPending('admin').length, 1);

    llm.onRespond = async () => {
      wa.groups.set(G_BOTH, [{ jid: ADMIN1 }]);
      await engine.onParticipantsChanged(G_BOTH, { action: 'remove', participants: [{ jid: ICE_JID }] });
      return {
        text: 'Agendado.', shouldConsolidate: false,
        scheduledMessage: { targetChatId: ADMIN1, text: 'Não deve persistir negado', sendAt: '2026-12-29 11:00' },
        usage: { inputTokens: 80, outputTokens: 20 },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ADMIN1, { text: 'No grupo Porto falaram oi, me lembre no privado', timestamp: clock.now() + 4400 }))).status, 'denied');
    assert.equal(engine.schedules.listPending('admin').length, 1);
    wa.groups.set(G_BOTH, [{ jid: ADMIN1 }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(G_BOTH, { action: 'add', participants: [{ jid: ICE_JID }] });

    // Groups, forwarded DMs, and other authorized DMs never receive scheduleTargets.
    llm.onRespond = async (input) => {
      assert.equal(input.scheduleTargets, undefined);
      return { text: 'ok', shouldConsolidate: false, usage: { inputTokens: 50, outputTokens: 10 } };
    };
    await engine.onMessage(makeDmMsg(ADMIN1, { text: 'encaminhada', isForwarded: true, timestamp: clock.now() + 5000 }));
    await engine.onMessage(makeDmMsg(OTHER_AUTH, { text: 'agende amanhã', timestamp: clock.now() + 6000 }));
    await engine.onMessage(makeGroupMsg(G_BOTH, { sender: { jid: ADMIN1 }, text: '@ICEstente agende amanhã', mentions: [BOT_LID], timestamp: clock.now() + 7000 }));
    await engine.flushBatches();
  });

  it('handles 0-token /s and /sx outside message history/FTS5 with offline ignore, dedup, numbering reset, ICE zh fallback, and isolation', async () => {
    const { engine, db, budget, wa, llm, clock } = setupSchedules();

    assert.equal((await engine.onMessage(makeDmMsg(ADMIN1, { text: '/s', timestamp: clock.now() }))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /Nenhum agendamento pendente/i);
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: '/S', timestamp: clock.now() }))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /目前没有待发送的定时消息/);
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: '/sx', timestamp: clock.now() }))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /请提供有效的编号/);
    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/s', timestamp: clock.now() }));

    const insertSched = db.prepare(
      'INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertSched.run('admin', 1, ADMIN1, 'Lembrete A', Date.parse('2026-12-28T12:00:00Z'), clock.now());
    insertSched.run('admin', 2, ADMIN2, 'Lembrete B', Date.parse('2026-12-28T13:00:00Z'), clock.now());
    insertSched.run('admin', 3, ADMIN1, 'Lembrete C', Date.parse('2026-12-28T14:00:00Z'), clock.now());
    insertSched.run('ice:5511999992222', 1, ICE_JID, '提醒ICE', Date.parse('2026-12-28T12:00:00Z'), clock.now());

    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/s', timestamp: clock.now() + 1000 }));
    assert.match(wa.sent.at(-1)!.text, /#1 · 2026-12-28 09:00 · Seu privado — Lembrete A/);
    assert.match(wa.sent.at(-1)!.text, /#3 · 2026-12-28 11:00 · Seu privado — Lembrete C/);

    await engine.onMessage(makeDmMsg(ICE_JID, { text: '/sx 2 3', timestamp: clock.now() + 1500 }));
    assert.match(wa.sent.at(-1)!.text, /未找到定时消息 #2、#3/);

    const cancelMsg = makeDmMsg(ADMIN1, { messageId: 'dup_sx1', text: '/SX #1, #3, #9', timestamp: clock.now() + 2000 });
    assert.equal((await engine.onMessage(cancelMsg)).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /Agendamentos #1, #3 cancelados.*Não encontrado: #9/i);
    assert.deepEqual(await engine.onMessage(cancelMsg), { status: 'ignored', reason: 'duplicate' });

    const sentBeforeOffline = wa.sent.length;
    assert.deepEqual(await engine.onMessage(makeDmMsg(ADMIN1, { text: '/sx 2', offline: true, timestamp: clock.now() + 2500 })), { status: 'ignored', reason: 'offline_schedule_command' });
    assert.deepEqual(await engine.onMessage(makeDmMsg(ICE_JID, { text: '/s', offline: true, timestamp: clock.now() + 2600 })), { status: 'ignored', reason: 'offline_schedule_command' });
    assert.equal(wa.sent.length, sentBeforeOffline);

    await engine.onMessage(makeDmMsg(ADMIN2, { text: '/sx 2', timestamp: clock.now() + 3000 }));
    const reg = await engine.schedules.tryRegisterFromModel({
      owner: 'admin', chatId: ADMIN1,
      spec: { targetChatId: ADMIN1, text: 'Recomeçou em #1', sendAt: '2026-12-28 09:00' },
      eligibleTargets: [{ chatId: ADMIN1, type: 'direct', name: 'Daniel' }],
      lang: 'pt',
    });
    assert.ok(reg?.confirmation.includes('#1'));
    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/sx 1', timestamp: clock.now() + 3200 }));

    assert.equal((await engine.onMessage(makeDmMsg(UNAUTH, { text: '/s', timestamp: clock.now() + 3500 }))).status, 'ignored');
    await engine.memory.idle();
    for (const table of ['messages', 'message_fts', 'requests', 'memories']) {
      assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c, 0, table);
    }
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(budget.snapshot(clock.now()).monthSpentMicros, 0);
  });

  it('dispatches due schedules at 0 tokens with revalidation, defer/discard semantics, Monday compaction, shadow isolation, and log redaction', async () => {
    const secret = 'Envio_Agendado_Confidencial_7741';
    const { engine, db, store, wa, llm, clock, sink } = setupSchedules({ initialIso: '2026-12-28T11:30:00Z' });

    await engine.onMessage(makeGroupMsg(G_BOTH, { chatName: 'Porto', sender: { jid: ADMIN1 }, text: 'oi', timestamp: clock.now() }));
    await engine.onMessage(makeDmMsg(ADMIN1, { text: '/s', timestamp: clock.now() }));
    await engine.onMessage(makeDmMsg(ICE_JID, { text: '/s', timestamp: clock.now() }));

    const insertSched = db.prepare(
      'INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const mon0900 = Date.parse('2026-12-28T12:00:00Z');
    const tue1000 = Date.parse('2026-12-29T13:00:00Z');
    insertSched.run('admin', 1, G_BOTH, secret, mon0900, clock.now());
    insertSched.run('admin', 4, ADMIN1, 'Futuro DM', tue1000, clock.now());
    insertSched.run('admin', 7, G_BOTH, 'Futuro Grupo', tue1000, clock.now());
    insertSched.run('ice:5511999992222', 2, G_BOTH, 'ICE grupo', mon0900, clock.now());
    insertSched.run('ice:5511999992222', 5, ICE_JID, 'ICE futuro', tue1000, clock.now());

    const sentBefore = wa.sent.length;
    clock.set(mon0900);
    wa.connected = false;
    await engine.runMaintenance();
    assert.equal(wa.sent.length, sentBefore);

    wa.connected = true;
    wa.groups.set(G_BOTH, null);
    clock.advance(3 * 60_000);
    await engine.runMaintenance();
    assert.equal(store.getChat(G_BOTH)?.status, 'suspended');
    assert.equal(engine.schedules.listPending('admin').some((s) => s.text === secret), true);

    wa.groups.set(G_BOTH, [{ jid: ADMIN1 }, { jid: ICE_JID }]);
    wa.sendError = new Error('wa_transient_timeout');
    await engine.onReconnect();
    assert.equal(engine.schedules.listPending('admin').some((s) => s.text === secret), true);

    wa.sendError = null;
    await engine.runMaintenance();
    const dispatched = wa.sent.slice(sentBefore);
    assert.equal(dispatched.length, 2);
    assert.ok(dispatched.some((m) => m.chatId === G_BOTH && m.text === secret));
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM messages WHERE chat_id = ? AND is_bot = 1').get(G_BOTH) as { c: number }).c, 2);
    assert.deepEqual(engine.schedules.listPending('admin').map((s) => [s.id, s.text]), [[1, 'Futuro DM'], [2, 'Futuro Grupo']]);
    assert.deepEqual(engine.schedules.listPending('ice:5511999992222').map((s) => [s.id, s.text]), [[1, 'ICE futuro']]);

    wa.groups.set(G_BOTH, [{ jid: ADMIN1 }]);
    await engine.onParticipantsChanged(G_BOTH, { action: 'remove', participants: [{ jid: ICE_JID }] });
    clock.set(tue1000);
    const beforeTue = wa.sent.length;
    await engine.runMaintenance();
    assert.deepEqual(new Set(wa.sent.slice(beforeTue).map((m) => `${m.chatId}:${m.text}`)), new Set([`${ADMIN1}:Futuro DM`, `${ICE_JID}:ICE futuro`]));
    assert.equal(engine.schedules.listPending('admin').length, 0);
    assert.ok(sink.entries().some((e) => e.event === 'schedule.discarded' && e.reason === 'access_revoked'));
    assert.equal(sink.lines.join('\n').includes(secret), false);
    assert.equal(llm.respondCalls.length, 0);

    // Shadow mode suppresses history insert while clearing pending row; verbose log includes scheduleText.
    const verbose = setupSchedules({ initialIso: '2026-12-28T11:30:00Z', logMessageContent: true });
    await verbose.engine.onMessage(makeDmMsg(ADMIN1, { text: '/s', timestamp: verbose.clock.now() }));
    verbose.wa.sendMessage = async () => ({ waId: 'shadow_1', suppressed: true });
    verbose.db.prepare(
      'INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('admin', 1, ADMIN1, secret, mon0900, verbose.clock.now());
    verbose.clock.set(mon0900);
    await verbose.engine.runMaintenance();
    assert.equal(verbose.engine.schedules.listPending('admin').length, 0);
    assert.equal((verbose.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c, 0);
    assert.ok(verbose.sink.entries().some((e) => e.event === 'schedule.sent' && e.scheduleText === secret));
  });
});
