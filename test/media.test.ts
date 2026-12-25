import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PENDING_MEDIA_WINDOW_MS } from '../src/app/media-service.ts';
import { LlmError } from '../src/app/ports.ts';
import { GEMINI_MEDIA_MODEL, GEMINI_MODEL } from '../src/budget.ts';
import {
  capMediaExtract,
  classifyMediaAttachment,
  decodeTextMedia,
  inferMediaLang,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  mediaExtractSummary,
} from '../src/domain/media.ts';
import { buildFtsQuery } from '../src/memory/retrieval.ts';
import { AUTH_JID, BOT_JID, createTestEngine, FRIEND_JID, ICE_JID, makeDmMsg, makeGroupMsg } from './fakes.ts';

function setupMedia(env: Record<string, string | undefined> = {}) {
  return createTestEngine({
    initialIso: '2026-12-18T14:00:00Z',
    groupId: '1203630500@g.us',
    groupName: 'Operações',
    env: { ICE_ID: '5511999992222', ...env },
    members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
  });
}

describe('Media extraction, contextual selection & hash isolation (offline)', () => {
  it('enforces size/MIME caps, normalizes generic MIMEs, decodes text safely, and splits summaries/lang', () => {
    assert.equal(classifyMediaAttachment('image', 'image/jpeg', undefined, MAX_IMAGE_BYTES).supported, true);
    assert.deepEqual(classifyMediaAttachment('image', 'image/webp', undefined, MAX_IMAGE_BYTES + 1), {
      supported: false, reason: 'too_large', maxMb: 6, mimeType: 'image/webp',
    });
    assert.equal(classifyMediaAttachment('image', 'image/gif', undefined, 1024).supported, false);
    assert.equal(classifyMediaAttachment('document', 'application/octet-stream', 'Fretes.xlsx', MAX_DOCUMENT_BYTES).supported, true);
    assert.equal(classifyMediaAttachment('document', 'application/octet-stream', 'Old.doc', 1000).supported, true);
    assert.equal(classifyMediaAttachment('document', 'application/zip', 'a.zip', 1000).supported, false);

    const cut = decodeTextMedia(new TextEncoder().encode(Array.from({ length: 50 }, (_, i) => `l${i}`).join('\n')), { maxLines: 5, maxChars: 1000 });
    assert.equal(cut.truncated, true);
    assert.equal(cut.keptLines, 5);
    assert.equal(decodeTextMedia(new Uint8Array([65, 0, 66])).corrupted, true);

    assert.equal(mediaExtractSummary('Resumo curto\n---\nCorpo completo extenso'), 'Resumo curto');
    assert.ok(capMediaExtract('a'.repeat(50), false, 10).extract.includes('[leitura parcial]'));
    assert.equal(inferMediaLang('Resumo PT\n---\n中文合同内容', null), 'zh');
  });

  it('extracts on demand (0 passive download), handles transient vs permanent errors, sanitizes logs, and caps concurrency to 1', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupMedia();
    const xlsxBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    wa.mediaFiles.set('ref_xlsx', { bytes: xlsxBytes, mimeType: 'application/octet-stream' });

    assert.equal((await engine.onMessage(makeGroupMsg(groupId, {
      messageId: 'g_xlsx', kind: 'document', text: 'Tabela revisada',
      media: { mimeType: 'application/octet-stream', fileName: 'Custos_14.xlsx', fileBytes: xlsxBytes.byteLength, mediaRef: 'ref_xlsx' },
      timestamp: clock.now(),
    }))).status, 'stored_silent');
    assert.equal(wa.downloadCalls, 0);

    llm.onExtractMedia = async () => ({ extract: 'Resumo curto\n---\nFrete marítimo US$ 4.850', usage: { inputTokens: 1200, outputTokens: 150 } });
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', timestamp: clock.now() + 1000 }))).status, 'replied');
    assert.equal(llm.extractMediaCalls[0]?.model, GEMINI_MEDIA_MODEL);
    assert.equal(store.getMessageByWaId(groupId, 'g_xlsx')?.mediaRef, null);
    assert.equal(store.search(groupId, buildFtsQuery(['maritimo'])!, 5)[0]?.waId, 'g_xlsx');

    // Transient error preserves media_ref; permanent Baileys 404 clears media_ref and sanitizes logs.
    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9]);
    wa.mediaFiles.set('ref_err', { bytes: imgBytes, mimeType: 'image/jpeg' });
    wa.downloadErrors.set('ref_err', new Error('ETIMEDOUT https://secret.example/x?token=abc'));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_err', kind: 'image', media: { mimeType: 'image/jpeg', fileBytes: 5, mediaRef: 'ref_err' }, timestamp: clock.now() + 2000 }));
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_err' }, timestamp: clock.now() + 3000 }))).status, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'g_err')?.mediaRef, 'ref_err');

    const boom404 = Object.assign(new Error('Gone'), { output: { statusCode: 404 } });
    wa.downloadErrors.set('ref_err', boom404);
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_err' }, timestamp: clock.now() + 4000 }))).status, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'g_err')?.mediaRef, null);

    // Concurrency cap = 1 across simultaneous attachment requests.
    let active = 0;
    let maxActive = 0;
    llm.onExtractMedia = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return { extract: 'Resumo\n---\nDado', usage: { inputTokens: 300, outputTokens: 50 } };
    };
    wa.mediaFiles.set('c1', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png' });
    wa.mediaFiles.set('c2', { bytes: new Uint8Array([4, 5, 6]), mimeType: 'image/png' });
    await Promise.all([
      engine.onMessage(makeDmMsg(AUTH_JID, { kind: 'image', media: { mimeType: 'image/png', fileBytes: 3, mediaRef: 'c1' }, timestamp: clock.now() + 5000 })),
      engine.onMessage(makeDmMsg(ICE_JID, { kind: 'image', media: { mimeType: 'image/png', fileBytes: 3, mediaRef: 'c2' }, timestamp: clock.now() + 5000 })),
    ]);
    assert.equal(maxActive, 1);

    const logs = sink.lines.join('\n');
    assert.equal(logs.includes('Custos_14.xlsx') || logs.includes('US$ 4.850') || logs.includes('token=abc'), false);
  });

  it('selects <= 3 unopened files contextually within 72h respecting ICE isolation, and scopes SHA-256 hash reuse by kind', async () => {
    const { engine, wa, llm, store, clock, groupId } = setupMedia();
    const sharedBytes = new Uint8Array([70, 71, 72, 73, 74]);
    wa.mediaFiles.set('old_doc', { bytes: new Uint8Array([10, 11]), mimeType: 'application/pdf' });
    wa.mediaFiles.set('new_doc', { bytes: sharedBytes, mimeType: 'application/pdf' });
    wa.mediaFiles.set('same_bytes_audio', { bytes: sharedBytes, mimeType: 'audio/ogg' });

    // One file older than 72h (excluded), one recent file inside 72h (eligible).
    await engine.onMessage(makeGroupMsg(groupId, {
      messageId: 'd_old', kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Antigo.pdf', fileBytes: 2, mediaRef: 'old_doc' },
      timestamp: clock.now() - PENDING_MEDIA_WINDOW_MS - 10_000,
    }));
    await engine.onMessage(makeGroupMsg(groupId, {
      messageId: 'd_new', kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Fatura_Dec.pdf', fileBytes: 5, mediaRef: 'new_doc' },
      timestamp: clock.now(),
    }));
    const newDocId = store.getMessageByWaId(groupId, 'd_new')!.id;

    llm.onSelectMedia = async (inp) => {
      assert.equal(inp.model, GEMINI_MODEL);
      assert.deepEqual(inp.candidates.map((c) => c.id), [newDocId]);
      return { selectedIds: [newDocId], usage: { inputTokens: 200, outputTokens: 20 } };
    };
    llm.onExtractMedia = async () => ({ extract: 'Resumo curto\n---\nDetalhe integral da fatura 9900', usage: { inputTokens: 400, outputTokens: 80 } });

    const res = await engine.onMessage(makeDmMsg(ICE_JID, { text: 'Fatura de dezembro?', timestamp: clock.now() + 1000 }));
    assert.equal(res.status, 'replied');
    assert.ok(llm.respondCalls.at(-1)?.context.some((m) => m.id === newDocId && m.mediaText?.includes('Detalhe integral da fatura 9900')));

    // Same bytes sent as document in another chat reuses extraction at 0 LLM cost; same bytes as audio does NOT collide!
    wa.mediaFiles.set('doc_dup', { bytes: sharedBytes, mimeType: 'application/pdf' });
    const extractCallsBefore = llm.extractMediaCalls.length;
    await engine.onMessage(makeDmMsg(AUTH_JID, {
      messageId: 'dm_dup', kind: 'document', text: 'Leia isso',
      media: { mimeType: 'application/pdf', fileName: 'Copia.pdf', fileBytes: 5, mediaRef: 'doc_dup' },
      timestamp: clock.now() + 2000,
    }));
    assert.equal(llm.extractMediaCalls.length, extractCallsBefore);
    assert.ok(store.getMessageByWaId(AUTH_JID, 'dm_dup')?.mediaText?.includes('Detalhe integral'));

    llm.onTranscribe = async () => ({ text: 'Áudio real com mesmos bytes', lang: 'pt', usage: { inputTokens: 300, audioInputTokens: 200, outputTokens: 30 } });
    await engine.onMessage(makeDmMsg(AUTH_JID, {
      messageId: 'dm_aud', kind: 'audio', audio: { seconds: 5, mimeType: 'audio/ogg', mediaRef: 'same_bytes_audio' },
      timestamp: clock.now() + 3000,
    }));
    assert.equal(llm.transcribeCalls.length, 1);
    assert.equal(store.getMessageByWaId(AUTH_JID, 'dm_aud')?.mediaText, 'Áudio real com mesmos bytes');

    // Non-promoted background doc receives only short summary, whereas audio stays integral in background context.
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Oi, tudo certo?', timestamp: clock.now() + 4000 }));
    const bgCtx = llm.respondCalls.at(-1)!.context;
    assert.equal(bgCtx.find((m) => m.waId === 'dm_dup')?.mediaText, 'Resumo curto');
    assert.equal(bgCtx.find((m) => m.waId === 'dm_aud')?.mediaText, 'Áudio real com mesmos bytes');

    // Mid-flight LLM error on select fails gracefully without blocking text reply.
    llm.onSelectMedia = async () => { throw new LlmError('503', { retryable: true }); };
    wa.mediaFiles.set('d_extra', { bytes: new Uint8Array([99]), mimeType: 'application/pdf' });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'd_extra', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Extra.pdf', fileBytes: 1, mediaRef: 'd_extra' }, timestamp: clock.now() + 5000 }));
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: 'E o extra?', timestamp: clock.now() + 6000 }))).status, 'replied');
  });
});
