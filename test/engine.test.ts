import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ICEstenteEngine } from '../src/app/engine.ts';
import { LlmError } from '../src/app/ports.ts';
import { Transcriber } from '../src/app/transcriber.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import { normalizeFeedbackEmoji } from '../src/domain/interaction.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import {
  AUTH_JID,
  BOT_JID,
  BOT_LID,
  createTestEngine,
  FRIEND_JID,
  ICE_JID,
  makeDmMsg,
  makeGroupMsg,
  makeTestConfig,
} from './fakes.ts';

describe('ICEstenteEngine (offline end-to-end)', () => {
  it('silently stores group messages without leaking content to logs and explains on lone mention', async () => {
    const { engine, wa, llm, sink, groupId } = createTestEngine();

    const r1 = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g1', text: '这个事儿差不多就行，别太较真' }));
    assert.equal(r1.status, 'stored_silent');
    assert.equal(wa.sent.length, 0);
    assert.equal(llm.respondCalls.length, 0);

    const r2 = await engine.onMessage(
      makeGroupMsg(groupId, { messageId: 'g2', sender: { jid: AUTH_JID }, senderName: 'Daniel', text: '@ICEstente', mentions: [BOT_LID] }),
    );
    assert.equal(r2.status, 'replied');
    if (r2.status === 'replied') {
      assert.equal(r2.responseLang, 'pt');
      assert.ok(r2.sources.length >= 1);
    }
    assert.equal(llm.respondCalls.length, 1);
    assert.equal(llm.respondCalls[0]?.intent, 'explain');
    assert.equal(llm.respondCalls[0]?.targets[0]?.waId, 'g1');

    const allLogs = sink.lines.join('\n');
    assert.equal(allLogs.includes('差不多'), false);
    assert.equal(allLogs.includes('Resposta simulada'), false);
  });

  it('transcribes passive audio once, deduplicates concurrent demand, reuses at 0 tokens, and skips inactive groups', async () => {
    const { engine, wa, llm, store, groupId } = createTestEngine();
    wa.audios.set('audio_ref_1', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });

    let releaseTranscribe!: () => void;
    const started = new Promise<void>((res) => {
      llm.onTranscribe = async () => {
        res();
        await new Promise<void>((r) => { releaseTranscribe = r; });
        return { text: '明天上午十点在公司楼下见', lang: 'zh', usage: { inputTokens: 500, audioInputTokens: 400, outputTokens: 50 } };
      };
    });

    assert.equal(
      (await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a1', kind: 'audio', audio: { seconds: 15, mimeType: 'audio/ogg', mediaRef: 'audio_ref_1' } }))).status,
      'stored_silent',
    );

    const drainPromise = engine.drainTranscriptions();
    await started;

    const reqPromise = engine.onMessage(
      makeGroupMsg(groupId, { messageId: 'q_tr', sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'a1' } }),
    );

    releaseTranscribe();
    const [drained, trReply] = await Promise.all([drainPromise, reqPromise]);

    assert.equal(drained, 1);
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(llm.respondCalls[0]?.targets[0]?.transcript, '明天上午十点在公司楼下见');
    assert.equal(trReply.status, 'replied');
    assert.equal(store.getMessageByWaId(groupId, 'a1')?.mediaRef, null);

    const askReply = await engine.onMessage(
      makeGroupMsg(groupId, { messageId: 'ask_audio', sender: { jid: AUTH_JID }, text: '@ICEstente onde combinamos amanhã?', mentions: [BOT_JID] }),
    );
    assert.equal(askReply.status, 'replied');
    assert.equal(llm.transcribeCalls.length, 1);
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'a1'));

    wa.audios.set('audio_ref_2', { bytes: new Uint8Array([4, 5]), mimeType: 'audio/ogg' });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a2', kind: 'audio', audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'audio_ref_2' } }));
    wa.groups.set(groupId, [{ jid: FRIEND_JID }]);
    await engine.onParticipantsChanged(groupId);
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(llm.transcribeCalls.length, 1);
  });

  it('continues conversation on reply to bot with prior sources and handles unavailable quoted targets', async () => {
    const { engine, llm, groupId } = createTestEngine();

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'src1', text: '货下周三发，运费800美元' }));
    const first = await engine.onMessage(
      makeGroupMsg(groupId, { messageId: 'm_ask1', sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'src1' } }),
    );
    assert.equal(first.status, 'replied');
    const botWaId = first.status === 'replied' ? first.responseWaId : '';

    const second = await engine.onMessage(
      makeGroupMsg(groupId, { messageId: 'm_cont', sender: { jid: AUTH_JID }, text: 'esse frete é aéreo ou marítimo?', quoted: { messageId: botWaId, sender: { jid: BOT_LID } } }),
    );
    assert.equal(second.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'continue');
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'src1'));

    await engine.onMessage(
      makeGroupMsg(groupId, { messageId: 'm_old_quote', sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'before_bot_joined', text: 'trecho antigo' } }),
    );
    assert.equal(llm.respondCalls.at(-1)?.targetUnavailable, true);
    assert.equal(llm.respondCalls.at(-1)?.quotedFallbackText, 'trecho antigo');
  });

  it('handles authorized DM forwards/audios in pt-BR, ignores unauthorized DMs, and rejects calls safely', async () => {
    const { engine, wa, llm, store } = createTestEngine();
    wa.audios.set('dm_audio_1', { bytes: new Uint8Array([9, 8, 7]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: '你那边方便的话下午给我回个电话', lang: 'zh', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 } });

    const unauth = await engine.onMessage(makeDmMsg('5511777770000@s.whatsapp.net', { messageId: 'dm_bad', text: 'oi' }));
    assert.equal(unauth.status, 'ignored');
    assert.equal(store.getMessageByWaId('5511777770000@s.whatsapp.net', 'dm_bad'), null);
    assert.equal(wa.sent.length, 0);

    const dmAudio = await engine.onMessage(
      makeDmMsg(AUTH_JID, { messageId: 'dm_ok_1', kind: 'audio', audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'dm_audio_1' }, isForwarded: true }),
    );
    assert.equal(dmAudio.status, 'replied');
    if (dmAudio.status === 'replied') assert.equal(dmAudio.responseLang, 'pt');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'explain');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.transcript, '你那边方便的话下午给我回个电话');

    assert.equal(await engine.onCall({ callId: 'c1', from: { jid: '5511777770000@s.whatsapp.net' }, chatId: '5511777770000@s.whatsapp.net', isGroup: false, isVideo: false }), true);
    assert.equal(await engine.onCall({ callId: 'c2', from: { jid: '5511777770000@s.whatsapp.net' }, chatId: '1203630100@g.us', isGroup: true, isVideo: true }), true);
    assert.equal(wa.rejectedCalls.length, 2);
    wa.rejectCallResult = 'throw';
    assert.equal(await engine.onCall({ callId: 'c3', from: { jid: '5511777770000@s.whatsapp.net' }, chatId: '1203630100@g.us', isGroup: true, isVideo: true }), false);
  });

  it('allows rapid requests without rate drops, retries 429, enforces monthly budget, and skips oversized audio/unauthorized groups', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { MONTHLY_BUDGET_USD: '10', AUDIO_MAX_SECONDS: '60' } });

    const rapid1 = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'rapid_1', sender: { jid: ICE_JID }, text: '@ICEstente primeira pergunta' }));
    const rapid2 = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'rapid_2', sender: { jid: ICE_JID }, text: '@ICEstente segunda pergunta' }));
    assert.equal(rapid1.status, 'replied');
    assert.equal(rapid2.status, 'replied');

    // Oversized audio is skipped without downloading; asking about it replies at 0 tokens.
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'big_a', kind: 'audio', audio: { seconds: 90, mimeType: 'audio/ogg', mediaRef: 'ref_big' } }));
    assert.equal(store.getMessageByWaId(groupId, 'big_a')?.transcriptStatus, 'skipped');
    assert.equal(store.getMessageByWaId(groupId, 'big_a')?.mediaRef, null);
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(wa.downloadCalls, 0);
    const askBig = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'ask_big', sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'big_a' } }));
    assert.equal(askBig.status, 'replied');
    assert.ok(wa.sent.at(-1)?.text.includes('duração máxima'));

    // Unauthorized group is ignored without storage.
    const badGroup = '1203639999@g.us';
    wa.groups.set(badGroup, [{ jid: '5511777770000@s.whatsapp.net' }]);
    assert.equal((await engine.onMessage(makeGroupMsg(badGroup, { messageId: 'bad_m1', text: 'segredo' }))).status, 'ignored');
    assert.equal(store.getMessageByWaId(badGroup, 'bad_m1'), null);

    // Retryable non-billed 429 retries and succeeds; crossing monthly cap denies the next request.
    let attempts = 0;
    llm.onRespond = async () => {
      attempts++;
      if (attempts === 1) throw new LlmError('rate_limited', { retryable: true, possiblyBilled: false });
      return { text: 'Explicação pronta', usage: { inputTokens: 2_000, outputTokens: 2_000_000 } };
    };
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { messageId: 'retry_1', sender: { jid: ICE_JID }, text: '@ICEstente explica isso' }))).status, 'replied');
    assert.equal(attempts, 2);

    const rCap = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'cap_1', sender: { jid: ICE_JID }, timestamp: clock.now(), text: '@ICEstente terceira coisa' }));
    assert.equal(rCap.status, 'denied');
    if (rCap.status === 'denied') assert.equal(rCap.reason, 'monthly_limit');

    // Ambiguous timeout settles reserved spend conservatively; disk DB persists memory across reopen.
    const s2 = createTestEngine();
    s2.llm.onRespond = async () => { throw new LlmError('timeout', { retryable: true, possiblyBilled: true }); };
    const rTimeout = await s2.engine.onMessage(makeGroupMsg(s2.groupId, { messageId: 'timeout_1', sender: { jid: AUTH_JID }, text: '@ICEstente explica' }));
    assert.equal(rTimeout.status, 'failed');
    if (rTimeout.status === 'failed') assert.ok((s2.store.getRequest(rTimeout.requestId)?.costMicros ?? 0) > 0);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icestente-test-'));
    const dbFile = path.join(tmpDir, 'icestente.db');
    try {
      const db1 = openDatabase(dbFile);
      const st1 = new Store(db1);
      st1.ensureChat('g_disk@g.us', 'group', 'Disk Test', 1000);
      st1.insertMessage({
        chatId: 'g_disk@g.us', waId: 'd1', senderId: 'u1', senderName: 'Ana', timestamp: 1000, kind: 'text',
        text: '发票已经开好了', lang: 'zh', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
        audioSeconds: null, mediaRef: null, transcriptStatus: 'none',
      }, 1000);
      st1.activateMemory('g_disk@g.us', 'g_disk@g.us', 10, []);
      db1.close();

      const db2 = openDatabase(dbFile);
      const st2 = new Store(db2);
      const pending = st2.memory('g_disk@g.us')!;
      const delta = st2.memoryDelta('g_disk@g.us', pending.cursor, pending.wanted, 10);
      st2.saveMemory('g_disk@g.us', pending.cursor, pending.wanted, [{ text: 'Fatura emitida', sources: [delta[0]!.message.id] }]);
      db2.close();

      const db3 = openDatabase(dbFile);
      const persisted = new Store(db3);
      assert.deepEqual(persisted.pendingMemories(), []);
      assert.equal(persisted.memory('g_disk@g.us')!.notes[0]?.text, 'Fatura emitida');
      db3.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents forwarded messages from skewing profile, dedups audio by hash, and passes recent multi-sender context on unquoted lone mentions', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { HISTORY_WINDOW_MESSAGES: '4' } });
    const sameBytes = new Uint8Array([42, 43, 44, 45]);
    wa.audios.set('hash_ref_1', { bytes: sameBytes, mimeType: 'audio/ogg' });
    wa.audios.set('hash_ref_2', { bytes: sameBytes, mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: '明天下午三点开会', lang: 'zh', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 } });

    await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'fwd_zh_text', timestamp: clock.now(), text: '这个合同明天一定要签完', isForwarded: true }));
    await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'fwd_zh_audio', timestamp: clock.now(), kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'hash_ref_1' }, isForwarded: true }));
    assert.equal(store.getProfile(AUTH_JID), null);
    assert.equal(llm.transcribeCalls.length, 1);

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_dup_audio', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'hash_ref_2' }, isForwarded: true }));
    assert.equal(await engine.drainTranscriptions(), 1);
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(store.getMessageByWaId(groupId, 'g_dup_audio')?.transcript, '明天下午三点开会');

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'amb_1', timestamp: clock.now(), text: '你觉得这个方案怎么样？' }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'amb_2', sender: { jid: ICE_JID, phone: '5511999992222' }, senderName: 'Carla', timestamp: clock.now() + 10_000, text: 'Acho melhor esperar até sexta.' }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'amb_mention', sender: { jid: AUTH_JID, phone: '5511999991111' }, senderName: 'Daniel', timestamp: clock.now() + 20_000, text: '@ICEstente', mentions: [BOT_LID] }));
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'amb_1'));
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.waId === 'amb_2'));
  });

  it('retries truncated Gemini responses with doubled maxOutputTokens and appends notice if still truncated', async () => {
    const { engine, wa, llm, store, groupId } = createTestEngine();

    let call = 0;
    const seenCaps: number[] = [];
    llm.onRespond = async (input) => {
      call++;
      seenCaps.push(input.maxOutputTokens);
      if (call === 1) return { text: 'Trecho cortado...', truncated: true, usage: { inputTokens: 300, outputTokens: 2048 } };
      return { text: 'Resposta completa após retry.', truncated: false, usage: { inputTokens: 300, outputTokens: 600 } };
    };
    const r1 = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'tr_ok', sender: { jid: AUTH_JID }, text: '@ICEstente explique tudo' }));
    assert.equal(r1.status, 'replied');
    assert.deepEqual(seenCaps, [2048, 4096]);
    assert.equal(wa.sent.at(-1)?.text, 'Resposta completa após retry.');

    llm.onRespond = async () => ({ text: 'Parcial ainda...', truncated: true, usage: { inputTokens: 300, outputTokens: 4096 } });
    const r2 = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'tr_warn', sender: { jid: AUTH_JID }, text: '@ICEstente resuma tudo' }));
    assert.equal(r2.status, 'replied');
    assert.ok(wa.sent.at(-1)?.text.includes('limite de tamanho'));
    if (r2.status === 'replied') assert.equal(store.getRequest(r2.requestId)?.statusReason, 'truncated');
  });

  it('batches simultaneous DM forwards into one call while keeping independent requests, chats and group silence separate', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { FORWARD_BATCH_WINDOW_MS: '40' } });

    wa.audios.set('dm_aud_1', { bytes: new Uint8Array([11, 12]), mimeType: 'audio/ogg' });
    wa.audios.set('dm_aud_2', { bytes: new Uint8Array([13, 14]), mimeType: 'audio/ogg' });
    let trSeq = 0;
    llm.onTranscribe = async () => ({
      text: ++trSeq === 1 ? '运费涨了200美元' : '周五前要确认提单',
      lang: 'zh',
      usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 30 },
    });

    const fwd = (chatId: string, id: string, overrides: Partial<InboundMessage>) =>
      makeDmMsg(chatId, { messageId: id, timestamp: clock.now(), isForwarded: true, ...overrides });

    assert.equal((await engine.onMessage(fwd(AUTH_JID, 'b1', { text: '这个柜子海关抽检了' }))).status, 'batched');
    assert.equal((await engine.onMessage(fwd(AUTH_JID, 'b2', { kind: 'audio', audio: { seconds: 9, mimeType: 'audio/ogg', mediaRef: 'dm_aud_1' } }))).status, 'batched');
    assert.equal((await engine.onMessage(fwd(AUTH_JID, 'b3', { text: '需要补充发票和装箱单' }))).status, 'batched');
    assert.equal((await engine.onMessage(fwd(AUTH_JID, 'b4', { kind: 'audio', audio: { seconds: 7, mimeType: 'audio/ogg', mediaRef: 'dm_aud_2' } }))).status, 'batched');
    assert.equal((await engine.onMessage(fwd(ICE_JID, 'other_dm', { text: '单独的私聊消息' }))).status, 'batched');
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_silent', text: '群里普通消息', isForwarded: true }))).status, 'stored_silent');

    await new Promise((r) => setTimeout(r, 90));
    await engine.flushBatches();

    assert.equal(llm.transcribeCalls.length, 2);
    assert.equal(llm.respondCalls.length, 2);
    const dm1Call = llm.respondCalls.find((c) => c.chatId === AUTH_JID)!;
    const dm2Call = llm.respondCalls.find((c) => c.chatId === ICE_JID)!;
    assert.equal(dm1Call.intent, 'explain');
    assert.equal(dm1Call.targets.length, 4);
    assert.equal(dm1Call.responseLang, 'pt');
    assert.equal(dm2Call.intent, 'translate');
    assert.equal(dm2Call.targets[0]?.waId, 'other_dm');
    assert.equal(store.getProfile(AUTH_JID)?.zh ?? 0, 0);
    assert.equal(wa.sent.some((s) => s.chatId === groupId), false);

    assert.equal((await engine.onMessage(fwd(AUTH_JID, 'f1', { text: '合同价格改为12万人民币' }))).status, 'batched');
    assert.equal((await engine.onMessage(fwd(AUTH_JID, 'f2', { text: '付款条件30%定金' }))).status, 'batched');
    const independent = await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'indep_ask', timestamp: clock.now(), text: 'Bom dia, tudo certo?' }));
    assert.equal(independent.status, 'replied');
    assert.equal(llm.respondCalls.at(-2)!.targets.length, 2);
    assert.equal(llm.respondCalls.at(-1)!.intent, 'ask');
    assert.equal(llm.respondCalls.at(-1)!.targets.length, 0);
  });

  it('aborts in-flight group requests on revocation, serializes same-chat FIFO, and enforces centralized auth across retries/notices/send errors', async () => {
    // 1. Mid-flight revocation & FIFO serialization.
    const s1 = createTestEngine();
    let releaseLlm!: () => void;
    const llmStarted = new Promise<void>((res) => {
      s1.llm.onRespond = async () => {
        res();
        await new Promise<void>((r) => { releaseLlm = r; });
        return { text: 'Bloqueada', usage: { inputTokens: 300, outputTokens: 50 } };
      };
    });
    const inflightReq = s1.engine.onMessage(makeGroupMsg(s1.groupId, { messageId: 'inflight_1', text: '@ICEstente explica' }));
    await llmStarted;
    s1.wa.groups.set(s1.groupId, [{ jid: BOT_JID }, { jid: FRIEND_JID }]);
    await s1.engine.onParticipantsChanged(s1.groupId, { action: 'remove', participants: [{ jid: AUTH_JID, phone: '5511999991111' }] });
    releaseLlm();
    const revOutcome = await inflightReq;
    assert.equal(revOutcome.status, 'denied');
    if (revOutcome.status === 'denied') assert.equal(revOutcome.reason, 'group_unauthorized');
    assert.equal(s1.wa.sent.length, 0);

    s1.wa.groups.set(s1.groupId, [{ jid: BOT_JID, phone: '5511900000000' }, { jid: AUTH_JID, phone: '5511999991111' }, { jid: FRIEND_JID, phone: '8613800138000' }]);
    await s1.engine.onParticipantsChanged(s1.groupId, { action: 'add', participants: [{ jid: AUTH_JID, phone: '5511999991111' }] });

    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    s1.llm.onRespond = async (input) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      order.push(input.instruction);
      active--;
      return { text: `ok:${input.instruction}`, usage: { inputTokens: 200, outputTokens: 20 } };
    };
    const burst = await Promise.all([
      s1.engine.onMessage(makeGroupMsg(s1.groupId, { messageId: 'c1', text: '@ICEstente q1', timestamp: s1.clock.now() })),
      s1.engine.onMessage(makeGroupMsg(s1.groupId, { messageId: 'c2', text: '@ICEstente q2', timestamp: s1.clock.now() })),
      s1.engine.onMessage(makeGroupMsg(s1.groupId, { messageId: 'c3', text: '@ICEstente q3', timestamp: s1.clock.now() })),
      s1.engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'd1', text: 'pergunta dm 1', timestamp: s1.clock.now() })),
    ]);
    assert.equal(burst.every((r) => r.status === 'replied'), true);
    assert.deepEqual(order.filter((x) => x.startsWith('q')), ['q1', 'q2', 'q3']);
    assert.ok(maxActive <= 3);

    // 2. Revocation during truncation retry & disconnect during retryable error must block attempt 2 & errorReply.
    const s2 = createTestEngine();
    s2.llm.onRespond = async () => {
      s2.wa.groups.set(s2.groupId, [{ jid: BOT_JID }, { jid: FRIEND_JID }]);
      await s2.engine.onParticipantsChanged(s2.groupId, { action: 'remove', participants: [{ jid: AUTH_JID, phone: '5511999991111' }] });
      return { text: 'Cortado...', truncated: true, usage: { inputTokens: 100, outputTokens: 1024 } };
    };
    assert.equal((await s2.engine.onMessage(makeGroupMsg(s2.groupId, { messageId: 'ask_trunc', text: '@ICEstente resume', mentions: [BOT_LID] }))).status, 'denied');
    assert.equal(s2.llm.respondCalls.length, 1);

    s2.wa.groups.set(s2.groupId, [{ jid: BOT_JID }, { jid: AUTH_JID, phone: '5511999991111' }, { jid: FRIEND_JID }]);
    await s2.engine.onParticipantsChanged(s2.groupId, { action: 'add', participants: [{ jid: AUTH_JID, phone: '5511999991111' }] });
    s2.llm.onRespond = async () => {
      s2.wa.connected = false;
      s2.engine.onDisconnect();
      throw new LlmError('transient 503', { retryable: true, possiblyBilled: false });
    };
    const discErr = await s2.engine.onMessage(makeGroupMsg(s2.groupId, { messageId: 'ask_err', text: '@ICEstente tenta', mentions: [BOT_LID] }));
    assert.equal(discErr.status, 'denied');
    if (discErr.status === 'denied') assert.equal(discErr.reason, 'disconnected');
    assert.equal(s2.llm.respondCalls.length, 2);
    assert.equal(s2.wa.sent.length, 0);

    // 3. Budget notice does not burn its kv flag on send failure and does not spam once sent.
    const s3 = createTestEngine({ env: { MONTHLY_BUDGET_USD: '10' } });
    const rCap = s3.budget.reserve({ task: 'respond', model: GEMINI_MODEL, passive: false, estimate: { inputTokens: 100_000, outputTokens: 0 }, now: s3.clock.now() });
    if (rCap.ok) s3.budget.settle(rCap.id, GEMINI_MODEL, { inputTokens: 20_000_000, outputTokens: 0 }, s3.clock.now());
    s3.wa.sendError = new Error('transient_send_error');
    assert.equal((await s3.engine.onMessage(makeGroupMsg(s3.groupId, { messageId: 'cap_q0', text: '@ICEstente explica', mentions: [BOT_LID] }))).status, 'denied');
    assert.equal(s3.wa.sent.length, 0);
    s3.wa.sendError = null;
    assert.equal((await s3.engine.onMessage(makeGroupMsg(s3.groupId, { messageId: 'cap_q1', text: '@ICEstente de novo', mentions: [BOT_LID] }))).status, 'denied');
    assert.equal((await s3.engine.onMessage(makeGroupMsg(s3.groupId, { messageId: 'cap_q2', text: '@ICEstente terceira', mentions: [BOT_LID] }))).status, 'denied');
    assert.equal(s3.wa.sent.length, 1);

    // 4. Transport send failure never retries LLM or double-counts cost.
    const s4 = createTestEngine();
    s4.wa.sendError = new Error('socket closed mid-send');
    const rSendFail = await s4.engine.onMessage(makeGroupMsg(s4.groupId, { messageId: 'send_fail_1', text: '@ICEstente explica', mentions: [BOT_LID] }));
    assert.equal(rSendFail.status, 'failed');
    if (rSendFail.status === 'failed') {
      assert.equal(rSendFail.reason, 'send_failed');
      assert.ok((s4.store.getRequest(rSendFail.requestId)?.costMicros ?? 0) > 0);
    }
    assert.equal(s4.llm.respondCalls.length, 1);
  });

  it('recovers audio after 503 with backoff, exhausts after 2 delayed retries, and terminates missing metadata', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = createTestEngine();
    wa.audios.set('ref_503', { bytes: new Uint8Array([20, 21]), mimeType: 'audio/ogg' });
    wa.audios.set('ref_fail', { bytes: new Uint8Array([42]), mimeType: 'audio/ogg' });

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a20', kind: 'audio', audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'ref_503' } }));

    let outage = true;
    llm.onTranscribe = async () => {
      if (outage) throw new LlmError('Gemini server error (503)', { retryable: true, possiblyBilled: true });
      return { text: 'Áudio recuperado após 503', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 250, outputTokens: 25 } };
    };

    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.transcriptAttempts, 1);

    clock.advance(10_000);
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(llm.transcribeCalls.length, 1);

    clock.advance(25_000);
    outage = false;
    assert.equal(await engine.drainTranscriptions(), 1);
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.transcript, 'Áudio recuperado após 503');
    assert.equal(store.getMessageByWaId(groupId, 'a20')?.mediaRef, null);
    assert.ok(sink.entries().some((e) => e['event'] === 'transcribe.done' && e['recovered'] === true));

    // Missing metadata terminates cleanly.
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a_lost', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'missing_meta' } }));
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(store.getMessageByWaId(groupId, 'a_lost')?.transcriptStatus, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'a_lost')?.mediaRef, null);

    // Exhausting 2 delayed retries (30s, 90s) marks failed & drops mediaRef.
    llm.transcribeCalls.length = 0;
    llm.onTranscribe = async () => { throw new LlmError('outage', { retryable: true }); };
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'retry_ex', kind: 'audio', audio: { seconds: 600, mimeType: 'audio/ogg', mediaRef: 'ref_fail' } }));
    await engine.drainTranscriptions();
    for (const delay of [30_000, 90_000]) {
      const count = llm.transcribeCalls.length;
      clock.advance(delay - 1);
      await engine.drainTranscriptions();
      assert.equal(llm.transcribeCalls.length, count);
      clock.advance(1);
      await engine.drainTranscriptions();
      assert.equal(llm.transcribeCalls.length, count + 1);
    }
    const audio = store.getMessageByWaId(groupId, 'retry_ex')!;
    assert.equal(audio.transcriptStatus, 'failed');
    assert.equal(audio.mediaRef, null);
    assert.equal(store.claimTranscript(audio.id), null);
    assert.deepEqual(llm.transcribeCalls.map((c) => c.maxOutputTokens), [8192, 8192, 8192]);
  });

  it('prevents transcription queue loops on invalidated groups, inactive predicates, and unpriced models', async () => {
    const { engine, wa, store, groupId } = createTestEngine();
    const otherGroup = '1203630200@g.us';
    wa.groups.set(otherGroup, [{ jid: BOT_JID, phone: '5511900000000' }, { jid: AUTH_JID, phone: '5511999991111' }]);
    wa.audios.set('inv_ref_1', { bytes: new Uint8Array([1, 2]), mimeType: 'audio/ogg' });
    wa.audios.set('ok_ref_2', { bytes: new Uint8Array([3, 4]), mimeType: 'audio/ogg' });

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'inv_a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'inv_ref_1' } }));
    await engine.onMessage(makeGroupMsg(otherGroup, { messageId: 'ok_a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'ok_ref_2' } }));
    store.invalidateActiveGroups(groupId);
    assert.equal(await engine.drainTranscriptions(), 1);
    assert.equal(store.getMessageByWaId(groupId, 'inv_a1')?.transcriptStatus, 'pending');
    assert.equal(store.getMessageByWaId(otherGroup, 'ok_a2')?.transcriptStatus, 'done');
    const downloadsBefore = wa.downloadCalls;
    assert.equal(await engine.drainTranscriptions(), 0);
    assert.equal(wa.downloadCalls, downloadsBefore);

    const other2 = createTestEngine();
    const gB = '1203630201@g.us';
    other2.wa.groups.set(gB, [{ jid: BOT_JID, phone: '5511900000000' }, { jid: AUTH_JID, phone: '5511999991111' }]);
    other2.wa.audios.set('pred_a', { bytes: new Uint8Array([9, 10]), mimeType: 'audio/ogg' });
    other2.wa.audios.set('pred_b', { bytes: new Uint8Array([11, 12]), mimeType: 'audio/ogg' });
    await other2.engine.onMessage(makeGroupMsg(other2.groupId, { messageId: 'pred_m1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'pred_a' } }));
    await other2.engine.onMessage(makeGroupMsg(gB, { messageId: 'pred_m2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'pred_b' } }));
    let checksForA = 0;
    const customTr = new Transcriber({
      store: other2.store, wa: other2.wa, llm: other2.llm, budget: other2.budget, config: other2.config, clock: other2.clock, log: other2.sink.logger,
      isPaused: () => false,
      isChatActive: async (chatId) => {
        if (chatId === other2.groupId) { checksForA++; return false; }
        return true;
      },
      onCompleted: async () => {},
    });
    assert.equal(await customTr.drainQueue(), 1);
    assert.equal(checksForA, 1);

    const bad = createTestEngine({ budget: new BudgetLedger(':memory:', { pricing: {} }) });
    bad.wa.audios.set('bad_ref_1', { bytes: new Uint8Array([5, 6]), mimeType: 'audio/ogg' });
    bad.wa.audios.set('bad_ref_2', { bytes: new Uint8Array([7, 8]), mimeType: 'audio/ogg' });
    await bad.engine.onMessage(makeGroupMsg(bad.groupId, { messageId: 'bad_a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'bad_ref_1' } }));
    await bad.engine.onMessage(makeGroupMsg(bad.groupId, { messageId: 'bad_a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'bad_ref_2' } }));
    assert.equal(await bad.engine.drainTranscriptions(), 0);
    assert.equal(bad.sink.entries().filter((e) => e['event'] === 'transcribe.budget_config_error').length, 1);
  });

  it('recovers interrupted reservations, transcripts, pending requests, and invalidates groups immediately on fast restart', async () => {
    const { engine, store, budget, clock, groupId } = createTestEngine();
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'init_1', text: 'oi' }));
    assert.notEqual(store.getChat(groupId)?.evaluatedAt, null);

    const aWithRef = store.insertMessage({
      chatId: groupId, waId: 'fast_a1', senderId: 'u1', senderName: 'Wei', timestamp: clock.now(), kind: 'audio',
      text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
      audioSeconds: 10, mediaRef: 'ref_fast', transcriptStatus: 'pending',
    }, clock.now());
    store.claimTranscript(aWithRef.id);

    const aNoRef = store.insertMessage({
      chatId: groupId, waId: 'fast_a2', senderId: 'u1', senderName: 'Wei', timestamp: clock.now(), kind: 'audio',
      text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
      audioSeconds: 10, mediaRef: null, transcriptStatus: 'processing',
    }, clock.now());
    const req = store.insertRequest({ chatId: groupId, triggerMessageId: aWithRef.id, requesterId: 'u1', intent: 'ask', instruction: 'hi', targetKind: 'none' }, clock.now());
    budget.reserve({ task: 'respond', model: GEMINI_MODEL, passive: false, estimate: { inputTokens: 1000, outputTokens: 100 }, now: clock.now() });

    clock.advance(1_000);
    const rec = engine.recover();
    assert.equal(rec.staleReservationsSettled, 1);
    assert.equal(rec.staleTranscriptsRequeued, 2);
    assert.equal(rec.staleRequestsExpired, 1);
    assert.equal(store.getMessage(aWithRef.id)?.transcriptStatus, 'pending');
    assert.equal(store.getMessage(aNoRef.id)?.transcriptStatus, 'failed');
    assert.equal(store.getRequest(req.id)?.status, 'expired');
    assert.equal(store.getRequest(req.id)?.statusReason, 'interrupted_on_restart');
    assert.equal(budget.snapshot(clock.now()).activeReservations, 0);
    assert.equal(store.getChat(groupId)?.evaluatedAt, null);
  });

  it('handles beginShutdown, pending batch flushes, and in-flight work cleanly without unhandled rejections', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { FORWARD_BATCH_WINDOW_MS: '50' } });

    wa.audios.set('shut_aud_1', { bytes: new Uint8Array([1, 2]), mimeType: 'audio/ogg' });
    wa.audios.set('shut_aud_2', { bytes: new Uint8Array([3, 4]), mimeType: 'audio/ogg' });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'sh_a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'shut_aud_1' } }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'sh_a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'shut_aud_2' } }));

    let releaseFirstAudio!: () => void;
    const firstAudioStarted = new Promise<void>((res) => {
      llm.onTranscribe = async () => {
        res();
        await new Promise<void>((r) => { releaseFirstAudio = r; });
        return { text: 'Áudio 1 concluído', lang: 'pt', usage: { inputTokens: 200, audioInputTokens: 150, outputTokens: 20 } };
      };
    });

    const drainPromise = engine.drainTranscriptions();
    await firstAudioStarted;

    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'sh_dm_1', timestamp: clock.now(), text: '这个明天确认', isForwarded: true }))).status, 'batched');

    engine.beginShutdown();
    assert.deepEqual(
      await engine.onMessage(makeGroupMsg(groupId, { messageId: 'sh_new', text: '@ICEstente oi', mentions: [BOT_LID] })),
      { status: 'ignored', reason: 'shutting_down' },
    );

    const flushPromise = engine.flushBatches();
    releaseFirstAudio();
    const [drainedCount, flushedOutcomes] = await Promise.all([drainPromise, flushPromise]);
    assert.equal(drainedCount, 1);
    assert.equal(store.getMessageByWaId(groupId, 'sh_a1')?.transcriptStatus, 'done');
    assert.equal(store.getMessageByWaId(groupId, 'sh_a2')?.transcriptStatus, 'pending');
    assert.equal(flushedOutcomes[0]?.status, 'replied');

    const sFail = createTestEngine({ env: { FORWARD_BATCH_WINDOW_MS: '50' } });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let firstCall = true;
      sFail.llm.onRespond = async (input) => {
        if (firstCall) { firstCall = false; throw new Error('boom_during_batch_flush'); }
        return { text: `ok:${input.instruction}`, usage: { inputTokens: 100, outputTokens: 20 } };
      };
      assert.equal((await sFail.engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'uf_1', timestamp: sFail.clock.now(), text: '测试消息', isForwarded: true }))).status, 'batched');
      assert.equal((await sFail.engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'uf_2', timestamp: sFail.clock.now(), text: 'Tudo bem?' }))).status, 'replied');
      await sFail.engine.flushBatches();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('prioritizes opposite language on group lone-mention and passes natural directives with quoted target', async () => {
    const { engine, llm, clock, groupId } = createTestEngine({ env: { DM_DEFAULT_LANG: 'zh' } });
    const daniel = { jid: AUTH_JID, phone: '5511999991111' };
    const ice = { jid: ICE_JID, phone: '5511999992222' };

    for (let i = 0; i < 4; i++) {
      await engine.onMessage(makeGroupMsg(groupId, { messageId: `dp_${i}`, sender: daniel, senderName: 'Daniel', text: `Mensagem em português ${i}`, timestamp: clock.now() + i * 1000 }));
      await engine.onMessage(makeGroupMsg(groupId, { messageId: `ip_${i}`, sender: ice, senderName: 'ICE', text: `第${i}条中文消息，确认一下`, timestamp: clock.now() + 10_000 + i * 1000 }));
    }

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'pt_target', sender: daniel, senderName: 'Daniel', text: 'O contêiner foi liberado no Canal Verde.', timestamp: clock.now() + 20_000 }));
    const rPtToZh = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'ask_pt_to_zh', sender: daniel, senderName: 'Daniel', text: '@ICEstente', quoted: { messageId: 'pt_target' }, timestamp: clock.now() + 21_000 }));
    assert.equal(rPtToZh.status, 'replied');
    if (rPtToZh.status === 'replied') assert.equal(rPtToZh.responseLang, 'zh');

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'zh_target', sender: ice, senderName: 'ICE', text: '这批货明天上午装柜，需要确认提单', timestamp: clock.now() + 22_000 }));
    const rZhToPt = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'ask_zh_to_pt', sender: ice, senderName: 'ICE', text: '@ICEstente', quoted: { messageId: 'zh_target' }, timestamp: clock.now() + 23_000 }));
    assert.equal(rZhToPt.status, 'replied');
    if (rZhToPt.status === 'replied') assert.equal(rZhToPt.responseLang, 'pt');

    const rNatural = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'nat_ice', sender: daniel, senderName: 'Daniel', text: '@ICEstente traduza pro ICE', quoted: { messageId: 'pt_target' }, timestamp: clock.now() + 25_000 }));
    assert.equal(rNatural.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.instruction, 'traduza pro ICE');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.waId, 'pt_target');
  });

  it('grounds requester identity via LID history and carries prior bot reply sources on unquoted follow-up doubts', async () => {
    const { engine, llm, wa, clock, groupId } = createTestEngine({ env: { DM_DEFAULT_LANG: 'zh', HISTORY_WINDOW_MESSAGES: '3' } });
    const iceRef = { jid: '7100@lid', phone: '5511999992222' };
    const earlierGroup = 'earlier@g.us';
    wa.groups.set(earlierGroup, [iceRef]);
    await engine.onMessage(makeGroupMsg(earlierGroup, { sender: iceRef, senderName: 'ICE', text: '我收到了发票。' }));

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'to_ice', text: 'ICE, você consegue confirmar a fatura até sexta?' }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'about_ice', text: 'Ana, avise o ICE que a fatura chegou.', isForwarded: true }));
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: iceRef.jid }, senderName: undefined, text: '@ICEstente', quoted: { messageId: 'to_ice' } }));
    assert.equal(llm.respondCalls[0]?.requesterName, 'ICE');
    assert.ok(llm.respondCalls[0]!.context.every((m) => m.chatId === groupId));

    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, senderName: undefined, text: '@ICEstente', quoted: { messageId: 'about_ice' } }));
    assert.equal(llm.respondCalls[1]?.requesterName, null);
    assert.equal(llm.respondCalls[1]?.targets[0]?.isForwarded, true);

    // Unquoted doubt carries prior bot explanation + its original source even outside recent window.
    wa.audios.set('doubt_aud', { bytes: new Uint8Array([7, 8, 9]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'ICE, envie a LI antes do embarque no Canal Amarelo.', lang: 'pt', usage: { inputTokens: 200, audioInputTokens: 150, outputTokens: 25 } });
    await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'dm_aud_orig', kind: 'audio', audio: { seconds: 10, mimeType: 'audio/ogg', mediaRef: 'doubt_aud' }, isForwarded: true, timestamp: clock.now() }));
    const rDoubtDm = await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'dm_doubt_1', text: '没听懂，能再说简单点吗？', timestamp: clock.now() + 5_000 }));
    assert.equal(rDoubtDm.status, 'replied');
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'dm_aud_orig' && Boolean(m.transcript)));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.isBot));

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'old_term', text: '需要电放提单和原产地证', timestamp: clock.now() }));
    for (let i = 0; i < 4; i++) {
      clock.advance(1_000);
      await engine.onMessage(makeGroupMsg(groupId, { messageId: `pad_${i}`, text: `conversa ${i}`, timestamp: clock.now() }));
    }
    clock.advance(5_000);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'ask_old', sender: { jid: AUTH_JID }, senderName: 'Daniel', text: '@ICEstente', quoted: { messageId: 'old_term' }, timestamp: clock.now() }));
    clock.advance(5_000);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'grp_doubt', sender: { jid: AUTH_JID }, senderName: 'Daniel', text: '@ICEstente não entendi', timestamp: clock.now() }));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'old_term'));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.isBot));
  });

  it('suppresses redundant lone mentions in DM during processing, expands context after reply, and keeps explicit DM instructions as ask', async () => {
    const { engine, llm, clock } = createTestEngine({ env: { DM_DEFAULT_LANG: 'zh', FORWARD_BATCH_WINDOW_MS: '60', HISTORY_WINDOW_MESSAGES: '2' } });

    let releaseFirstRespond!: () => void;
    const firstRespondStarted = new Promise<void>((res) => {
      llm.onRespond = async () => {
        res();
        await new Promise<void>((r) => { releaseFirstRespond = r; });
        return { text: '集装箱已在绿色通道放行。', usage: { inputTokens: 200, outputTokens: 25 } };
      };
    });

    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'fwd_single_pt', timestamp: clock.now(), isForwarded: true, text: 'O contêiner foi liberado no Canal Verde.' }))).status, 'batched');
    assert.deepEqual(
      await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'mention_pending', timestamp: clock.now(), text: '@ICEstente', mentions: [BOT_LID] })),
      { status: 'ignored', reason: 'mention_while_processing' },
    );
    await firstRespondStarted;
    assert.deepEqual(
      await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'mention_inflight', timestamp: clock.now(), text: '@ICEstente', mentions: [BOT_LID] })),
      { status: 'ignored', reason: 'mention_while_processing' },
    );
    releaseFirstRespond();
    await engine.flushBatches();
    assert.equal(llm.respondCalls.length, 1);
    assert.equal(llm.respondCalls[0]?.intent, 'translate');
    assert.equal(llm.respondCalls[0]?.responseLang, 'zh');

    llm.onRespond = async () => ({ text: 'Explicação contextual ampliada.', usage: { inputTokens: 250, outputTokens: 40 } });
    clock.advance(5_000);
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'mention_after', timestamp: clock.now(), text: '@ICEstente', mentions: [BOT_LID] }))).status, 'replied');
    assert.equal(llm.respondCalls[1]?.intent, 'explain');
    assert.equal(llm.respondCalls[1]?.targets[0]?.waId, 'fwd_single_pt');
    assert.ok(llm.respondCalls[1]!.context.some((m) => m.isBot));

    clock.advance(5_000);
    const ptIns = await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'dm_pt_ins', timestamp: clock.now(), text: 'Explique em português o que significa Canal Verde.' }));
    assert.equal(ptIns.status, 'replied');
    if (ptIns.status === 'replied') assert.equal(ptIns.responseLang, 'pt');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'ask');
    assert.equal(llm.respondCalls.at(-1)?.targets.length, 0);
  });
});

describe('ICEstente contextual memory, Admin scope, and reactions', () => {
  const iceDm = (id: string, text: string, more: Partial<InboundMessage> = {}) =>
    makeDmMsg(ICE_JID, { messageId: id, text, ...more });

  it('uses a private ICE voice query for group search and memory without promoting forwarded audio', async () => {
    const { engine, groupId, wa, store, llm } = createTestEngine({ env: { ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '2' } });
    const other = 'other@g.us';
    wa.groups.set(groupId, [{ jid: ICE_JID }]);
    wa.groups.set(other, [{ jid: ICE_JID }]);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'direct', senderName: 'Deborah', text: 'Confirmo a saída na sexta.' }));
    await engine.onMessage(makeGroupMsg(groupId, { text: 'Recebido.' }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'update', text: 'Correção, segunda-feira.' }));
    const source = store.getMessageByWaId(groupId, 'direct')!;
    await engine.onMessage(makeGroupMsg(other, { chatName: 'Maré', messageId: 'alias', text: 'A entrega será amanhã.' }));
    const alias = store.getMessageByWaId(other, 'alias')!;
    llm.onConsolidate = async (input) => ({
      notes: input.scope === 'group' ? [{ text: 'Deborah cuida do embarque.', sources: [alias.id] }] : null,
      usage: { inputTokens: 10, outputTokens: 8 },
    });
    await engine.onMessage(makeGroupMsg(other, { chatName: 'Maré', text: '@ICEstente resumo' }));
    await engine.memory.idle();

    const voice = (id: string, byte: number, isForwarded = false) => {
      wa.audios.set(id, { bytes: Uint8Array.of(byte), mimeType: 'audio/ogg' });
      return iceDm(id, '', { kind: 'audio', isForwarded, audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: id } });
    };
    llm.onTranscribe = async () => ({ text: '帮我看看 Deborah 说什么', lang: 'zh', usage: { inputTokens: 15, outputTokens: 8 } });
    const answer = await engine.onMessage(voice('question', 1));
    assert.ok(answer.status === 'replied' && answer.sources.includes(source.id) && answer.sources.includes(alias.id));
    const prompt = llm.respondCalls.at(-1)!;
    assert.ok(prompt.context.some((m) => m.waId === 'update'));
    assert.ok(prompt.memory?.some((note) => note.includes('Deborah cuida')));
    assert.equal(prompt.intent, 'ask');
    assert.equal(prompt.instruction, '帮我看看 Deborah 说什么');
    assert.equal(prompt.targets.length, 0);

    llm.onTranscribe = async () => ({ text: 'O que Deborah disse no grupo Mare?', lang: 'pt', usage: { inputTokens: 16, outputTokens: 8 } });
    await engine.onMessage(voice('named', 2));
    assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, { [other]: 'Maré' });
    await engine.onMessage(voice('forwarded', 2, true));
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId === ICE_JID));
    assert.equal(llm.respondCalls.at(-1)!.instruction, '');
    await engine.onMessage({ ...voice('cached', 2), quoted: { messageId: 'question', sender: { jid: ICE_JID } } });
    assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, { [other]: 'Maré' });
    assert.equal(llm.respondCalls.at(-1)!.targets[0]?.waId, 'question');
    assert.equal(llm.transcribeCalls.length, 2);
    await engine.memory.idle();
  });

  it('skips suspended groups on repeated private requests until group activity confirms access again', async () => {
    const { engine, groupId, wa, llm, store, clock } = createTestEngine({ env: { ICE_ID: '5511999992222' } });
    wa.groups.set(groupId, [{ jid: ICE_JID }]);
    await engine.onMessage(makeGroupMsg(groupId, { senderName: 'Deborah', text: 'Enviei o contrato.' }));
    const original = wa.getGroupMetadata.bind(wa);
    let checks = 0;
    wa.getGroupMetadata = async (id) => { checks++; return original(id); };
    wa.groups.set(groupId, null);
    clock.advance(180_000);
    await engine.onMessage(iceDm('expired', 'DEBORAH 说什么', { timestamp: clock.now() }));
    assert.equal(store.getChat(groupId)?.status, 'suspended');
    assert.equal(checks, 1);
    clock.advance(180_000);
    await engine.onMessage(iceDm('again', 'DEBORAH 说什么', { timestamp: clock.now() }));
    assert.equal(checks, 1);
    assert.ok(llm.respondCalls.every((call) => call.context.every((m) => m.chatId !== groupId)));
    assert.deepEqual(wa.leftGroups, []);

    wa.groups.set(groupId, [{ jid: ICE_JID }]);
    await engine.onMessage(makeGroupMsg(groupId, { timestamp: clock.now(), text: 'Nova mensagem.' }));
    await engine.onMessage(iceDm('restored', 'DEBORAH 说什么', { timestamp: clock.now() }));
    assert.equal(checks, 2);
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.chatId === groupId));
    await engine.memory.idle();
  });

  it('uses group notes to recover non-lexical originals, preserves corrections under budget pressure, and ranks direct hits over forwards', async () => {
    const { engine, groupId, wa, llm, store, clock, config } = createTestEngine({ env: { ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '2' } });
    wa.groups.set(groupId, [{ jid: ICE_JID }]);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'old', text: '周五发货。', senderName: 'D.' }));
    const original = store.getMessageByWaId(groupId, 'old')!;
    const note = { text: 'Deborah agendou a saída de Nimbo para sexta.', sources: [original.id] };
    llm.onConsolidate = async (input) => ({ notes: input.scope === 'group' ? [note] : null, usage: { inputTokens: 30, outputTokens: 12 } });
    await engine.onMessage(makeGroupMsg(groupId, { text: '@ICEstente resumo' }));
    await engine.memory.idle();

    clock.advance(86_400_001);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'change', timestamp: clock.now(), text: 'Corrigindo, ficou para segunda.' }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'ack', timestamp: clock.now(), text: 'Ok.' }));
    const answer = await engine.onMessage(iceDm('question', '帮我看看Deborah说什么', { timestamp: clock.now() }));
    assert.ok(answer.status === 'replied');
    const prompt = llm.respondCalls.at(-1)!;
    assert.ok(prompt.memory?.some((line) => line.includes(note.text)));
    assert.deepEqual(prompt.context.map((m) => m.waId), ['old', 'change', 'ack']);
    assert.equal(llm.consolidateCalls.length, 1);

    await engine.memory.idle();
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'again', text: 'Confirmado agora para terça.', timestamp: clock.now() }));
    await engine.onMessage(iceDm('implicit', '她改了吗？', { timestamp: clock.now() }));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'again'));

    // Direct vs forward ranking check.
    const r = createTestEngine({ env: { ICE_ID: '5511999992222', CONTEXT_TOKEN_BUDGET: '500', HISTORY_WINDOW_MESSAGES: '2' } });
    r.wa.groups.set(r.groupId, [{ jid: ICE_JID }]);
    await r.engine.onMessage(makeGroupMsg(r.groupId, { messageId: 'long', text: 'Entrega dia 15. ' + 'anexo '.repeat(400) }));
    const origLong = r.store.getMessageByWaId(r.groupId, 'long')!;
    r.llm.onConsolidate = async (input) => ({
      notes: input.scope === 'group'
        ? [{ text: 'Referência. ' + 'x'.repeat(1820), sources: [origLong.id] }, { text: 'Deborah enviou o contrato. Entrega dia 15.', sources: [origLong.id] }]
        : null,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    await r.engine.onMessage(makeGroupMsg(r.groupId, { text: '@ICEstente resumo' }));
    await r.engine.memory.idle();
    await r.engine.onMessage(makeGroupMsg(r.groupId, { messageId: 'revised', text: 'Retificando, agora dia 18.' }));
    const ansTight = await r.engine.onMessage(iceDm('find', 'DEBORAH 说什么'));
    assert.ok(ansTight.status === 'replied' && ansTight.sources.includes(origLong.id));
    assert.ok(r.llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'revised'));
    assert.ok(!r.llm.respondCalls.at(-1)!.context.some((m) => m.id === origLong.id));

    await r.engine.onMessage(makeGroupMsg(r.groupId, { messageId: 'old_d', senderName: 'Deborah', text: 'Deborah' }));
    r.clock.advance(86_400_001);
    const now = r.clock.now();
    await r.engine.onMessage(makeGroupMsg(r.groupId, { messageId: 'recent_d', senderName: 'Deborah', timestamp: now, text: 'Confirmo o novo prazo.' }));
    await r.engine.onMessage(makeGroupMsg(r.groupId, { messageId: 'copy_d', senderName: 'Deborah', timestamp: now, text: 'Deborah', isForwarded: true }));
    const hits = r.store.search([r.groupId], '"deborah"', 3, { audience: config.iceId!, terms: ['deborah'], since: now - 86_400_000 });
    assert.deepEqual(hits.map((m) => m.waId), ['recent_d', 'old_d', 'copy_d']);
    await engine.memory.idle();
    await r.engine.memory.idle();
  });

  it('labels resolved ICE consistently without renaming homonyms or mutating stored history', async () => {
    const { engine, groupId, wa, llm, store } = createTestEngine({ env: { ICE_ID: '5511999992222' } });
    wa.groups.set(groupId, [{ jid: ICE_JID }]);
    const lid = '88777@lid';
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'mine', sender: { jid: lid }, senderName: 'Daniel', text: 'Daniel, confirme.' }));
    engine.auth.registerIdentities([{ jid: lid, phone: '5511999992222' }]);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'other', senderName: 'Daniel', text: 'Viajo amanhã.' }));
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: ICE_JID }, senderName: 'Daniel', text: '@ICEstente' }));
    await engine.memory.idle();
    assert.equal(llm.respondCalls.at(-1)!.requesterName, 'ICE');
    assert.deepEqual(llm.respondCalls.at(-1)!.context.map((m) => m.senderName), ['ICE', 'Daniel']);
    assert.deepEqual(llm.consolidateCalls.at(-1)!.messages.map((m) => m.senderName), ['ICE', 'Daniel', 'ICE']);

    const alias = { senderName: 'Daniel', chatName: 'Daniel' };
    await engine.onMessage(iceDm('query', 'Daniel 在群里说什么', alias));
    await engine.memory.idle();
    assert.equal(llm.respondCalls.at(-1)!.chatName, 'ICE');
    assert.equal(store.getMessageByWaId(groupId, 'mine')!.senderName, 'Daniel');
    assert.equal(store.getChat(ICE_JID)!.name, 'Daniel');
  });

  it('narrows group scope only for one complete literal name and keeps homonyms attributable to their groups', async () => {
    const { engine, wa, llm } = createTestEngine({ env: { ICE_ID: '5511999992222' } });
    const names = { 'one@g.us': 'a', 'two@g.us': 'Maré', 'three@g.us': 'Mare', 'four@g.us': 'C++', 'five@g.us': 'Lótus' };
    for (const [id, name] of Object.entries(names)) {
      wa.groups.set(id, [{ jid: ICE_JID }]);
      await engine.onMessage(makeGroupMsg(id, { chatName: name, senderName: 'Deborah', text: 'Confirmado em ' + name }));
    }
    for (const text of ['DEBORAH 说什么', 'Deborah em Maré?', 'Deborah em C++ e Mare?']) {
      await engine.onMessage(iceDm(text, text));
      assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, names, text);
    }
    await engine.onMessage(iceDm('exact_cpp', 'O que Deborah disse no grupo (C++)?'));
    assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, { 'four@g.us': 'C++' });
    await engine.onMessage(iceDm('exact_lotus', 'O que Deborah disse no grupo Lotus?'));
    assert.deepEqual(llm.respondCalls.at(-1)!.groupNames, { 'five@g.us': 'Lótus' });
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId === 'five@g.us' || m.chatId === ICE_JID));
    await engine.memory.idle();
  });

  it('isolates ICE cross-group scope, revokes prior answers on leave, keeps mixed-membership notes local, and enforces ice_since boundaries', async () => {
    const { engine, wa, llm, store, clock, db, groupId } = createTestEngine({ env: { ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '1' } });
    const adminRef = { jid: AUTH_JID };
    const iceRef = { jid: ICE_JID };
    wa.groups.set(groupId, [adminRef, iceRef]);
    wa.groupNames.set(groupId, 'Logística');

    // First live message under 8s network/upload delay remains visible; earlier timestamp stays blocked.
    const msgTs = Date.parse('2026-12-15T12:00:00.000Z');
    clock.set(msgTs + 8_400);
    await engine.onMessage(makeGroupMsg(groupId, { chatName: undefined, messageId: 'eligible', senderName: 'Deborah', timestamp: msgTs, text: 'Contrato Alfa, prazo dia 22.' }));
    assert.equal(store.getChat(groupId)?.name, 'Logística');
    const id = store.getMessageByWaId(groupId, 'eligible')!.id;
    assert.equal(store.wasVisible(id, '5511999992222'), true);

    // Offline replay and earlier-than-join timestamp on a separate group stay blocked (fail-closed).
    const gOffline = '1203630222@g.us';
    wa.groups.set(gOffline, [adminRef, iceRef]);
    await engine.onMessage(makeGroupMsg(gOffline, { messageId: 'offline_rep', timestamp: msgTs, offline: true, text: 'Replay offline.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(gOffline, 'offline_rep')!.id, '5511999992222'), false);
    await engine.onMessage(makeGroupMsg(gOffline, { messageId: 'before_join', timestamp: msgTs - 10_000, text: 'Antes de entrar.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(gOffline, 'before_join')!.id, '5511999992222'), false);

    llm.onConsolidate = async () => ({ notes: [{ text: 'Deborah cuida de faturas.', sources: [id] }], usage: { inputTokens: 20, outputTokens: 5 } });
    await engine.onMessage(makeGroupMsg(groupId, { text: '@ICEstente resumo', timestamp: clock.now() }));
    await engine.memory.idle();

    // Other group without ICE is completely invisible to ICE DM; non-ICE DM stays strictly local.
    const other = 'other@g.us';
    wa.groups.set(other, [adminRef]);
    await engine.onMessage(makeGroupMsg(other, { senderName: 'Deborah', text: 'Contrato secreto Beta.', timestamp: clock.now() }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'revision', text: 'Correção, dia 23.', timestamp: clock.now() }));

    llm.onRespond = async () => ({ text: 'Alfa foi confirmado.', usage: { inputTokens: 100, outputTokens: 20 } });
    const first = await engine.onMessage(iceDm('ask', 'DEBORAH 说什么', { timestamp: clock.now() }));
    assert.ok(first.status === 'replied' && first.sources.includes(id));
    assert.ok(llm.respondCalls.at(-1)!.memory?.some((line) => line.includes('cuida de faturas')));

    await engine.onMessage(makeGroupMsg(other, { text: '@ICEstente DEBORAH 说什么', timestamp: clock.now() }));
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId === other));
    await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'admin_dm', text: 'DEBORAH 说什么', timestamp: clock.now() }));
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId === AUTH_JID));

    // Mid-flight ICE removal aborts reply and clears ice_since; absence-gap messages & notes stay hidden after rejoin!
    llm.onRespond = async () => {
      wa.groups.set(groupId, [adminRef]);
      await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [iceRef] });
      return { text: 'Blocked in flight', usage: { inputTokens: 10, outputTokens: 4 } };
    };
    assert.equal((await engine.onMessage(iceDm('race', 'DEBORAH 说什么', { timestamp: clock.now() }))).status, 'denied');
    assert.ok(!wa.sent.some((m) => m.text === 'Blocked in flight'));
    assert.equal((db.prepare('SELECT ice_since FROM chats WHERE id = ?').get(groupId) as { ice_since: number | null }).ice_since, null);

    llm.onRespond = async () => ({ text: 'Sem fonte.', usage: { inputTokens: 10, outputTokens: 3 } });
    await engine.onMessage(iceDm('follow', '继续', { timestamp: clock.now(), quoted: { messageId: first.responseWaId, text: 'Alfa foi confirmado.', sender: { jid: BOT_JID } } }));
    assert.equal(llm.respondCalls.at(-1)!.targets.length, 0);
    assert.equal(llm.respondCalls.at(-1)!.quotedFallbackText, null);
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId !== groupId && m.waId !== first.responseWaId));

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'gap', senderName: 'Deborah', text: 'Deborah abriu uma conta secreta.', timestamp: clock.now() + 1000 }));
    llm.onConsolidate = async () => ({ notes: [{ text: 'Deborah abriu uma conta secreta.', sources: [id] }], usage: { inputTokens: 20, outputTokens: 5 } });
    await engine.onMessage(makeGroupMsg(groupId, { text: '@ICEstente resumo', timestamp: clock.now() + 1500 }));
    await engine.memory.idle();

    clock.advance(5_000);
    wa.groups.set(groupId, [adminRef, iceRef]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [iceRef] });
    await engine.onMessage(iceDm('again', 'DEBORAH 说什么', { timestamp: clock.now() }));
    const rejoinPrompt = llm.respondCalls.at(-1)!;
    assert.ok(rejoinPrompt.context.some((m) => m.id === id));
    assert.ok(rejoinPrompt.context.some((m) => m.waId === 'revision'));
    assert.ok(!rejoinPrompt.context.some((m) => m.waId === 'gap'));
    assert.ok(!rejoinPrompt.memory?.some((line) => line.includes('conta secreta')));

    // After disconnect, messages sent before reconnect remain fail-closed.
    engine.onDisconnect();
    const afterDiscTs = clock.now() + 60_000;
    clock.set(afterDiscTs + 8_400);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'during_disc', timestamp: afterDiscTs, text: 'Durante desconexão.' }));
    assert.equal(store.wasVisible(store.getMessageByWaId(groupId, 'during_disc')!.id, '5511999992222'), false);
    await engine.flushBatches();
    await engine.memory.idle();
  });

  it('reprocesses late audio without admitting intervening chatter, validates provenance, and handles memory errors', async () => {
    const { engine, llm, wa, store, sink, groupId } = createTestEngine();
    const trigger = () => engine.onMessage(makeGroupMsg(groupId, { text: '@ICEstente resumo' }));
    wa.audios.set('late', { bytes: Uint8Array.of(12, 8), mimeType: 'audio/ogg' });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'late', kind: 'audio', audio: { mediaRef: 'late', seconds: 5, mimeType: 'audio/ogg' } }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'fact', text: 'Decisão inicial.' }));
    const fact = store.getMessageByWaId(groupId, 'fact')!;
    const late = store.getMessageByWaId(groupId, 'late')!;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    llm.onConsolidate = async () => {
      started.resolve();
      await release.promise;
      return { notes: [{ text: 'Decisão inicial.', sources: [fact.id] }], usage: { inputTokens: 30, outputTokens: 10 } };
    };
    assert.equal((await trigger()).status, 'replied');
    await started.promise;
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'later', text: 'Mensagem depois da menção.' }));
    await engine.drainTranscriptions();
    llm.onConsolidate = async () => ({ notes: null, usage: { inputTokens: 25, outputTokens: 3 } });
    release.resolve();
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 2);
    assert.deepEqual(llm.consolidateCalls[1]!.messages.map((m) => m.id), [late.id]);

    const previous = store.memory(groupId)!;
    llm.onConsolidate = async () => ({ notes: [{ text: 'invalid', sources: [999999] }], usage: { inputTokens: 30, outputTokens: 3 } });
    await trigger();
    await engine.memory.idle();
    assert.equal(store.memory(groupId)!.cursor, previous.cursor);

    llm.onConsolidate = async () => ({ notes: null, usage: { inputTokens: 10, outputTokens: 2 } });
    engine.recover();
    await engine.onReconnect();
    await engine.memory.idle();
    assert.equal(store.pendingMemories().length, 0);

    const origDelta = store.memoryDelta.bind(store);
    store.memoryDelta = () => { throw new Error('disk_io_boom'); };
    try {
      await trigger();
      await engine.memory.idle();
    } finally {
      store.memoryDelta = origDelta;
    }
    assert.equal(sink.entries().find((e) => e.event === 'memory.update_failed')?.error, 'disk_io_boom');
  });

  it('continues two paid audios across the monthly cap without lending admission to cache hits, consolidation, or concurrent waiters', async () => {
    const { engine, llm, wa, budget, clock } = createTestEngine({ env: { ICE_ID: '5511999992222', FORWARD_BATCH_WINDOW_MS: '5000', MONTHLY_BUDGET_USD: '10' } });
    llm.onTranscribe = async () => ({ text: 'Estoque recebido', lang: 'pt', usage: { inputTokens: 10, outputTokens: 9_000_000 } });
    const audio = (ref: string, byte: number) => {
      wa.audios.set(ref, { bytes: Uint8Array.of(byte), mimeType: 'audio/ogg' });
      return iceDm(ref, '', { kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: ref }, isForwarded: true });
    };
    await engine.onMessage(audio('one', 1));
    await engine.onMessage(audio('two', 2));
    assert.equal((await engine.flushBatches())[0]?.status, 'replied');
    assert.equal(llm.transcribeCalls.length, 2);
    assert.equal(llm.consolidateCalls.length, 0);
    assert.ok(budget.snapshot(clock.now()).monthSpentMicros > 10_000_000);
    await engine.onMessage(audio('cached', 1));
    assert.equal((await engine.flushBatches())[0]?.status, 'denied');
    assert.equal(llm.transcribeCalls.length, 2);

    const s2 = createTestEngine();
    const start = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    s2.llm.onTranscribe = async () => { start.resolve(); await release.promise; return { text: 'Ok', lang: 'pt', usage: { inputTokens: 10, outputTokens: 10 } }; };
    for (const id of ['same1', 'same2']) {
      s2.wa.audios.set(id, { bytes: Uint8Array.of(3), mimeType: 'audio/ogg' });
      await s2.engine.onMessage(makeGroupMsg(s2.groupId, { messageId: id, kind: 'audio', audio: { seconds: 2, mimeType: 'audio/ogg', mediaRef: id } }));
    }
    const owner = { admitted: false, costMicros: 0 };
    const waiter = { admitted: false, costMicros: 0 };
    const a = s2.engine.transcriber.ensureTranscribed(s2.store.getMessageByWaId(s2.groupId, 'same1')!.id, owner);
    await start.promise;
    const b = s2.engine.transcriber.ensureTranscribed(s2.store.getMessageByWaId(s2.groupId, 'same2')!.id, waiter);
    await new Promise((r) => setImmediate(r));
    release.resolve();
    assert.deepEqual((await Promise.all([a, b])).map((r) => r.status), ['done', 'done']);
    assert.equal(owner.admitted, true);
    assert.equal(waiter.admitted, false);
    await engine.memory.idle();
  });

  it('transcribes quoted voice requests in DMs/groups, detects responseLang from speech, and forwards pre-cutover quote fallback', async () => {
    const { engine, wa, llm, clock, groupId } = createTestEngine({ env: { DM_DEFAULT_LANG: 'zh', ICE_ID: '5511999992222' } });
    wa.audios.set('dm_q_voice', { bytes: Uint8Array.of(1, 2), mimeType: 'audio/ogg' });
    wa.audios.set('grp_q_voice', { bytes: Uint8Array.of(3, 4), mimeType: 'audio/ogg' });
    wa.audios.set('voice_q_old', { bytes: Uint8Array.of(7, 7), mimeType: 'audio/ogg' });

    await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'dm_zh_1', timestamp: clock.now(), text: '运费涨了200美元', isForwarded: true }));
    llm.onTranscribe = async () => ({ text: 'Esse valor já inclui o seguro marítimo?', lang: 'pt', usage: { inputTokens: 120, audioInputTokens: 96, outputTokens: 20 } });
    const dmVoice = await engine.onMessage(makeDmMsg(AUTH_JID, {
      messageId: 'dm_v_quote', timestamp: clock.now() + 1000, kind: 'audio',
      audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'dm_q_voice' }, quoted: { messageId: 'dm_zh_1' },
    }));
    assert.equal(dmVoice.status, 'replied');
    if (dmVoice.status === 'replied') assert.equal(dmVoice.responseLang, 'pt');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.waId, 'dm_zh_1');

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_pt_src', text: 'O embarque foi confirmado para quinta.', timestamp: clock.now() + 2000 }));
    const firstReply = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_ask', sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_pt_src' }, timestamp: clock.now() + 3000 }));
    const botWaId = firstReply.status === 'replied' ? firstReply.responseWaId : '';
    llm.onTranscribe = async () => ({ text: '可以再确认一下具体几点装柜吗？', lang: 'zh', usage: { inputTokens: 110, audioInputTokens: 90, outputTokens: 20 } });
    const grpVoice = await engine.onMessage(makeGroupMsg(groupId, {
      messageId: 'g_voice_cont', sender: { jid: AUTH_JID }, kind: 'audio',
      audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'grp_q_voice' },
      quoted: { messageId: botWaId, sender: { jid: BOT_LID } }, timestamp: clock.now() + 4000,
    }));
    assert.equal(grpVoice.status, 'replied');
    if (grpVoice.status === 'replied') assert.equal(grpVoice.responseLang, 'zh');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'continue');

    // Voice quoting pre-cutover message forwards WhatsApp fallback text cleanly.
    llm.onTranscribe = async () => ({ text: 'Esse valor está confirmado?', lang: 'pt', usage: { inputTokens: 100, audioInputTokens: 80, outputTokens: 15 } });
    await engine.onMessage(iceDm('vq_old', '', {
      kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'voice_q_old' },
      quoted: { messageId: 'pre_fresh_txt', sender: { jid: AUTH_JID }, text: 'Frete fechado em US$ 900.' }, timestamp: clock.now() + 5000,
    }));
    assert.equal(llm.respondCalls.at(-1)?.targetUnavailable, true);
    assert.equal(llm.respondCalls.at(-1)?.quotedFallbackText, 'Frete fechado em US$ 900.');
    await engine.memory.idle();
  });

  it('ignores stickers, returns 0-token notices for captionless unsupported media, applies ICE zh DM fallback, and keeps captions working', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { ICE_ID: '5511999992222', DM_DEFAULT_LANG: 'pt' } });

    for (const m of [
      iceDm('dm_stk', '', { kind: 'sticker', text: undefined }),
      makeGroupMsg(groupId, { messageId: 'grp_stk', kind: 'sticker', text: undefined, timestamp: clock.now() }),
    ]) {
      assert.deepEqual(await engine.onMessage(m), { status: 'ignored', reason: 'sticker' });
      assert.equal(store.getMessageByWaId(m.chatId, m.messageId), null);
    }

    // ICE DM defaults to zh even when DM_DEFAULT_LANG=pt; non-ICE DM uses configured pt.
    const iceZip = await engine.onMessage(iceDm('dm_zip', '', { kind: 'document', text: undefined, isForwarded: true, media: { mimeType: 'application/zip', fileName: 'a.zip', fileBytes: 4096 } }));
    assert.equal(iceZip.status, 'replied');
    if (iceZip.status === 'replied') {
      assert.equal(iceZip.costMicros, 0);
      assert.equal(iceZip.responseLang, 'zh');
      assert.equal(store.getRequest(iceZip.requestId)?.statusReason, 'unsupported_media');
    }
    assert.match(wa.sent.at(-1)!.text, /暂不支持视频/);

    const authZip = await engine.onMessage(makeDmMsg(AUTH_JID, { messageId: 'auth_zip', kind: 'document', text: undefined, isForwarded: true, media: { mimeType: 'application/zip', fileName: 'b.zip', fileBytes: 4096 }, timestamp: clock.now() }));
    assert.equal(authZip.status, 'replied');
    if (authZip.status === 'replied') assert.equal(authZip.responseLang, 'pt');

    // findPreviousRelevant targets skipped .zip (ignoring textless other) instead of jumping to older text.
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_prev_txt', text: 'Fatura enviada hoje.', timestamp: clock.now() + 4000 }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_prev_zip', kind: 'document', text: undefined, media: { mimeType: 'application/zip', fileName: 'anexo.zip', fileBytes: 1024 }, timestamp: clock.now() + 6000 }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_prev_other', kind: 'other', text: undefined, timestamp: clock.now() + 6500 }));
    const prevExplain = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_lone_prev', sender: { jid: AUTH_JID }, text: '@ICEstente', timestamp: clock.now() + 7000 }));
    assert.equal(prevExplain.status, 'replied');
    if (prevExplain.status === 'replied') {
      assert.equal(prevExplain.costMicros, 0);
      assert.ok(prevExplain.sources.includes(store.getMessageByWaId(groupId, 'g_prev_zip')!.id));
    }
    assert.equal(llm.respondCalls.length, 0);

    // Unsupported media WITH a third-party caption still translates via Gemini; ICE forwarded audio defaults to zh while zh text flips to pt.
    await engine.onMessage(iceDm('dm_vid_cap', '这个视频发错了吗？', { kind: 'video', isForwarded: true }));
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.waId, 'dm_vid_cap');

    wa.audios.set('ice_fwd_aud', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });
    const iceFwdAud = await engine.onMessage(iceDm('dm_ice_fwd_aud', '', { kind: 'audio', text: undefined, isForwarded: true, audio: { seconds: 5, mimeType: 'audio/ogg', mediaRef: 'ice_fwd_aud' } }));
    assert.equal(iceFwdAud.status, 'replied');
    if (iceFwdAud.status === 'replied') assert.equal(iceFwdAud.responseLang, 'zh');

    const iceFwdZh = await engine.onMessage(iceDm('dm_ice_fwd_zh', '明天上午十点确认合同', { isForwarded: true }));
    if (iceFwdZh.status === 'replied') assert.equal(iceFwdZh.responseLang, 'pt');
    const iceOwnPt = await engine.onMessage(iceDm('dm_ice_own_pt', 'Qual foi o prazo combinado?'));
    if (iceOwnPt.status === 'replied') assert.equal(iceOwnPt.responseLang, 'pt');
    await engine.memory.idle();
  });

  it('never triggers personal consolidation for forwarded DM messages while keeping group forwards eligible', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { ICE_ID: '5511999992222', AUDIO_TRANSCRIPTION: 'eager' } });
    wa.groups.set(groupId, [{ jid: AUTH_JID }, { jid: ICE_JID }]);

    await engine.onMessage(iceDm('ice_fwd_1', 'Fornecedor mudou embarque.', { isForwarded: true, timestamp: clock.now() }));
    await engine.memory.idle();
    assert.equal(store.memory('ice:5511999992222'), null);

    await engine.onMessage(iceDm('ice_own_1', 'Anote que prefiro embarque marítimo.', { timestamp: clock.now() + 1000 }));
    await engine.memory.idle();
    assert.deepEqual(llm.consolidateCalls[0]!.messages.map((m) => m.waId), ['ice_own_1']);

    // Late-transcribed forwarded DM audio stays out of personal consolidation.
    wa.audios.set('ice_fwd_aud', { bytes: Uint8Array.of(5, 6), mimeType: 'audio/ogg' });
    let failOnce = true;
    llm.onTranscribe = async () => {
      if (failOnce) { failOnce = false; throw new LlmError('503', { retryable: true, possiblyBilled: true }); }
      return { text: 'Áudio encaminhado.', lang: 'pt', usage: { inputTokens: 80, audioInputTokens: 60, outputTokens: 10 } };
    };
    await engine.onMessage(iceDm('ice_fwd_a', '', { kind: 'audio', isForwarded: true, audio: { seconds: 2, mimeType: 'audio/ogg', mediaRef: 'ice_fwd_aud' }, timestamp: clock.now() + 2000 }));
    await engine.onMessage(iceDm('ice_own_2', 'Vou viajar amanhã.', { timestamp: clock.now() + 3000 }));
    await engine.memory.idle();
    const beforeLate = llm.consolidateCalls.length;
    clock.advance(35_000);
    await engine.drainTranscriptions();
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, beforeLate);

    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'grp_fwd_1', text: 'Comunicado no grupo.', isForwarded: true, timestamp: clock.now() }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'grp_ask_1', text: '@ICEstente resumo', timestamp: clock.now() + 1000 }));
    await engine.memory.idle();
    assert.ok(llm.consolidateCalls.at(-1)!.messages.some((m) => m.waId === 'grp_fwd_1'));
  });

  it('sends concise pt-BR intro once on bot add to authorized group and answers @bot help at 0 cost', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { ICE_ID: '5511999992222' } });
    const botRef = { jid: BOT_LID, lid: BOT_LID };
    const authRef = { jid: AUTH_JID, phone: '5511999991111' };
    const friendRef = { jid: FRIEND_JID, phone: '8613800138000' };

    wa.groups.set('unauth_intro@g.us', [botRef, friendRef]);
    assert.equal(await engine.onParticipantsChanged('unauth_intro@g.us', { action: 'add', participants: [botRef] }), 'pending_leave');
    assert.equal(wa.sent.length, 0);

    const authGroup = 'auth_intro@g.us';
    wa.groups.set(authGroup, [botRef, authRef, friendRef]);
    assert.equal(await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [botRef] }), 'active');
    assert.equal(wa.sent.length, 1);
    const intro = wa.sent[0]!.text;
    assert.match(intro, /@ICEstente help/);
    assert.equal(llm.respondCalls.length, 0);

    await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [botRef] });
    await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [friendRef] });
    assert.equal(wa.sent.length, 1);

    await engine.onParticipantsChanged(authGroup, { action: 'remove', participants: [botRef] });
    assert.equal(store.getChat(authGroup)?.status, 'left');
    await engine.onParticipantsChanged(authGroup, { action: 'add', participants: [botRef] });
    assert.equal(wa.sent.length, 2);

    const helpRes = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'h_cmd', sender: authRef, text: '@ICEstente help', timestamp: clock.now() }));
    assert.equal(helpRes.status, 'help_replied');
    assert.equal(wa.sent.at(-1)?.text, intro);
    assert.equal(llm.respondCalls.length, 0);
  });

  it('decides consolidation dynamically in respond, handles MAX_TOKENS retry, and triggers background consolidation at 30 unseen ICE group messages', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({ env: { ICE_ID: '5511999992222', HISTORY_WINDOW_MESSAGES: '30' } });
    const noIceGroup = 'no_ice_30@g.us';
    wa.groups.set(groupId, [{ jid: AUTH_JID }, { jid: ICE_JID }]);
    wa.groups.set(noIceGroup, [{ jid: AUTH_JID }]);

    llm.onRespond = async (input) => {
      assert.equal(input.checkMemory, true);
      return { text: '你好！', shouldConsolidate: false, usage: { inputTokens: 200, outputTokens: 20 } };
    };
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'chat_1', text: 'Oi pessoal!', timestamp: clock.now() }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'chat_2', text: '@ICEstente traduz: ola', timestamp: clock.now() + 1000 }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 0);
    assert.equal(store.countUnseenHumanMessages(groupId), 0);

    llm.onRespond = async () => ({ text: '船期改到周五，运费4200美元。', shouldConsolidate: true, usage: { inputTokens: 220, outputTokens: 30 } });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'fact_tr', text: '@ICEstente traduz: Embarque mudou para sexta, US$ 4200', timestamp: clock.now() + 2000 }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    assert.deepEqual(llm.consolidateCalls[0]!.messages.map((m) => m.waId), ['fact_tr']);

    const caps: number[] = [];
    llm.onRespond = async (input) => {
      caps.push(input.maxOutputTokens);
      if (caps.length === 1) throw new LlmError('Response truncated (MAX_TOKENS)', { retryable: true, possiblyBilled: true });
      return { text: 'Resposta longa.', shouldConsolidate: false, usage: { inputTokens: 200, outputTokens: 500 } };
    };
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { messageId: 'max_retry', text: '@ICEstente explica detalhado', timestamp: clock.now() + 3000 }))).status, 'replied');
    assert.deepEqual(caps, [2048, 4096]);

    // 30 silent human messages trigger 1 consolidation in ICE group, 0 in non-ICE group.
    for (let i = 1; i <= 30; i++) {
      await engine.onMessage(makeGroupMsg(noIceGroup, { messageId: `noice_${i}`, text: `Msg ${i}`, timestamp: clock.now() + i * 1000 }));
    }
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);

    for (let i = 1; i <= 29; i++) {
      await engine.onMessage(makeGroupMsg(groupId, { messageId: `ice_s_${i}`, text: `Atualização ${i}`, timestamp: clock.now() + 40_000 + i * 1000 }));
    }
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 1);
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'ice_s_30', text: 'Atualização 30', timestamp: clock.now() + 70_000 }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.length, 2);
    assert.equal(llm.consolidateCalls[1]!.messages.length, 30);
    assert.equal(store.countUnseenHumanMessages(groupId), 0);
  });

  it('unifies ADMIN_NUMBERS DMs with shared memory, cross-DM reading, Admin ∩ ICE group isolation, and revocation', async () => {
    const admin1 = AUTH_JID;
    const admin2 = '5511999993333@s.whatsapp.net';
    const otherAuth = '5511999994444@s.whatsapp.net';
    const { engine, wa, llm, store, clock, budget, sink } = createTestEngine({
      env: {
        AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333,5511999994444',
        ICE_ID: '5511999992222',
        ADMIN_NUMBERS: '5511999991111,5511999993333',
        HISTORY_WINDOW_MESSAGES: '4',
      },
    });

    llm.onConsolidate = async (input) => {
      if (input.scope !== 'private') return { notes: null, usage: { inputTokens: 20, outputTokens: 5 } };
      return { notes: [...input.notes, ...input.messages.map((m) => ({ text: `Fato: ${m.text ?? m.transcript}`, sources: [m.id] }))], usage: { inputTokens: 30, outputTokens: 10 } };
    };
    await engine.onMessage(makeDmMsg(admin1, { messageId: 'a1_fact', text: 'Meu voo para Xangai sai dia 20.', timestamp: clock.now() }));
    await engine.memory.idle();
    assert.equal(store.memory('admin')?.notes.length, 1);

    await engine.onMessage(makeDmMsg(admin2, { messageId: 'a2_fwd', text: 'Boato encaminhado', isForwarded: true, timestamp: clock.now() + 1000 }));
    await engine.onMessage(makeDmMsg(admin2, { messageId: 'a2_fact', text: 'Hotel em Xangai é o Pudong Grand.', timestamp: clock.now() + 2000 }));
    await engine.memory.idle();
    assert.equal(store.memory('admin')?.notes.length, 2);

    await engine.onMessage(makeDmMsg(admin1, { messageId: 'a1_ask_cross', text: 'Qual é o hotel em Xangai?', timestamp: clock.now() + 3000 }));
    assert.ok(llm.respondCalls.at(-1)!.memory?.some((line) => line.includes('Pudong Grand')));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.chatId === admin2 && m.waId === 'a2_fact'));

    // Bidirectional isolation between Admin DMs and ICE DM.
    await engine.onMessage(iceDm('ice_priv', 'Segredo particular do ICE em Xangai.', { timestamp: clock.now() + 4000 }));
    await engine.memory.idle();
    await engine.onMessage(iceDm('ice_ask_xangai', 'O que há sobre Xangai?', { timestamp: clock.now() + 5000 }));
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId === ICE_JID));
    await engine.onMessage(makeDmMsg(admin2, { messageId: 'a2_ask_secret', text: 'Qual o segredo do ICE?', timestamp: clock.now() + 6000 }));
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId !== ICE_JID));

    // Group eligibility strictly Admin ∩ ICE with ice_audience isolation.
    const gBoth = 'both@g.us';
    const gAdminOnly = 'admin_only@g.us';
    const gIceOnly = 'ice_only@g.us';
    wa.groups.set(gBoth, [{ jid: admin1 }, { jid: ICE_JID }]);
    wa.groups.set(gAdminOnly, [{ jid: admin1 }]);
    wa.groups.set(gIceOnly, [{ jid: ICE_JID }]);
    await engine.onMessage(makeGroupMsg(gBoth, { chatName: 'Porto', messageId: 'both_vis', senderName: 'Deborah', text: 'Navio Porto sai dia 25.', timestamp: clock.now() + 7000 }));
    await engine.onMessage(makeGroupMsg(gAdminOnly, { chatName: 'PrivadoAdmin', messageId: 'adm_only', senderName: 'Deborah', text: 'Navio só Admin.', timestamp: clock.now() + 8000 }));
    await engine.onMessage(makeGroupMsg(gIceOnly, { chatName: 'PrivadoIce', messageId: 'ice_only', senderName: 'Deborah', text: 'Navio só ICE.', timestamp: clock.now() + 9000 }));

    wa.groups.set(gBoth, [{ jid: admin1 }]);
    await engine.onParticipantsChanged(gBoth, { action: 'remove', participants: [{ jid: ICE_JID }] });
    await engine.onMessage(makeGroupMsg(gBoth, { chatName: 'Porto', messageId: 'both_gap', senderName: 'Deborah', text: 'Navio na ausência do ICE.', timestamp: clock.now() + 10_000 }));
    clock.advance(11_000);
    wa.groups.set(gBoth, [{ jid: admin1 }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(gBoth, { action: 'add', participants: [{ jid: ICE_JID }] });

    wa.audios.set('a2_voice_q', { bytes: Uint8Array.of(4, 5, 6), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'O que Deborah falou do navio no grupo Porto?', lang: 'pt', usage: { inputTokens: 12, outputTokens: 6 } });
    llm.onRespond = async () => ({ text: 'Navio Porto sai dia 25.', shouldConsolidate: false, usage: { inputTokens: 80, outputTokens: 20 } });
    const rAdmin = await engine.onMessage(makeDmMsg(admin2, {
      messageId: 'a2_q_navio', kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'a2_voice_q' }, timestamp: clock.now() + 1000,
    }));
    assert.equal(rAdmin.status, 'replied');
    const qPrompt = llm.respondCalls.at(-1)!;
    assert.deepEqual(Object.keys(qPrompt.groupNames ?? {}), [gBoth]);
    assert.ok(qPrompt.context.some((m) => m.waId === 'both_vis'));
    assert.ok(!qPrompt.context.some((m) => m.waId === 'both_gap' || m.chatId === gAdminOnly || m.chatId === gIceOnly));

    await engine.onMessage(makeDmMsg(otherAuth, { messageId: 'oa_q', text: 'O que Deborah falou?', timestamp: clock.now() + 1500 }));
    assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId === otherAuth));

    // Mid-flight Admin removal blocks reply & revokes continuation while ICE keeps access.
    llm.onRespond = async () => {
      wa.groups.set(gBoth, [{ jid: ICE_JID }]);
      await engine.onParticipantsChanged(gBoth, { action: 'remove', participants: [{ jid: admin1 }] });
      return { text: 'Blocked mid-flight', shouldConsolidate: false, usage: { inputTokens: 20, outputTokens: 5 } };
    };
    assert.equal((await engine.onMessage(makeDmMsg(admin1, { messageId: 'a1_race', text: 'O que Deborah falou?', timestamp: clock.now() + 2000 }))).status, 'denied');
    assert.equal(store.getChat(gBoth)?.status, 'active');

    llm.onRespond = async () => ({ text: 'Sem acesso.', shouldConsolidate: false, usage: { inputTokens: 20, outputTokens: 5 } });
    if (rAdmin.status === 'replied') {
      await engine.onMessage(makeDmMsg(admin2, {
        messageId: 'a2_cont', text: 'continua sobre isso', timestamp: clock.now() + 3000,
        quoted: { messageId: rAdmin.responseWaId, text: 'Navio Porto sai dia 25.', sender: { jid: BOT_JID } },
      }));
      assert.equal(llm.respondCalls.at(-1)!.targets.length, 0);
      assert.ok(llm.respondCalls.at(-1)!.context.every((m) => m.chatId !== gBoth && m.waId !== rAdmin.responseWaId));
    }
    await engine.onMessage(iceDm('ice_still', 'Deborah falou do navio?', { timestamp: clock.now() + 3500 }));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'both_vis'));

    // Co-presence across 2 Admin numbers & restart without ICE_ID.
    wa.groups.set(gBoth, [{ jid: admin1 }, { jid: admin2 }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(gBoth, { action: 'add', participants: [{ jid: admin1 }, { jid: admin2 }] });
    wa.groups.set(gBoth, [{ jid: admin2 }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(gBoth, { action: 'remove', participants: [{ jid: admin1 }] });
    await engine.onMessage(makeDmMsg(admin1, { messageId: 'a1_still_co', text: 'O que Deborah falou?', timestamp: clock.now() + 4000 }));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'both_vis'));

    wa.connected = false;
    engine.onDisconnect();
    assert.equal(store.hasAdminPresence(gBoth), false);
    wa.connected = true;
    const engineNoIce = new ICEstenteEngine({
      store, wa, llm, budget, clock, log: sink.logger,
      config: makeTestConfig({ AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333', ADMIN_NUMBERS: '5511999991111,5511999993333' }),
    });
    await engineNoIce.onReconnect();
    await engineNoIce.onMessage(makeDmMsg(admin2, {
      messageId: 'a2_without_ice', text: 'continua sobre o navio e o hotel em Xangai', timestamp: clock.now() + 5000,
      ...(rAdmin.status === 'replied' ? { quoted: { messageId: rAdmin.responseWaId, text: 'Navio Porto sai dia 25.', sender: { jid: BOT_JID } } } : {}),
    }));
    const noIcePrompt = llm.respondCalls.at(-1)!;
    assert.ok(noIcePrompt.context.every((m) => m.chatId !== gBoth));
    assert.ok(noIcePrompt.memory?.some((line) => line.includes('Pudong Grand')));
    assert.ok(noIcePrompt.context.some((m) => m.chatId === admin1));
    await engineNoIce.flushBatches();
  });

  it('supports contextual media selection across Admin DMs and Admin ∩ ICE groups with mid-flight revocation', async () => {
    const admin1 = AUTH_JID;
    const admin2 = '5511999993333@s.whatsapp.net';
    const { engine, wa, llm, store, clock } = createTestEngine({
      env: { AUTHORIZED_NUMBERS: '5511999991111,5511999992222,5511999993333', ICE_ID: '5511999992222', ADMIN_NUMBERS: '5511999991111,5511999993333' },
    });

    const gBoth = 'media_both@g.us';
    const gAdminOnly = 'media_adm@g.us';
    wa.groups.set(gBoth, [{ jid: admin1 }, { jid: ICE_JID }]);
    wa.groups.set(gAdminOnly, [{ jid: admin1 }]);
    const putDoc = (ref: string, byte: number) => wa.mediaFiles.set(ref, { bytes: new Uint8Array([37, 80, 68, 70, byte]), mimeType: 'application/pdf' });
    putDoc('ref_both', 1);
    putDoc('ref_adm_only', 2);
    putDoc('ref_dm1', 3);

    await engine.onMessage(makeGroupMsg(gBoth, { chatName: 'Importação', messageId: 'doc_both', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Fatura_Both.pdf', fileBytes: 5, mediaRef: 'ref_both' }, timestamp: clock.now() }));
    await engine.onMessage(makeGroupMsg(gAdminOnly, { chatName: 'SoAdmin', messageId: 'doc_adm', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Fatura_SoAdmin.pdf', fileBytes: 5, mediaRef: 'ref_adm_only' }, timestamp: clock.now() + 1000 }));
    store.ensureChat(admin1, 'direct', 'Daniel', clock.now());
    store.setChatStatus(admin1, 'active', null, null, clock.now());
    const dm1Doc = store.insertMessage({
      chatId: admin1, waId: 'dm1_pdf', senderId: admin1, senderName: 'Daniel', timestamp: clock.now() + 500,
      kind: 'document', text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
      audioSeconds: null, mediaRef: 'ref_dm1', mediaMime: 'application/pdf', mediaName: 'Planilha_Admin1.pdf',
      mediaBytes: 5, mediaStatus: 'none', transcriptStatus: 'none',
    }, clock.now() + 500);
    const bothDoc = store.getMessageByWaId(gBoth, 'doc_both')!;

    llm.onSelectMedia = async (input) => {
      const names = input.candidates.map((c) => c.fileName);
      assert.ok(names.includes('Fatura_Both.pdf') && names.includes('Planilha_Admin1.pdf'));
      assert.equal(names.includes('Fatura_SoAdmin.pdf'), false);
      return { selectedIds: [dm1Doc.id], usage: { inputTokens: 100, outputTokens: 10 } };
    };
    assert.equal((await engine.onMessage(makeDmMsg(admin2, { messageId: 'a2_sel', text: 'Quanto deu nas faturas?', timestamp: clock.now() + 1000 }))).status, 'replied');
    assert.equal(llm.extractMediaCalls.length, 1);

    llm.onSelectMedia = async () => {
      wa.groups.set(gBoth, [{ jid: ICE_JID }]);
      await engine.onParticipantsChanged(gBoth, { action: 'remove', participants: [{ jid: admin1 }] });
      return { selectedIds: [bothDoc.id], usage: { inputTokens: 100, outputTokens: 10 } };
    };
    assert.equal((await engine.onMessage(makeDmMsg(admin2, { messageId: 'a2_sel_revoked', text: 'Abre a Fatura_Both também', timestamp: clock.now() + 2000 }))).status, 'denied');
    assert.equal(llm.extractMediaCalls.length, 1);
    assert.equal(store.getMessage(bothDoc.id)?.mediaStatus, 'none');
    await engine.flushBatches();
  });

  it('records passive 👍/👎 reactions on persisted bot messages only, normalizing skin tones, roles, updates, removals, and LID links', async () => {
    assert.equal(normalizeFeedbackEmoji('👍🏻'), '👍');
    assert.equal(normalizeFeedbackEmoji('👍\uFE0F'), '👍');
    assert.equal(normalizeFeedbackEmoji('👎🏽'), '👎');
    assert.equal(normalizeFeedbackEmoji('❤️'), null);

    const memberLid = '333444@lid';
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({
      env: { AUTHORIZED_NUMBERS: '5511999991111,5511999992222', ICE_ID: '5511999992222', ADMIN_NUMBERS: '5511999991111' },
    });
    wa.groups.set(groupId, [{ jid: AUTH_JID }, { jid: ICE_JID }, { jid: memberLid }]);

    const rReq = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'human_q', sender: { jid: AUTH_JID }, text: '@ICEstente resumo', timestamp: clock.now() }));
    assert.equal(rReq.status, 'replied');
    const botReqMsg = store.getMessageByWaId(groupId, rReq.responseWaId)!;

    const rHelp = await engine.onMessage(makeGroupMsg(groupId, { messageId: 'human_help', sender: { jid: ICE_JID }, text: '@ICEstente help', timestamp: clock.now() + 1000 }));
    assert.equal(rHelp.status, 'help_replied');
    const botHelpMsg = store.getMessageByWaId(groupId, rHelp.responseWaId)!;

    const sentBefore = wa.sent.length;
    const llmBefore = llm.respondCalls.length;

    assert.deepEqual(
      await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: AUTH_JID }, emoji: '👍🏽', timestamp: clock.now() + 2000, fromMe: false }),
      { status: 'recorded', messageId: botReqMsg.id, requestId: rReq.requestId, emoji: '👍', role: 'admin' },
    );
    await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: AUTH_JID }, emoji: '👎🏿', timestamp: clock.now() + 3000, fromMe: false });
    assert.equal(store.listReactions(botReqMsg.id)[0]?.emoji, '👎');
    assert.deepEqual(
      await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: AUTH_JID }, emoji: '❤️', timestamp: clock.now() + 4000, fromMe: false }),
      { status: 'removed', messageId: botReqMsg.id },
    );
    assert.equal(store.listReactions(botReqMsg.id).length, 0);

    assert.deepEqual(
      await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botHelpMsg.waId, sender: { jid: ICE_JID }, emoji: '👍🏻', timestamp: clock.now() + 5000, fromMe: false }),
      { status: 'recorded', messageId: botHelpMsg.id, requestId: null, emoji: '👍', role: 'ice' },
    );
    await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botHelpMsg.waId, sender: { jid: ICE_JID }, emoji: '', timestamp: clock.now() + 6000, fromMe: false });
    assert.equal(store.listReactions(botHelpMsg.id).length, 0);

    // LID -> phone merge collapses to a single reaction row.
    await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: memberLid }, emoji: '👍', timestamp: clock.now() + 7000, fromMe: false });
    assert.equal(store.listReactions(botReqMsg.id)[0]?.participantRole, 'member');
    engine.auth.registerIdentities([{ jid: memberLid, phone: '8613800138000' }]);
    await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: FRIEND_JID }, emoji: '👎', timestamp: clock.now() + 8000, fromMe: false });
    assert.equal(store.listReactions(botReqMsg.id).length, 1);
    assert.equal(store.listReactions(botReqMsg.id)[0]?.participantId, FRIEND_JID);

    // Ignored cases: human message, bot self-reaction, unauthorized DM, revoked group.
    assert.equal((await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: 'human_q', sender: { jid: AUTH_JID }, emoji: '👍', timestamp: clock.now() + 9000, fromMe: false })).status, 'ignored');
    assert.equal((await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: AUTH_JID }, emoji: '👍', timestamp: clock.now() + 9000, fromMe: true })).status, 'ignored');
    assert.equal((await engine.onReaction({ chatId: '5511000000000@s.whatsapp.net', chatType: 'direct', targetMessageId: botReqMsg.waId, sender: { jid: '5511000000000@s.whatsapp.net' }, emoji: '👍', timestamp: clock.now() + 9000, fromMe: false })).status, 'ignored');

    wa.groups.set(groupId, [{ jid: FRIEND_JID }]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: AUTH_JID }, { jid: ICE_JID }] });
    assert.equal((await engine.onReaction({ chatId: groupId, chatType: 'group', targetMessageId: botReqMsg.waId, sender: { jid: FRIEND_JID }, emoji: '👍', timestamp: clock.now() + 10_000, fromMe: false })).status, 'ignored');

    assert.equal(wa.sent.length, sentBefore);
    assert.equal(llm.respondCalls.length, llmBefore);
    await engine.flushBatches();
  });
});
