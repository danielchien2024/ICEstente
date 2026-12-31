import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LlmError } from '../src/app/ports.ts';
import { BudgetLedger } from '../src/budget.ts';
import { AUTH_JID, BOT_JID, BOT_LID, createTestEngine, FRIEND_JID, ICE_JID, makeDmMsg, makeGroupMsg } from './fakes.ts';

describe('ICEstenteEngine (offline end-to-end)', () => {
  it('stores group traffic silently, redacts logs, sends intro on bot add, and restricts 0-token help to groups', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = createTestEngine();

    assert.equal(await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: BOT_LID }] }), 'active');
    assert.equal(wa.sent.length, 1);
    assert.match(wa.sent[0]!.text, /\*@ICEstente help\*/);

    // Group @bot help & @bot /help cost 0 tokens; DM @bot help goes through normal LLM ask.
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente help', timestamp: clock.now() }))).status, 'help_replied');
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente /help', timestamp: clock.now() + 500 }))).status, 'help_replied');
    assert.equal(llm.respondCalls.length, 0);

    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { text: '@ICEstente help', timestamp: clock.now() + 1000 }))).status, 'replied');
    assert.equal(llm.respondCalls.length, 1);

    // Silent group storage + log privacy + lone mention translates opposite language.
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { text: '秘密报价 8000元', timestamp: clock.now() + 2000 }))).status, 'stored_silent');
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', timestamp: clock.now() + 3000 }))).status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.responseLang, 'pt');
    assert.equal(sink.lines.join('\n').includes('秘密报价'), false);
    assert.ok(store.getMessageByWaId(groupId, wa.sent.at(-1)!.waId)?.isBot);
  });

  it('transcribes audio once with hash reuse, 503 retry backoff, voice-as-instruction, and late re-consolidation (blocking DM forwards)', async () => {
    const { engine, wa, llm, store, clock, groupId } = createTestEngine({
      env: { ICE_ID: '5511999992222' },
      members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
    });

    const bytesA = new Uint8Array([1, 2, 3, 4]);
    const bytesB = new Uint8Array([5, 6, 7, 8]);
    wa.mediaFiles.set('aud_1', { bytes: bytesA, mimeType: 'audio/ogg' });
    wa.mediaFiles.set('aud_2', { bytes: bytesA, mimeType: 'audio/ogg' });
    wa.mediaFiles.set('aud_retry', { bytes: bytesB, mimeType: 'audio/ogg' });

    // Passive eager transcription + SHA-256 hash reuse across copies.
    llm.onTranscribe = async () => ({ text: 'Prazo dia 20', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 200, outputTokens: 30 } });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a1', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'aud_1' }, timestamp: clock.now() }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a2', kind: 'audio', audio: { seconds: 8, mimeType: 'audio/ogg', mediaRef: 'aud_2' }, timestamp: clock.now() + 100 }));
    assert.equal(await engine.drainTranscriptions(), 2);
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(store.getMessageByWaId(groupId, 'a2')?.mediaText, 'Prazo dia 20');

    // 503 retry backoff (30s) and recovery + late transcription waking group memory.
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', timestamp: clock.now() + 200 }));
    await engine.memory.idle();
    const consBefore = llm.consolidateCalls.length;

    let failOnce = true;
    llm.onTranscribe = async () => {
      if (failOnce) { failOnce = false; throw new LlmError('503', { retryable: true, possiblyBilled: true }); }
      return { text: 'Atualização tardia de preço', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 200, outputTokens: 30 } };
    };
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'a_late', kind: 'audio', audio: { seconds: 6, mimeType: 'audio/ogg', mediaRef: 'aud_retry' }, timestamp: clock.now() + 300 }));
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente tudo certo?', timestamp: clock.now() + 400 }));
    await engine.memory.idle();

    assert.equal(await engine.drainTranscriptions(), 0); // fails 503 -> scheduled +30s
    assert.equal(store.getMessageByWaId(groupId, 'a_late')?.mediaStatus, 'pending');
    clock.advance(31_000);
    assert.equal(await engine.drainTranscriptions(), 1);
    await engine.memory.idle();
    assert.ok(llm.consolidateCalls.length > consBefore);

    // Own DM voice acts as instruction; forwarded DM audio stays target and never triggers personal consolidation.
    wa.mediaFiles.set('voice_own', { bytes: new Uint8Array([9, 9]), mimeType: 'audio/ogg' });
    wa.mediaFiles.set('voice_fwd', { bytes: new Uint8Array([8, 8]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async (inp) => ({
      text: inp.audio[0] === 9 ? '帮我总结一下' : 'Encaminhado de terceiro',
      lang: inp.audio[0] === 9 ? 'zh' : 'pt',
      usage: { inputTokens: 300, audioInputTokens: 200, outputTokens: 30 },
    });
    await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'audio', audio: { seconds: 4, mimeType: 'audio/ogg', mediaRef: 'voice_own' }, timestamp: clock.now() + 1000 }));
    await engine.memory.idle();
    assert.equal(llm.respondCalls.at(-1)?.instruction, '帮我总结一下');
    assert.equal(llm.respondCalls.at(-1)?.intent, 'ask');

    const dmConsBefore = llm.consolidateCalls.filter((c) => c.scope === 'private').length;
    assert.equal(dmConsBefore, 1);
    await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'audio', isForwarded: true, audio: { seconds: 4, mimeType: 'audio/ogg', mediaRef: 'voice_fwd' }, timestamp: clock.now() + 2000 }));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.filter((c) => c.scope === 'private').length, dmConsBefore);
  });

  it('handles DM forward batching, budget cap + continuation, 429/truncation retries, stickers/unsupported media, and calls', async () => {
    const budget = new BudgetLedger(':memory:', { monthlyBudgetUsd: 0.025 });
    const { engine, wa, llm, clock, groupId } = createTestEngine({
      budget,
      env: { FORWARD_BATCH_WINDOW_MS: '50', ICE_ID: '5511999992222' },
    });

    // Unauthorized DM ignored; call rejected; sticker ignored; captionless video returns 0-token notice in ICE zh fallback.
    assert.equal((await engine.onMessage(makeDmMsg(FRIEND_JID, { text: 'oi', timestamp: clock.now() }))).status, 'ignored');
    assert.equal(await engine.onCall({ callId: 'c1', from: { jid: FRIEND_JID }, chatId: FRIEND_JID, isGroup: false, isVideo: true }), true);
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'sticker', timestamp: clock.now() }))).status, 'ignored');
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'video', timestamp: clock.now() }))).status, 'replied');
    assert.match(wa.sent.at(-1)!.text, /暂不支持视频/);
    assert.equal(llm.respondCalls.length, 0);

    // Forward burst in DM batches into one call; 429 retries; truncation doubles maxOutputTokens then appends notice.
    let tries = 0;
    llm.onRespond = async (inp) => {
      tries++;
      if (tries === 1) throw new LlmError('429', { retryable: true, possiblyBilled: false });
      return { text: 'Explicação', truncated: true, usage: { inputTokens: 1000, outputTokens: inp.maxOutputTokens } };
    };
    const b1 = await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Parte 1', isForwarded: true, timestamp: clock.now() }));
    const b2 = await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Parte 2', isForwarded: true, timestamp: clock.now() + 10 }));
    assert.equal(b1.status, 'batched');
    assert.equal(b2.status, 'batched');
    await engine.flushBatches();
    assert.equal(llm.respondCalls.length, 2); // attempt 1 (429) -> attempt 2 (truncated)
    assert.equal(llm.respondCalls[0]!.targets.length, 2);
    assert.match(wa.sent.at(-1)!.text, /Aviso: a resposta atingiu o limite/);

    // Monthly budget now exhausted -> next new request denied with single notice.
    const denied = await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente oi', timestamp: clock.now() + 5000 }));
    assert.equal(denied.status, 'denied');
    assert.equal(denied.reason, 'monthly_limit');
  });

  it('enforces mid-flight revocation, startup recovery, graceful shutdown, ICE/Admin∩ICE isolation, 30-msg memory trigger, and passive reactions', async () => {
    const ADMIN2 = '8613800139999@s.whatsapp.net';
    const gShared = '1203630101@g.us';
    const gIceOnly = '1203630102@g.us';
    const { engine, wa, llm, store, clock, budget } = createTestEngine({
      groupId: gShared,
      groupName: 'Maré',
      env: {
        AUTHORIZED_NUMBERS: '5511999991111,5511999992222,8613800139999',
        ICE_ID: '5511999992222',
        ADMIN_NUMBERS: '5511999991111,8613800139999',
      },
      members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
    });
    wa.groups.set(gIceOnly, [{ jid: BOT_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }]);
    wa.groupNames.set(gIceOnly, '深圳工厂');

    await engine.onMessage(makeGroupMsg(gShared, { messageId: 'm_shared', text: 'Embarque Maré dia 25', timestamp: clock.now() }));
    await engine.onMessage(makeGroupMsg(gIceOnly, { messageId: 'm_iceonly', text: 'Segredo 深圳工厂 999', timestamp: clock.now() }));

    // ICE DM reads both groups (Han group name & Latin name adjacent to Han), and keeps quoted prior reply from another eligible group readable.
    await engine.onMessage(makeDmMsg(ICE_JID, { text: '帮我看看深圳工厂今天说了什么', timestamp: clock.now() + 1000 }));
    assert.ok(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'm_iceonly'));
    const priorSzReplyWaId = wa.sent.at(-1)!.waId;

    await engine.onMessage(makeDmMsg(ICE_JID, {
      text: '看看Maré今天确认了吗',
      quoted: { messageId: priorSzReplyWaId, sender: { jid: BOT_JID } },
      timestamp: clock.now() + 1500,
    }));
    const quotedCrossCall = llm.respondCalls.at(-1)!;
    assert.equal(quotedCrossCall.targetUnavailable, false);
    assert.ok(quotedCrossCall.targets.some((m) => m.waId === priorSzReplyWaId));
    assert.ok(quotedCrossCall.context.some((m) => m.waId === 'm_shared'));
    assert.equal(quotedCrossCall.groupNames?.[gShared], 'Maré');
    assert.equal(quotedCrossCall.groupNames?.[gIceOnly], '深圳工厂');

    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Nota do Admin sobre Maré', timestamp: clock.now() + 2000 }));
    await engine.onMessage(makeDmMsg(ADMIN2, { text: 'Como ficou Maré e 深圳工厂?', timestamp: clock.now() + 3000 }));
    const adminCtx = llm.respondCalls.at(-1)!.context;
    assert.ok(adminCtx.some((m) => m.waId === 'm_shared'));
    assert.ok(adminCtx.some((m) => m.text === 'Nota do Admin sobre Maré'));
    assert.equal(adminCtx.some((m) => m.waId === 'm_iceonly'), false);

    // Admin leaves Maré -> revokes Admin access immediately while ICE keeps access.
    wa.groups.set(gShared, [{ jid: BOT_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }]);
    await engine.onParticipantsChanged(gShared, { action: 'remove', participants: [{ jid: AUTH_JID }] });
    await engine.onMessage(makeDmMsg(ADMIN2, { text: 'E o embarque Maré?', timestamp: clock.now() + 4000 }));
    assert.equal(llm.respondCalls.at(-1)!.context.some((m) => m.waId === 'm_shared'), false);

    // 30 silent human messages in an active ICE group trigger background consolidation.
    const consBefore = llm.consolidateCalls.length;
    for (let i = 0; i < 30; i++) {
      await engine.onMessage(makeGroupMsg(gIceOnly, { text: `Mensagem ${i}`, timestamp: clock.now() + 5000 + i }));
    }
    await engine.memory.idle();
    assert.ok(llm.consolidateCalls.length > consBefore);

    // Passive 👍/👎 reactions on persisted bot message only (normalized skin tone, role, update, remove).
    const botReply = wa.sent.find((s) => s.chatId === gShared) ?? (await (async () => {
      await engine.onMessage(makeGroupMsg(gShared, { sender: { jid: ICE_JID }, text: '@ICEstente oi', timestamp: clock.now() + 6000 }));
      return wa.sent.at(-1)!;
    })());
    const rUp = await engine.onReaction({ chatId: gShared, chatType: 'group', targetMessageId: botReply.waId, sender: { jid: ICE_JID }, emoji: '👍🏽', timestamp: clock.now() + 7000, fromMe: false });
    assert.equal(rUp.status, 'recorded');
    if (rUp.status === 'recorded') {
      assert.equal(rUp.emoji, '👍');
      assert.equal(rUp.role, 'ice');
    }
    const rRm = await engine.onReaction({ chatId: gShared, chatType: 'group', targetMessageId: botReply.waId, sender: { jid: ICE_JID }, emoji: '', timestamp: clock.now() + 7100, fromMe: false });
    assert.equal(rRm.status, 'removed');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM reactions').get()!.c, 0);

    // Startup recovery reconciles reservations, audio/media, pending requests, and invalidates groups; shutdown blocks new traffic.
    budget.reserve({ task: 'respond', model: 'gemini-4-hydrogen', passive: false, estimate: { inputTokens: 100, outputTokens: 10 }, now: clock.now() });
    const aRow = store.insertMessage({ chatId: gShared, waId: 'rec_a', senderId: FRIEND_JID, senderName: 'W', timestamp: clock.now(), kind: 'audio', text: null, lang: 'und', isBot: false, isForwarded: false, audioSeconds: 5, mediaRef: 'r', mediaStatus: 'processing' });
    const mRow = store.insertMessage({ chatId: gShared, waId: 'rec_m', senderId: FRIEND_JID, senderName: 'W', timestamp: clock.now(), kind: 'document', text: null, lang: 'und', isBot: false, isForwarded: false, audioSeconds: null, mediaRef: 'r2', mediaStatus: 'processing' });
    store.insertRequest(aRow.id);
    const report = engine.recover();
    assert.deepEqual(report, { staleReservationsSettled: 1, staleTranscriptsRequeued: 1, staleMediaRequeued: 1, staleRequestsExpired: 1 });
    assert.equal(store.getMessage(aRow.id)?.mediaStatus, 'pending');
    assert.equal(store.getMessage(mRow.id)?.mediaStatus, 'none');

    engine.beginShutdown();
    assert.equal((await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'após shutdown', timestamp: clock.now() }))).status, 'ignored');
    await engine.flushBatches();
  });
});
