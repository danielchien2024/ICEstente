import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GenerateContentResponse } from '@google/genai';
import { GeminiLlmAdapter, type GeminiModelsClient } from '../src/ai/gemini.ts';
import { buildRespondUserPrompt } from '../src/ai/prompts.ts';
import { SinoBridgeEngine } from '../src/app/engine.ts';
import type { RespondInput } from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import { createLocalClock } from '../src/domain/local-clock.ts';
import { parseScheduleCommand, resolveScheduleSendAt } from '../src/domain/schedules.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock, FakeLlm, FakeLogSink, FakeWhatsApp, makeTestConfig } from './fakes.ts';

const ADMIN1 = '5511999991111@s.whatsapp.net';
const ADMIN2 = '5511999993333@s.whatsapp.net';
const ICE = '5511999992222@s.whatsapp.net';
const OTHER_AUTH = '5511999994444@s.whatsapp.net';
const UNAUTH = '5511900008888@s.whatsapp.net';
const G_BOTH = '1203630111@g.us';
const G_ADMIN_ONLY = '1203630222@g.us';
const G_ICE_ONLY = '1203630333@g.us';

function setupSchedules(opts: { initialIso?: string; logMessageContent?: boolean } = {}) {
  const clock = new FakeClock(opts.initialIso ?? '2026-12-25T20:00:00Z'); // Fri 17:00 America/Sao_Paulo
  const config = makeTestConfig({
    AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333,5511999994444',
    ICE_ID: '5511999992222',
    ADMIN_NUMBERS: '5511999991111,5511999993333',
    TIMEZONE: 'America/Sao_Paulo',
    DM_DEFAULT_LANG: 'pt',
  });
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const budget = new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const wa = new FakeWhatsApp();
  wa.groups.set(G_BOTH, [{ jid: ADMIN1 }, { jid: ICE }]);
  wa.groupNames.set(G_BOTH, 'Porto');
  wa.groups.set(G_ADMIN_ONLY, [{ jid: ADMIN1 }]);
  wa.groupNames.set(G_ADMIN_ONLY, 'SoAdmin');
  wa.groups.set(G_ICE_ONLY, [{ jid: ICE }]);
  wa.groupNames.set(G_ICE_ONLY, 'SoIce');
  const llm = new FakeLlm();
  const sink = new FakeLogSink({ clock, logMessageContent: opts.logMessageContent ?? false });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });
  return { engine, store, db, budget, wa, llm, clock, sink, config };
}

let seq = 1;
function dmMsg(
  chatId: string,
  text: string | undefined,
  ts: number,
  overrides: Partial<InboundMessage> = {},
): InboundMessage {
  return {
    chatId,
    chatType: 'direct',
    messageId: `sch_m_${seq++}`,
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

describe('Fatia 4 — Scheduled messages (Admin & ICE DMs)', () => {
  it('parses /s & /sx commands, resolves explicit and business-window local times, and composes modular respond JSON schema', async () => {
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
    const fri1700 = Date.parse('2026-12-25T20:00:00Z'); // Fri 17:00 SP (outside window)
    const mon0730 = Date.parse('2026-12-28T10:30:00Z'); // Mon 07:30 SP (before 09:00)
    const mon1100 = Date.parse('2026-12-28T14:00:00Z'); // Mon 11:00 SP (inside 09:00-16:00)

    // Explicit future time (even Saturday evening) honored verbatim; past/invalid rejected.
    const satExplicit = resolveScheduleSendAt('2026-12-26 19:30', fri1700, sp);
    assert.equal(satExplicit && sp.formatDateTime(satExplicit), '2026-12-26 19:30');
    assert.equal(resolveScheduleSendAt('2026-12-25 16:59', fri1700, sp), null);
    assert.equal(resolveScheduleSendAt('2026-02-31 10:00', fri1700, sp), null);
    assert.equal(resolveScheduleSendAt('amanhã', fri1700, sp), null);

    // Default when sendAt is null: always 09:00 of the next Mon–Fri opening (today 09:00 if weekday < 09:00; else next weekday 09:00, never now+1m).
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, fri1700, sp)!), '2026-12-28 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, mon0730, sp)!), '2026-12-28 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, mon1100, sp)!), '2026-12-29 09:00');
    assert.equal(sp.formatDateTime(resolveScheduleSendAt(null, Date.parse('2026-12-28T12:00:00Z'), sp)!), '2026-12-29 09:00'); // Mon 09:00 -> Tue 09:00
    assert.equal(sp.formatDateTime(resolveScheduleSendAt('2026-12-28 15:00', mon1100, sp)!), '2026-12-28 15:00'); // explicit later today honored

    // Modular schema composition in GeminiLlmAdapter: checkMemory + allowSchedule (+ allowFile).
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

  it('creates schedules naturally in Admin/ICE DMs (text & own voice) with strict target eligibility, safe invalid-time fallback, and guaranteed confirmation', async () => {
    const { engine, wa, llm, clock } = setupSchedules();

    // Activate all 3 groups so store tracks them; Admin only gets G_BOTH, ICE gets G_BOTH + G_ICE_ONLY.
    for (const [gid, name] of [[G_BOTH, 'Porto'], [G_ADMIN_ONLY, 'SoAdmin'], [G_ICE_ONLY, 'SoIce']] as const) {
      await engine.onMessage({
        chatId: gid, chatType: 'group', chatName: name, messageId: `init_${gid}`,
        sender: { jid: gid === G_ICE_ONLY ? ICE : ADMIN1 }, senderName: 'Daniel',
        timestamp: clock.now(), kind: 'text', text: 'oi', mentions: [], isForwarded: false, fromMe: false,
      });
    }

    // 1. Admin natural text schedules to G_BOTH (no exact time at Fri 17:00 -> Mon 09:00) and guarantees confirmation with #1, target, time, /sx 1, text.
    llm.onRespond = async (input) => {
      assert.deepEqual(input.scheduleTargets?.map((t) => t.chatId), [ADMIN1, G_BOTH], 'Admin targets must be own DM + Admin ∩ ICE groups only');
      return {
        text: 'Perfeito!',
        shouldConsolidate: false,
        scheduledMessage: { targetChatId: G_BOTH, text: 'Bom dia, confirmar embarque', sendAt: null },
        usage: { inputTokens: 100, outputTokens: 30 },
      };
    };
    const rAdmin = await engine.onMessage(dmMsg(ADMIN1, 'Manda pro grupo Porto em horário comercial: Bom dia, confirmar embarque', clock.now() + 1000));
    assert.equal(rAdmin.status, 'replied');
    const confirmText = wa.sent.at(-1)!.text;
    assert.match(confirmText, /#1.*2026-12-28 09:00.*Porto.*\/sx 1.*"Bom dia, confirmar embarque"/s);

    // 2. ICE own non-forwarded voice schedules to G_ICE_ONLY with explicit local time.
    wa.audios.set('ice_sched_v', { bytes: Uint8Array.of(5, 6, 7), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: '明天上午十点在SoIce群提醒确认提单', lang: 'zh', usage: { inputTokens: 20, outputTokens: 10 } });
    llm.onRespond = async (input) => {
      assert.deepEqual(new Set(input.scheduleTargets?.map((t) => t.chatId)), new Set([ICE, G_BOTH, G_ICE_ONLY]));
      return {
        text: '好的。',
        shouldConsolidate: false,
        scheduledMessage: { targetChatId: G_ICE_ONLY, text: '请确认提单', sendAt: '2026-12-26 10:00' },
        usage: { inputTokens: 100, outputTokens: 30 },
      };
    };
    const rIce = await engine.onMessage(
      dmMsg(ICE, undefined, clock.now() + 2000, {
        kind: 'audio',
        audio: { seconds: 4, mimeType: 'audio/ogg', mediaRef: 'ice_sched_v' },
      }),
    );
    assert.equal(rIce.status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /#1.*2026-12-26 10:00.*SoIce.*\/sx 1.*请确认提单/s);

    // 3. Invalid/past sendAt or ineligible target is safely ignored without failing the text reply.
    llm.onRespond = async () => ({
      text: 'Não pude agendar para esse horário.',
      shouldConsolidate: false,
      scheduledMessage: { targetChatId: G_BOTH, text: 'Passado', sendAt: '2026-12-20 09:00' },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    const rPast = await engine.onMessage(dmMsg(ADMIN2, 'Agende para semana passada', clock.now() + 3000));
    assert.equal(rPast.status, 'replied');
    assert.equal(wa.sent.at(-1)!.text, 'Não pude agendar para esse horário.');

    llm.onRespond = async () => ({
      text: 'Esse grupo não está disponível.',
      shouldConsolidate: false,
      scheduledMessage: { targetChatId: G_ADMIN_ONLY, text: 'Bloqueado', sendAt: '2026-12-29 10:00' },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    const rIneligible = await engine.onMessage(dmMsg(ADMIN1, 'Agende no SoAdmin', clock.now() + 4000));
    assert.equal(rIneligible.status, 'replied');
    assert.equal(engine.schedules.listPending('admin').length, 1);

    // 3b. Atomicity: if DM confirmation fails to send OR is denied by auth loss, the schedule is rolled back (never left pending).
    llm.onRespond = async () => ({
      text: 'Agendado.',
      shouldConsolidate: false,
      scheduledMessage: { targetChatId: ADMIN1, text: 'Não deve persistir em falha', sendAt: '2026-12-29 10:00' },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    wa.sendError = new Error('dm_confirm_send_failed');
    const rSendFail = await engine.onMessage(dmMsg(ADMIN1, 'Agende no meu privado', clock.now() + 4200));
    wa.sendError = null;
    assert.equal(rSendFail.status, 'failed');
    assert.equal(engine.schedules.listPending('admin').length, 1, 'failed DM confirmation must roll back created schedule');

    // Denied DM confirmation (e.g., source group loses Admin ∩ ICE mid-flight while target is own DM) also rolls back!
    llm.onRespond = async () => {
      wa.groups.set(G_BOTH, [{ jid: ADMIN1 }]);
      await engine.onParticipantsChanged(G_BOTH, { action: 'remove', participants: [{ jid: ICE }] });
      return {
        text: 'Agendado.',
        shouldConsolidate: false,
        scheduledMessage: { targetChatId: ADMIN1, text: 'Não deve persistir negado', sendAt: '2026-12-29 11:00' },
        usage: { inputTokens: 80, outputTokens: 20 },
      };
    };
    const rAuthLost = await engine.onMessage(dmMsg(ADMIN1, 'No grupo Porto falaram oi, me lembre no privado depois', clock.now() + 4400));
    wa.groups.set(G_BOTH, [{ jid: ADMIN1 }, { jid: ICE }]);
    await engine.onParticipantsChanged(G_BOTH, { action: 'add', participants: [{ jid: ICE }] });
    assert.equal(rAuthLost.status, 'denied');
    assert.equal(engine.schedules.listPending('admin').length, 1, 'denied DM confirmation must roll back created schedule');

    // 4. Groups, forwarded DM messages, and other authorized DMs never receive scheduleTargets.
    llm.onRespond = async (input) => {
      assert.equal(input.scheduleTargets, undefined);
      return { text: 'ok', shouldConsolidate: false, usage: { inputTokens: 50, outputTokens: 10 } };
    };
    await engine.onMessage(dmMsg(ADMIN1, 'encaminhada', clock.now() + 5000, { isForwarded: true }));
    await engine.onMessage(dmMsg(OTHER_AUTH, 'agende amanhã', clock.now() + 6000));
    await engine.onMessage({
      chatId: G_BOTH, chatType: 'group', chatName: 'Porto', messageId: 'grp_no_sched',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now() + 7000,
      kind: 'text', text: '@SinoBridge agende amanhã', mentions: ['999000111@lid'], isForwarded: false, fromMe: false,
    });
    await engine.flushBatches();
  });

  it('handles 0-token /s and /sx outside message history/FTS5 with offline ignore, dedup, numbering reset, ICE zh fallback, and Admin/ICE isolation', async () => {
    const { engine, db, budget, wa, llm, clock } = setupSchedules();

    // Empty /s: pt for Admin, zh fallback for ICE even with DM_DEFAULT_LANG=pt and no profile.
    assert.equal((await engine.onMessage(dmMsg(ADMIN1, '/s', clock.now()))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /Nenhum agendamento pendente/i);
    assert.equal((await engine.onMessage(dmMsg(ICE, '/S', clock.now()))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /目前没有待发送的定时消息/);
    assert.equal((await engine.onMessage(dmMsg(ICE, '/sx', clock.now()))).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /请提供有效的编号/);

    // Seed pending schedules directly via natural DM creation? Better: check zero-history on pure /s & /sx!
    // Seed chats + 3 Admin schedules & 1 ICE schedule via store/ScheduleService creation path without messages.
    engine.auth.checkDirectSender({ jid: ADMIN1 });
    engine.auth.checkDirectSender({ jid: ICE });
    await engine.onMessage(dmMsg(ADMIN2, '/s', clock.now())); // ensures ADMIN2 chat active too
    const insertSched = db.prepare(
      'INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertSched.run('admin', 1, ADMIN1, 'Lembrete A', Date.parse('2026-12-28T12:00:00Z'), clock.now());
    insertSched.run('admin', 2, ADMIN2, 'Lembrete B', Date.parse('2026-12-28T13:00:00Z'), clock.now());
    insertSched.run('admin', 3, ADMIN1, 'Lembrete C', Date.parse('2026-12-28T14:00:00Z'), clock.now());
    insertSched.run('ice:5511999992222', 1, ICE, '提醒ICE', Date.parse('2026-12-28T12:00:00Z'), clock.now());

    // Unified Admin lists all 3 from admin2; ICE sees only its own #1 and cannot cancel Admin's #2/#3.
    await engine.onMessage(dmMsg(ADMIN2, '/s', clock.now() + 1000));
    const listOut = wa.sent.at(-1)!.text;
    assert.match(listOut, /#1 · 2026-12-28 09:00 · Seu privado — Lembrete A/);
    assert.match(listOut, /#3 · 2026-12-28 11:00 · Seu privado — Lembrete C/);

    await engine.onMessage(dmMsg(ICE, '/sx 2 3', clock.now() + 1500));
    assert.match(wa.sent.at(-1)!.text, /未找到定时消息 #2、#3/);
    assert.equal(engine.schedules.listPending('admin').length, 3);

    // Multi-ID /sx with comma/# + partial missing + in-memory dedup by messageId.
    const cancelMsg = dmMsg(ADMIN1, '/SX #1, #3, #9', clock.now() + 2000, { messageId: 'dup_sx1' });
    assert.equal((await engine.onMessage(cancelMsg)).status, 'schedule_replied');
    assert.match(wa.sent.at(-1)!.text, /Agendamentos #1, #3 cancelados.*Não encontrado: #9/i);
    assert.deepEqual(await engine.onMessage(cancelMsg), { status: 'ignored', reason: 'duplicate' });

    // Offline /s and /sx in Admin/ICE DM are ignored immediately without executing, replying, or persisting.
    const sentBeforeOffline = wa.sent.length;
    assert.deepEqual(
      await engine.onMessage(dmMsg(ADMIN1, '/sx 2', clock.now() + 2500, { offline: true })),
      { status: 'ignored', reason: 'offline_schedule_command' },
    );
    assert.deepEqual(
      await engine.onMessage(dmMsg(ICE, '/s', clock.now() + 2600, { offline: true })),
      { status: 'ignored', reason: 'offline_schedule_command' },
    );
    assert.equal(wa.sent.length, sentBeforeOffline);
    assert.deepEqual(engine.schedules.listPending('admin').map((s) => s.id), [2]);

    // Cancel remaining #2 -> list empty -> next created restarts at #1 (and verify #ID numbering).
    await engine.onMessage(dmMsg(ADMIN2, '/sx 2', clock.now() + 3000));
    assert.deepEqual(engine.schedules.listPending('admin'), []);
    const reg = await engine.schedules.tryRegisterFromModel({
      owner: 'admin',
      chatId: ADMIN1,
      spec: { targetChatId: ADMIN1, text: 'Recomeçou em #1', sendAt: '2026-12-28 09:00' },
      eligibleTargets: [{ chatId: ADMIN1, type: 'direct', name: 'Daniel' }],
      lang: 'pt',
    });
    assert.ok(reg?.confirmation.includes('#1'));
    assert.deepEqual(engine.schedules.listPending('admin').map((s) => s.id), [1]);
    await engine.onMessage(dmMsg(ADMIN1, '/sx 1', clock.now() + 3200));

    // Strict zero-history & zero-cost checks across all /s and /sx traffic + unauthorized DM ignored.
    assert.equal((await engine.onMessage(dmMsg(UNAUTH, '/s', clock.now() + 3500))).status, 'ignored');
    await engine.memory.idle();
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM message_fts').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM requests').get() as { c: number }).c, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c, 0);
    assert.equal(llm.respondCalls.length, 0);
    assert.equal(budget.snapshot(clock.now()).monthSpentMicros, 0);
  });

  it('dispatches due schedules at 0 tokens with revalidation, defers on transient/suspended/disconnect, discards on revocation, compacts Monday >= 09:00, and redacts logs', async () => {
    const secret = 'Envio_Agendado_Confidencial_7741';
    const { engine, db, store, wa, llm, clock, sink } = setupSchedules({
      initialIso: '2026-12-28T11:30:00Z', // Mon 08:30 SP
      logMessageContent: false,
    });

    // Activate G_BOTH (Admin ∩ ICE) and Admin1/ICE DMs.
    await engine.onMessage({
      chatId: G_BOTH, chatType: 'group', chatName: 'Porto', messageId: 'init_both',
      sender: { jid: ADMIN1 }, senderName: 'Daniel', timestamp: clock.now(),
      kind: 'text', text: 'oi', mentions: [], isForwarded: false, fromMe: false,
    });
    await engine.onMessage(dmMsg(ADMIN1, '/s', clock.now()));
    await engine.onMessage(dmMsg(ICE, '/s', clock.now()));

    const insertSched = db.prepare(
      'INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const mon0900 = Date.parse('2026-12-28T12:00:00Z');
    const tue1000 = Date.parse('2026-12-29T13:00:00Z');
    // Admin has: #1 due Mon 09:00 to G_BOTH, #4 future Tue 10:00 to ADMIN1, #7 future Tue 10:00 to G_BOTH (gapped IDs for Monday compaction!).
    insertSched.run('admin', 1, G_BOTH, secret, mon0900, clock.now());
    insertSched.run('admin', 4, ADMIN1, 'Futuro DM', tue1000, clock.now());
    insertSched.run('admin', 7, G_BOTH, 'Futuro Grupo', tue1000, clock.now());
    // ICE has: #2 due Mon 09:00 to G_BOTH (will be revoked when ICE leaves before retry!), #5 future to ICE DM.
    insertSched.run('ice:5511999992222', 2, G_BOTH, 'ICE grupo', mon0900, clock.now());
    insertSched.run('ice:5511999992222', 5, ICE, 'ICE futuro', tue1000, clock.now());

    const sentBefore = wa.sent.length;

    // 1. Disconnected at Mon 09:00 -> defers everything (no send, no delete, no compaction).
    clock.set(mon0900);
    wa.connected = false;
    await engine.runMaintenance();
    assert.equal(wa.sent.length, sentBefore);
    assert.deepEqual(engine.schedules.listPending('admin').map((s) => s.id), [1, 4, 7]);

    // 2. Metadata unavailable (group suspended) -> defers G_BOTH due items without discarding!
    wa.connected = true;
    wa.groups.set(G_BOTH, null);
    clock.advance(3 * 60_000); // expire 2-min group eval TTL so checkGroupForMessage refreshes metadata
    await engine.runMaintenance();
    assert.equal(wa.sent.length, sentBefore);
    assert.equal(store.getChat(G_BOTH)?.status, 'suspended');
    assert.equal(engine.schedules.listPending('admin').some((s) => s.text === secret), true, 'suspended group must defer, not discard');

    // 3. Transient send error -> defers cleanly without deleting!
    wa.groups.set(G_BOTH, [{ jid: ADMIN1 }, { jid: ICE }]);
    wa.sendError = new Error('wa_transient_timeout');
    await engine.onReconnect();
    assert.equal(engine.schedules.listPending('admin').some((s) => s.text === secret), true, 'transient send failure must keep schedule pending');

    // 4. Send succeeds -> sends Admin's #1 and ICE's #2 to G_BOTH, persists bot messages in G_BOTH history, deletes both, and leaves remaining compacted!
    wa.sendError = null;
    await engine.runMaintenance();
    const dispatched = wa.sent.slice(sentBefore);
    assert.equal(dispatched.length, 2);
    assert.ok(dispatched.some((m) => m.chatId === G_BOTH && m.text === secret));
    assert.ok(dispatched.some((m) => m.chatId === G_BOTH && m.text === 'ICE grupo'));
    // Persisted as bot messages in target chat history (non-shadow).
    const botMsgs = db.prepare('SELECT text FROM messages WHERE chat_id = ? AND is_bot = 1').all(G_BOTH) as Array<{ text: string }>;
    assert.equal(botMsgs.some((m) => m.text === secret), true);
    // Remaining pending items were compacted to #1..#N on Monday >= 09:00 (once per Monday).
    assert.deepEqual(engine.schedules.listPending('admin').map((s) => [s.id, s.text]), [[1, 'Futuro DM'], [2, 'Futuro Grupo']]);
    assert.deepEqual(engine.schedules.listPending('ice:5511999992222').map((s) => [s.id, s.text]), [[1, 'ICE futuro']]);

    // 5. Confirmed revocation (ICE removed from G_BOTH -> Admin loses Admin ∩ ICE): due group item discarded without sending, own DM item still sends!
    wa.groups.set(G_BOTH, [{ jid: ADMIN1 }]);
    await engine.onParticipantsChanged(G_BOTH, { action: 'remove', participants: [{ jid: ICE }] });
    clock.set(tue1000);
    const beforeTue = wa.sent.length;
    await engine.runMaintenance();
    const tueSent = wa.sent.slice(beforeTue);
    assert.deepEqual(new Set(tueSent.map((m) => `${m.chatId}:${m.text}`)), new Set([`${ADMIN1}:Futuro DM`, `${ICE}:ICE futuro`]));
    assert.equal(engine.schedules.listPending('admin').length, 0, 'revoked group schedule must be discarded');
    assert.equal(engine.schedules.listPending('ice:5511999992222').length, 0);
    assert.ok(sink.entries().some((e) => e.event === 'schedule.discarded' && e.reason === 'access_revoked'));

    // 6. Default logs never leak scheduled message text; 0 LLM calls during all dispatches.
    assert.equal(sink.lines.join('\n').includes(secret), false);
    assert.equal(llm.respondCalls.length, 0);

    // Verbose logging includes scheduleText when LOG_MESSAGE_CONTENT=true; shadow mode suppresses send/history and still clears pending row.
    const verbose = setupSchedules({ initialIso: '2026-12-28T11:30:00Z', logMessageContent: true });
    await verbose.engine.onMessage(dmMsg(ADMIN1, '/s', verbose.clock.now()));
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
