import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildExtractMediaUserPrompt } from '../src/ai/prompts.ts';
import { PENDING_MEDIA_WINDOW_MS } from '../src/app/media-extractor.ts';
import { LlmError } from '../src/app/ports.ts';
import { GEMINI_MEDIA_MODEL, GEMINI_MODEL } from '../src/budget/pricing.ts';
import {
  capMediaExtract,
  classifyMediaAttachment,
  decodeTextMedia,
  inferMediaLang,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  mediaExtractSummary,
} from '../src/domain/media.ts';
import { buildFtsQuery } from '../src/memory/search.ts';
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

describe('Media extraction & contextual selection (offline)', () => {
  it('enforces 6 MB/12 MB caps, normalizes generic MIMEs (.xlsx/.docx/.doc/.xls/.csv), and truncates CSV/TXT safely', () => {
    assert.equal(classifyMediaAttachment('image', 'image/jpeg', undefined, MAX_IMAGE_BYTES).supported, true);
    assert.deepEqual(classifyMediaAttachment('image', 'image/webp', undefined, MAX_IMAGE_BYTES + 1), {
      supported: false, reason: 'too_large', maxMb: 6, mimeType: 'image/webp',
    });
    assert.equal(classifyMediaAttachment('image', 'image/gif', undefined, 1024).supported, false);

    for (const [name, expectedMime, delivery] of [
      ['Fretes.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'inline'],
      ['Contrato.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'inline'],
      ['Legacy.doc', 'application/msword', 'inline'],
      ['Legacy.xls', 'application/vnd.ms-excel', 'inline'],
      ['lista.csv', 'text/csv', 'text'],
    ] as const) {
      const ok = classifyMediaAttachment('document', 'application/octet-stream', name, MAX_DOCUMENT_BYTES);
      assert.equal(ok.supported, true, name);
      if (ok.supported) {
        assert.equal(ok.spec.mimeType, expectedMime);
        assert.equal(ok.spec.delivery, delivery);
      }
    }
    assert.deepEqual(classifyMediaAttachment('document', 'application/pdf', 'big.pdf', MAX_DOCUMENT_BYTES + 1), {
      supported: false, reason: 'too_large', maxMb: 12, mimeType: 'application/pdf',
    });
    assert.equal(classifyMediaAttachment('document', 'application/zip', 'a.zip', 1000).supported, false);

    const manyLines = Array.from({ length: 120 }, (_, i) => `linha_${i + 1},v_${i + 1}`).join('\n');
    const lineCut = decodeTextMedia(new TextEncoder().encode(`\uFEFF${manyLines}`), { maxLines: 10, maxChars: 10_000 });
    assert.equal(lineCut.corrupted, false);
    assert.equal(lineCut.truncated, true);
    assert.equal(lineCut.keptLines, 10);
    assert.equal(decodeTextMedia(new TextEncoder().encode('abcdefghij'.repeat(20)), { maxLines: 100, maxChars: 25 }).keptChars, 25);
    assert.equal(decodeTextMedia(new Uint8Array([65, 66, 0, 67])).corrupted, true);
  });

  it('extracts .xlsx/.docx/.csv on demand (0 passive download), preserves caption+extract, and keeps logs private', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupMedia();
    const xlsxBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    wa.mediaFiles.set('ref_xlsx', { bytes: xlsxBytes, mimeType: 'application/octet-stream' });

    assert.equal((await engine.onMessage(makeGroupMsg(groupId, {
      messageId: 'g_xlsx', kind: 'document', text: 'Tabela revisada do despacho',
      media: { mimeType: 'application/octet-stream', fileName: 'Custos_Embarque_14.xlsx', fileBytes: xlsxBytes.byteLength, mediaRef: 'ref_xlsx' },
      timestamp: clock.now(),
    }))).status, 'stored_silent');
    assert.equal(wa.mediaDownloadCalls, 0);
    assert.equal(store.search(groupId, buildFtsQuery(['Custos', 'Embarque'])!, 5)[0]?.waId, 'g_xlsx');

    llm.onExtractMedia = async () => ({ extract: 'Tipo: Planilha\nValores: Frete marítimo US$ 4.850', usage: { inputTokens: 1200, outputTokens: 150, thoughtsTokens: 40 } });
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', timestamp: clock.now() + 1000 }))).status, 'replied');
    assert.equal(llm.extractMediaCalls[0]?.model, GEMINI_MEDIA_MODEL);
    assert.equal(llm.extractMediaCalls[0]?.mimeType, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

    const storedXlsx = store.getMessageByWaId(groupId, 'g_xlsx')!;
    assert.equal(storedXlsx.text, 'Tabela revisada do despacho');
    assert.equal(storedXlsx.mediaRef, null);
    assert.equal(store.search(groupId, buildFtsQuery(['maritimo'])!, 5)[0]?.waId, 'g_xlsx');
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.at(-1)?.messages.find((m) => m.waId === 'g_xlsx')?.text, 'Tabela revisada do despacho');

    // Locally truncated CSV appends [leitura parcial] deterministically.
    const bigCsv = Array.from({ length: 800 }, (_, i) => `SKU-${i + 1},${i}`).join('\n');
    const csvBytes = new TextEncoder().encode(bigCsv);
    wa.mediaFiles.set('ref_csv', { bytes: csvBytes, mimeType: 'application/octet-stream' });
    await engine.onMessage(makeDmMsg(ICE_JID, {
      messageId: 'dm_csv', kind: 'document', text: 'Qual o total?',
      media: { mimeType: 'application/octet-stream', fileName: 'Relatorio_Itens.csv', fileBytes: csvBytes.byteLength, mediaRef: 'ref_csv' },
      timestamp: clock.now() + 2000,
    }));
    assert.equal(llm.extractMediaCalls.at(-1)?.textTruncated, true);
    assert.ok(store.getMessageByWaId(ICE_JID, 'dm_csv')?.mediaExtract?.includes('[leitura parcial]'));

    const allLogs = sink.lines.join('\n');
    assert.equal(allLogs.includes('Custos_Embarque_14.xlsx') || allLogs.includes('US$ 4.850'), false);
  });

  it('preserves media_ref on transient errors, clears on permanent/Baileys-404 errors, sanitizes logs, and caps concurrency to 1', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupMedia();
    const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    wa.mediaFiles.set('ref_retry', { bytes: imgBytes, mimeType: 'image/jpeg' });
    wa.mediaDownloadErrors.set('ref_retry', new Error('ETIMEDOUT'));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_img_retry', kind: 'image', media: { mimeType: 'image/jpeg', fileBytes: imgBytes.byteLength, mediaRef: 'ref_retry' }, timestamp: clock.now() }));

    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_img_retry' }, timestamp: clock.now() + 1000 }))).status, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaRef, 'ref_retry');

    wa.mediaDownloadErrors.delete('ref_retry');
    let fail503 = true;
    llm.onExtractMedia = async () => {
      if (fail503) { fail503 = false; throw new LlmError('Gemini 503', { retryable: true, possiblyBilled: true }); }
      return { extract: 'Tipo: Recibo\nResumo: R$ 950', usage: { inputTokens: 600, outputTokens: 80 } };
    };
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_img_retry' }, timestamp: clock.now() + 2000 }))).status, 'failed');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaRef, 'ref_retry');
    assert.equal((await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_img_retry' }, timestamp: clock.now() + 3000 }))).status, 'replied');
    assert.equal(store.getMessageByWaId(groupId, 'g_img_retry')?.mediaRef, null);

    // Permanent 400 + Baileys output.statusCode=404 + NUL text clear media_ref and sanitize sensitive error details.
    wa.mediaFiles.set('ref_bad_xls', { bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'application/vnd.ms-excel' });
    llm.onExtractMedia = async () => {
      throw new LlmError('HTTP/1.1 400 application/vnd.ms-excel at /var/lib/icestente/Segredo.xls key=AIzaSySecretToken123456', { retryable: false, possiblyBilled: false });
    };
    await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'dm_bad_xls', kind: 'document', media: { mimeType: 'application/vnd.ms-excel', fileName: 'Segredo.xls', fileBytes: 4, mediaRef: 'ref_bad_xls' }, timestamp: clock.now() + 4000 }));
    assert.equal(store.getMessageByWaId(ICE_JID, 'dm_bad_xls')?.mediaRef, null);
    assert.match(wa.sent.at(-1)!.text, /\.docx.*\.xlsx.*\.pdf/);

    wa.mediaDownloadErrors.set('ref_404', Object.assign(new Error('Fetch failed https://mmg.whatsapp.net/x for Segredo_404.pdf'), { output: { statusCode: 404 } }));
    await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'dm_404', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Segredo_404.pdf', fileBytes: 500, mediaRef: 'ref_404' }, timestamp: clock.now() + 5000 }));
    assert.equal(store.getMessageByWaId(ICE_JID, 'dm_404')?.mediaRef, null);

    const failLogs = sink.entries().filter((e) => e.event === 'media.extract_failed');
    assert.ok(failLogs.some((e) => e.httpStatus === 400 && String(e.error).includes('application/vnd.ms-excel') && String(e.error).includes('<path>')));
    assert.ok(failLogs.some((e) => e.httpStatus === 404));
    assert.equal(JSON.stringify(failLogs).includes('Segredo') || JSON.stringify(failLogs).includes('AIzaSy'), false);

    // Crash recovery requeues processing media while preserving media_ref.
    const stuck = store.insertMessage({
      chatId: groupId, waId: 'stuck_doc', senderId: AUTH_JID, senderName: 'Daniel', timestamp: clock.now() + 5500,
      kind: 'document', text: null, lang: 'und', quotedWaId: null, quotedText: null, isBot: false, isForwarded: false,
      audioSeconds: null, mediaRef: 'ref_stuck', mediaMime: 'application/pdf', mediaName: 's.pdf', mediaBytes: 100, mediaStatus: 'none', transcriptStatus: 'none',
    }, clock.now() + 5500);
    store.claimMedia(stuck.id);
    assert.equal(engine.recover().staleMediaRequeued, 1);
    assert.equal(store.getMessage(stuck.id)?.mediaRef, 'ref_stuck');
    await engine.onReconnect();

    // Concurrency cap = 1 across parallel chats.
    const g2 = '1203630501@g.us';
    wa.groups.set(g2, [{ jid: BOT_JID }, { jid: AUTH_JID }]);
    wa.mediaFiles.set('c1', { bytes: new Uint8Array([10, 11]), mimeType: 'image/jpeg' });
    wa.mediaFiles.set('c2', { bytes: new Uint8Array([20, 21]), mimeType: 'image/jpeg' });
    let active = 0, maxActive = 0, calls = 0;
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    llm.onExtractMedia = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (++calls === 1) { entered.resolve(); await release.promise; }
      active--;
      return { extract: 'Tipo: Foto\nResumo: OK', usage: { inputTokens: 300, outputTokens: 40 } };
    };
    const both = Promise.all([
      engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, kind: 'image', text: '@ICEstente', media: { mimeType: 'image/jpeg', fileBytes: 2, mediaRef: 'c1' }, timestamp: clock.now() + 6000 })),
      engine.onMessage(makeGroupMsg(g2, { sender: { jid: AUTH_JID }, kind: 'image', text: '@ICEstente', media: { mimeType: 'image/jpeg', fileBytes: 2, mediaRef: 'c2' }, timestamp: clock.now() + 6000 })),
    ]);
    await entered.promise;
    await new Promise((r) => setImmediate(r));
    assert.equal(active, 1);
    release.resolve();
    assert.deepEqual((await both).map((r) => r.status), ['replied', 'replied']);
    assert.equal(maxActive, 1);
  });

  it('selects at most 3 unopened files contextually, enforces ICE/absence isolation & mid-flight revocation, and honors the 72h + FTS window', async () => {
    const { engine, wa, llm, store, clock, groupId } = setupMedia({ HISTORY_WINDOW_MESSAGES: '10' });
    const secretGroup = '1203630599@g.us';
    wa.groups.set(secretGroup, [{ jid: BOT_JID }, { jid: AUTH_JID }]);

    const fileIds: number[] = [];
    for (let i = 1; i <= 4; i++) {
      wa.mediaFiles.set(`p_${i}`, { bytes: new Uint8Array([37, 80, 68, 70, i]), mimeType: 'application/pdf' });
      await engine.onMessage(makeGroupMsg(groupId, { messageId: `g_p_${i}`, kind: 'document', media: { mimeType: 'application/pdf', fileName: `Fatura_${i}.pdf`, fileBytes: 1024 * i, mediaRef: `p_${i}` }, timestamp: clock.now() + i * 1000 }));
      fileIds.push(store.getMessageByWaId(groupId, `g_p_${i}`)!.id);
    }
    wa.mediaFiles.set('sec_p', { bytes: new Uint8Array([37, 80, 68, 70, 99]), mimeType: 'application/pdf' });
    await engine.onMessage(makeGroupMsg(secretGroup, { kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Secreta.pdf', fileBytes: 2048, mediaRef: 'sec_p' }, timestamp: clock.now() + 5000 }));

    // File posted while ICE is absent stays hidden from ICE DM.
    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE_JID }] });
    wa.mediaFiles.set('gap_p', { bytes: new Uint8Array([37, 80, 68, 70, 88]), mimeType: 'application/pdf' });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'gap_pdf', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Ausencia.pdf', fileBytes: 2048, mediaRef: 'gap_p' }, timestamp: clock.now() + 6000 }));
    clock.advance(8000);
    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: ICE_JID }] });

    // Clamps 4 selected IDs to max 3, excludes secret/absence files.
    llm.onSelectMedia = async (input) => {
      assert.equal(input.model, GEMINI_MODEL);
      const names = input.candidates.map((c) => c.fileName);
      assert.equal(names.includes('Secreta.pdf') || names.includes('Ausencia.pdf'), false);
      return { selectedIds: [...fileIds], usage: { inputTokens: 180, outputTokens: 20 } };
    };
    await engine.onMessage(makeDmMsg(ICE_JID, { text: 'Quais os valores nas faturas?', timestamp: clock.now() + 1000 }));
    assert.equal(llm.extractMediaCalls.length, 3);
    assert.equal(llm.respondCalls.at(-1)!.context.filter((m) => Boolean(m.mediaExtract)).length, 3);

    // Mid-flight ICE removal before extracting 4th file denies cleanly without losing media_ref.
    const fourthId = fileIds[3]!;
    llm.onSelectMedia = async () => {
      wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }]);
      await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE_JID }] });
      return { selectedIds: [fourthId], usage: { inputTokens: 150, outputTokens: 15 } };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: 'Abre a Fatura 4', timestamp: clock.now() + 2000 }))).status, 'denied');
    assert.equal(llm.extractMediaCalls.length, 3);
    assert.ok(store.getMessage(fourthId)?.mediaRef);

    // >72h unmatched file skips selectMedia; FTS-matched >72h file still enters candidates!
    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: ICE_JID }] });
    clock.advance(PENDING_MEDIA_WINDOW_MS + 60_000);
    for (let i = 1; i <= 12; i++) {
      await engine.onMessage(makeGroupMsg(groupId, { text: `Conversa ${i}`, timestamp: clock.now() - (15 - i) * 1000 }));
    }
    const selBefore = llm.selectMediaCalls.length;
    await engine.onMessage(makeDmMsg(ICE_JID, { text: 'Qual horario do almoco?', timestamp: clock.now() }));
    assert.equal(llm.selectMediaCalls.length, selBefore);

    llm.onSelectMedia = async (input) => {
      assert.ok(input.candidates.some((c) => c.id === fourthId));
      return { selectedIds: [fourthId], usage: { inputTokens: 150, outputTokens: 15 } };
    };
    await engine.onMessage(makeDmMsg(ICE_JID, { text: 'O que diz a Fatura_4?', timestamp: clock.now() + 1000 }));
    assert.equal(llm.selectMediaCalls.length, selBefore + 1);
    assert.equal(store.getMessage(fourthId)?.mediaStatus, 'done');
  });

  it('reuses content-only SHA-256 extractions across chats without leaking metadata, enforces caps on arrival/download, and separates full extract vs summary', async () => {
    const over = capMediaExtract('Resumo curto\n---\n' + 'A'.repeat(30_500));
    assert.equal(over.truncated, true);
    assert.ok(over.extract.endsWith('[leitura parcial]'));

    const { engine, wa, llm, store, clock, groupId } = setupMedia({ CONTEXT_TOKEN_BUDGET: '600' });
    const otherGroup = '1203630511@g.us';
    wa.groups.set(otherGroup, [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: FRIEND_JID }]);

    const fullExtract =
      'Resumo: Contrato Lote 77 (US$ 12.000).\n---\n' +
      'Cláusula 19: Penalidade K99Z-ALPHA de 2%.\n' + 'X'.repeat(8000);
    const sharedPdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 42]);
    wa.mediaFiles.set('ref_a', { bytes: sharedPdf, mimeType: 'application/pdf' });
    wa.mediaFiles.set('ref_b', { bytes: sharedPdf, mimeType: 'application/pdf' });

    llm.onExtractMedia = async (input) => {
      assert.equal(input.maxOutputTokens, 10_240);
      assert.equal(buildExtractMediaUserPrompt(input).includes('Segredo_Alpha'), false);
      return { extract: fullExtract, usage: { inputTokens: 1500, outputTokens: 2800 } };
    };

    // 1. Direct target gets full content; memory gets summary only; Chat B reuses SHA-256 at 0 cost with zero metadata leak!
    await engine.onMessage(makeGroupMsg(groupId, {
      messageId: 'g_full_pdf', sender: { jid: AUTH_JID }, kind: 'document', text: '@ICEstente Margem confidencial Alpha',
      media: { mimeType: 'application/pdf', fileName: 'Segredo_Alpha.pdf', fileBytes: sharedPdf.byteLength, mediaRef: 'ref_a' }, timestamp: clock.now(),
    }));
    assert.ok(llm.respondCalls.at(-1)!.targets[0]?.mediaExtract?.includes('K99Z-ALPHA'));
    await engine.memory.idle();
    assert.equal(llm.consolidateCalls.at(-1)?.messages.find((m) => m.waId === 'g_full_pdf')?.mediaExtract, mediaExtractSummary(fullExtract));

    await engine.onMessage(makeGroupMsg(otherGroup, {
      messageId: 'chat_b_pdf', sender: { jid: AUTH_JID }, kind: 'document', text: '@ICEstente Conferir manual',
      media: { mimeType: 'application/pdf', fileName: 'Manual_Publico.pdf', fileBytes: sharedPdf.byteLength, mediaRef: 'ref_b' }, timestamp: clock.now() + 500,
    }));
    assert.equal(llm.extractMediaCalls.length, 1);
    assert.equal(JSON.stringify(llm.respondCalls.at(-1)).includes('Segredo_Alpha'), false);
    assert.equal(store.search(otherGroup, buildFtsQuery(['Segredo'])!, 5).length, 0);

    // 2. Unrelated background question keeps summary only; FTS match promotes full extract outside 600-token budget!
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_bg', sender: { jid: AUTH_JID }, text: 'Almoço às 12h.', timestamp: clock.now() + 1000 }));
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente que horas é o almoço?', timestamp: clock.now() + 2000 }));
    assert.equal(llm.respondCalls.at(-1)!.context.find((m) => m.waId === 'g_full_pdf')?.mediaExtract, mediaExtractSummary(fullExtract));

    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente o que diz sobre K99Z-ALPHA?', timestamp: clock.now() + 3000 }));
    assert.ok(llm.respondCalls.at(-1)!.context.find((m) => m.waId === 'g_full_pdf')?.mediaExtract?.includes('K99Z-ALPHA'));

    // 3. Captionless Chinese .doc infers zh from body -> lone @ICEstente flips to pt; filename fallback skips generic camera names.
    wa.mediaFiles.set('ref_doc_zh', { bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2]), mimeType: 'application/octet-stream' });
    llm.onExtractMedia = async () => ({ extract: 'Resumo.\n---\n甲方：深圳科技有限公司\n第一条：周五交货。', usage: { inputTokens: 800, outputTokens: 200 } });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_zh_doc', kind: 'document', media: { mimeType: 'application/octet-stream', fileName: 'DOC-20261221-WA0001.doc', fileBytes: 6, mediaRef: 'ref_doc_zh' }, timestamp: clock.now() + 4000 }));
    const rFlip = await engine.onMessage(makeGroupMsg(groupId, { text: '@ICEstente', quoted: { messageId: 'g_zh_doc' }, timestamp: clock.now() + 5000 }));
    assert.equal(rFlip.status === 'replied' && rFlip.responseLang, 'pt');
    assert.equal(inferMediaLang(null, '采购合同_2026.zip'), 'zh');
    assert.equal(inferMediaLang(null, 'DOC-20261221-WA0001.pdf'), 'und');

    // 4. Oversized metadata -> 0 downloads; understated metadata -> download aborted & marked skipped.
    const dlBefore = wa.mediaDownloadCalls;
    await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Big.pdf', fileBytes: 13 * 1024 * 1024, mediaRef: 'nope' }, timestamp: clock.now() + 6000 }));
    assert.equal(wa.mediaDownloadCalls, dlBefore);
    assert.match(wa.sent.at(-1)!.text, /12 MB/);

    wa.mediaFiles.set('ref_understated', { bytes: new Uint8Array(MAX_DOCUMENT_BYTES + 2048), mimeType: 'application/pdf' });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_under', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'U.pdf', fileBytes: 1024, mediaRef: 'ref_understated' }, timestamp: clock.now() + 7000 }));
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente', quoted: { messageId: 'g_under' }, timestamp: clock.now() + 8000 }));
    assert.equal(store.getMessageByWaId(groupId, 'g_under')?.mediaStatus, 'skipped');
    assert.equal(store.getMessageByWaId(groupId, 'g_under')?.mediaRef, null);
    assert.match(wa.sent.at(-1)!.text, /12 MB/);
  });
});
