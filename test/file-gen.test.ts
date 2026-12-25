import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { buildGeneratedFile } from '../src/app/file-generator.ts';
import { GEMINI_MODEL } from '../src/budget/pricing.ts';
import {
  detectFileGenerationIntent,
  FILE_GEN_MAX_OUTPUT_TOKENS,
  MAX_GENERATED_DOC_BLOCKS,
  MAX_GENERATED_DOC_SECTIONS,
  MAX_GENERATED_FILE_BYTES,
  MAX_GENERATED_SHEET_COLS,
  MAX_GENERATED_SHEET_ROWS,
  MAX_GENERATED_SHEETS,
  sanitizeFileName,
  sanitizeSheetName,
  type GeneratedFileSpec,
} from '../src/domain/file-gen.ts';
import { AUTH_JID, BOT_JID, BOT_LID, createTestEngine, FRIEND_JID, ICE_JID, makeDmMsg, makeGroupMsg } from './fakes.ts';

function readZipEntries(bytes: Uint8Array): Map<string, string> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  assert.ok(eocdOffset >= 0, 'ZIP must contain EOCD signature');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);

  const out = new Map<string, string>();
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50);
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : method === 0 ? raw : assert.fail(`unexpected ZIP method ${method}`);
    assert.equal(data.byteLength, uncompSize);
    assert.equal(crc32(data) >>> 0, expectedCrc);
    out.set(name, data.toString('utf8'));
  }
  return out;
}

function setupFiles() {
  return createTestEngine({
    initialIso: '2026-12-19T14:00:00Z',
    groupId: '1203630600@g.us',
    groupName: 'Exportação',
    env: { ICE_ID: '5511999992222' },
    members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
  });
}

describe('On-demand file generation (offline)', () => {
  it('activates cleanly on file/format keywords or focused documents while staying off for ordinary chat', () => {
    assert.equal(FILE_GEN_MAX_OUTPUT_TOKENS, 16_384);
    for (const q of ['gera uma planilha', 'exporta em csv', 'relatório em pdf', '帮我做Excel表格', '生成装箱单', 'draft a report']) {
      assert.equal(detectFileGenerationIntent(q).active, true, q);
    }
    for (const q of ['', '   ', 'qual o prazo confirmado?', 'DEBORAH 说什么', 'vamos exportar os contêineres', '发给我中文版']) {
      assert.equal(detectFileGenerationIntent(q).active, false, q);
    }
    assert.equal(detectFileGenerationIntent('发给我中文版', { hasDocument: true }).active, true);
    assert.equal(detectFileGenerationIntent('   ', { hasDocument: true }).active, false);
    assert.equal(detectFileGenerationIntent('exporta em csv').requestedCsv, true);
    assert.equal(detectFileGenerationIntent('gera uma planilha').requestedCsv, false);
  });

  it('builds valid native .csv, .xlsx, and .docx archives with CSV neutralization, OOXML compatibility, and strict caps', () => {
    assert.equal(sanitizeFileName('../segredo/Custos:2026?.pdf', 'xlsx'), 'Custos 2026.xlsx');
    const used = new Set<string>();
    assert.equal(sanitizeSheetName('History', 0, used), 'Aba 1');
    assert.equal(sanitizeSheetName("'Custos/2026:*?[FOB]'", 1, used), 'Custos 2026 FOB');
    assert.ok(sanitizeSheetName('Planilha_Com_Nome_Muito_Longo_Para_Excel_12345', 2, used).length <= 31);
    assert.notEqual(sanitizeSheetName('Custos/2026:*?[FOB]', 3, used).toLowerCase(), 'custos 2026 fob');

    const csvBuilt = buildGeneratedFile(
      {
        format: 'csv', fileName: 'Custos.csv',
        sheets: [{
          name: 'Dados', headers: ['SKU', '=Header', 'Contato', 'Ajuste'],
          rows: [
            ['00123', "=CMD|' /C calc'!A0", '+55 11 99999-1111', '-15%'],
            ['-', '+1+1', '+8613800138000', '-US$ 200'],
            ['--', '-SUM(A1:A2)', '\t@SUM(A1:A2)', '-R$ 1.250,00'],
            ['MSCU1234567', 'FOB, "Shenzhen"', null, -25],
          ],
        }],
      },
      { lang: 'pt', caption: 'Segue CSV.', requestedCsv: true },
    );
    assert.equal(csvBuilt.ok, true);
    if (csvBuilt.ok) {
      assert.deepEqual([...csvBuilt.file.bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      const csvText = Buffer.from(csvBuilt.file.bytes.subarray(3)).toString('utf8');
      assert.ok(csvText.includes("SKU,'=Header,Contato,Ajuste\r\n"));
      assert.ok(csvText.includes("00123,'=CMD|' /C calc'!A0,+55 11 99999-1111,-15%\r\n"));
      assert.ok(csvText.includes("-,'+1+1,+8613800138000,-US$ 200\r\n"));
      assert.ok(csvText.includes("--,'-SUM(A1:A2),'\t@SUM(A1:A2),\"-R$ 1.250,00\"\r\n"));
    }

    const xlsxBuilt = buildGeneratedFile(
      {
        format: 'csv', fileName: 'Embarque_14.csv', requestedPdf: true,
        sheets: [
          { name: 'Resumo:FOB', headers: ['Código', 'Incoterm', 'Total'], rows: [['00421', 'FOB\u0000', 12500], ['=HYPERLINK("x")', 'HS 8471', 320]] },
          { name: 'Contatos', headers: ['Nome', 'Tel'], rows: [['Wei', '+86 138 0013 8000']] },
        ],
      },
      { lang: 'pt', caption: 'Segue planilha.', requestedCsv: false },
    );
    assert.equal(xlsxBuilt.ok, true);
    if (xlsxBuilt.ok) {
      assert.equal(xlsxBuilt.file.format, 'xlsx');
      assert.equal(xlsxBuilt.file.fileName, 'Embarque_14.xlsx');
      assert.match(xlsxBuilt.file.caption, /PDF/);
      const zip = readZipEntries(xlsxBuilt.file.bytes);
      assert.equal(zip.get('xl/styles.xml')!.includes('theme='), false);
      assert.ok(zip.get('xl/styles.xml')!.includes('rgb="FF000000"'));
      const sst = zip.get('xl/sharedStrings.xml')!;
      assert.equal(sst.includes('\u0000'), false);
      assert.ok(sst.includes('>00421<') && sst.includes('>=HYPERLINK(&quot;x&quot;)<'));
    }

    const docxBuilt = buildGeneratedFile(
      {
        format: 'docx', fileName: 'Relatorio.pdf', requestedPdf: true,
        document: {
          title: 'Relatório 货柜报告', subtitle: 'Lote 42',
          sections: [{
            heading: 'Resumo',
            blocks: [
              { type: 'paragraph', text: 'Linha 1\nLinha 2 & <tag>\u0000.' },
              { type: 'bullet', text: 'MSCU1234567' },
              { type: 'numbered', text: 'Confirmar BL' },
              { type: 'table', headers: ['SKU', 'Qty'], rows: [['00123', 50]] },
            ],
          }],
        },
      },
      { lang: 'zh', caption: '已生成报告。' },
    );
    assert.equal(docxBuilt.ok, true);
    if (docxBuilt.ok) {
      assert.equal(docxBuilt.file.fileName, 'Relatorio.docx');
      assert.match(docxBuilt.file.caption, /PDF/);
      const docXml = readZipEntries(docxBuilt.file.bytes).get('word/document.xml')!;
      assert.ok(docXml.includes('</w:tbl><w:p/><w:sectPr>'));
      assert.equal(docXml.includes('\u0000'), false);
    }

    const limitCases: Array<[string, GeneratedFileSpec, boolean]> = [
      ['sheets', { format: 'xlsx', fileName: 'x.xlsx', sheets: Array.from({ length: MAX_GENERATED_SHEETS + 1 }, (_, i) => ({ name: `S${i}`, headers: ['A'], rows: [['1']] })) }, false],
      ['sheet_rows', { format: 'xlsx', fileName: 'x.xlsx', sheets: [{ name: 'A', headers: ['H'], rows: Array.from({ length: 260 }, () => ['v']) }, { name: 'B', headers: ['H'], rows: Array.from({ length: 260 }, () => ['v']) }] }, false],
      ['sheet_cols', { format: 'csv', fileName: 'x.csv', sheets: [{ name: 'A', headers: Array.from({ length: MAX_GENERATED_SHEET_COLS + 1 }, (_, i) => `C${i}`), rows: [] }] }, true],
      ['doc_sections', { format: 'docx', fileName: 'd.docx', document: { sections: Array.from({ length: MAX_GENERATED_DOC_SECTIONS + 1 }, () => ({ blocks: [{ type: 'paragraph', text: 'x' }] })) } }, false],
      ['doc_blocks', { format: 'docx', fileName: 'd.docx', document: { sections: [{ blocks: Array.from({ length: MAX_GENERATED_DOC_BLOCKS + 1 }, () => ({ type: 'paragraph', text: 'x' })) }] } }, false],
      ['file_bytes', { format: 'csv', fileName: 'big.csv', sheets: [{ name: 'A', headers: ['Col'], rows: Array.from({ length: 400 }, () => ['A'.repeat(3000)]) }] }, true],
    ];
    for (const [detail, spec, requestedCsv] of limitCases) {
      const res = buildGeneratedFile(spec, { lang: 'pt', caption: '', requestedCsv });
      assert.equal(res.ok, false, detail);
      if (!res.ok) assert.equal(res.detail, detail);
    }
    assert.equal(MAX_GENERATED_SHEET_ROWS, 500);
    assert.equal(MAX_GENERATED_FILE_BYTES, 1024 * 1024);
  });

  it('executes single-call generation with false-positive fallback, MAX_TOKENS safety, voice trigger, DB summary, log privacy, and ICE revocation', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupFiles();
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_fact_1', chatName: 'Exportação', text: 'Lote 42: SKU 00123 FOB US$ 4.850.', timestamp: clock.now() }));

    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente qual o valor do lote 42?', timestamp: clock.now() + 1000 }));
    assert.equal(llm.respondCalls.at(-1)?.allowFile, undefined);

    llm.onRespond = async () => ({ text: 'O valor é US$ 4.850.', usage: { inputTokens: 400, outputTokens: 40 }, shouldConsolidate: false });
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente precisa gerar uma planilha?', timestamp: clock.now() + 2000 }));
    assert.equal(llm.respondCalls.at(-1)?.allowFile, true);
    assert.equal(wa.sentDocuments.length, 0);

    const callsBeforeTrunc = llm.respondCalls.length;
    llm.onRespond = async () => ({ text: '', truncated: true, usage: { inputTokens: 600, outputTokens: FILE_GEN_MAX_OUTPUT_TOKENS } });
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente gera uma planilha do ano inteiro', timestamp: clock.now() + 3000 }));
    assert.equal(llm.respondCalls.length, callsBeforeTrunc + 1);
    assert.match(wa.sent.at(-1)!.text, /recorte menor/i);

    wa.audios.set('voice_gen_ref', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'Gera uma planilha do lote 42 do grupo Exportação', lang: 'pt', usage: { inputTokens: 200, audioInputTokens: 160, outputTokens: 25 } });
    llm.onRespond = async (input) => {
      assert.equal(input.model, GEMINI_MODEL);
      assert.equal(input.allowFile, true);
      return {
        text: 'Planilha pronta.', usage: { inputTokens: 500, outputTokens: 120 }, shouldConsolidate: false,
        generatedFile: { format: 'xlsx', fileName: 'Custos_Lote_42.xlsx', sheets: [{ name: 'Lote 42', headers: ['SKU', 'USD'], rows: [['00123', 4850]] }] },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'audio', audio: { seconds: 6, mimeType: 'audio/ogg', mediaRef: 'voice_gen_ref' }, timestamp: clock.now() + 4000 }))).status, 'replied');
    const sentDoc = wa.sentDocuments[0]!;
    assert.equal(sentDoc.doc.fileName, 'Custos_Lote_42.xlsx');
    assert.ok(readZipEntries(sentDoc.doc.bytes).has('xl/workbook.xml'));

    const storedDoc = store.getMessageByWaId(ICE_JID, sentDoc.waId)!;
    assert.equal(storedDoc.mediaRef, null);
    assert.ok(storedDoc.mediaExtract?.includes('Lote 42'));
    assert.ok(store.requestByResponseMessage(storedDoc.id)?.sources.includes(store.getMessageByWaId(groupId, 'g_fact_1')!.id));
    assert.equal(sink.lines.join('\n').includes('Custos_Lote_42.xlsx'), false);

    // Revoking ICE from group blocks both follow-up quoting storedDoc and mid-flight document send.
    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE_JID }] });
    llm.onRespond = async () => ({ text: 'Sem acesso.', usage: { inputTokens: 300, outputTokens: 20 }, shouldConsolidate: false });
    await engine.onMessage(makeDmMsg(ICE_JID, { text: 'Qual era o SKU daquela planilha?', quoted: { messageId: sentDoc.waId, sender: { jid: BOT_LID } }, timestamp: clock.now() + 5000 }));
    assert.equal(llm.respondCalls.at(-1)!.targets.some((t) => t.id === storedDoc.id), false);

    wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: ICE_JID }] });
    await engine.onMessage(makeGroupMsg(groupId, { chatName: 'Exportação', text: 'Lote 99 CIF US$ 7.200.', timestamp: clock.now() + 6000 }));
    llm.onRespond = async () => {
      wa.groups.set(groupId, [{ jid: BOT_JID }, { jid: AUTH_JID }]);
      await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE_JID }] });
      return {
        text: 'Planilha 99.', usage: { inputTokens: 400, outputTokens: 80 }, shouldConsolidate: false,
        generatedFile: { format: 'xlsx', fileName: 'Lote_99.xlsx', sheets: [{ name: 'L99', headers: ['SKU'], rows: [['00999']] }] },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: 'Gera uma planilha do lote 99 do grupo Exportação', timestamp: clock.now() + 7000 }))).status, 'denied');
    assert.equal(wa.sentDocuments.length, 1);
  });

  it('activates file generation for focused document translation/revision, own voice, FTS focus, and newest-first 24k budget while blocking forwarded audio', async () => {
    const { engine, wa, llm, clock, groupId } = setupFiles();
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 2, 2]);
    wa.mediaFiles.set('ref_contract', { bytes: pdfBytes, mimeType: 'application/pdf' });
    llm.onExtractMedia = async () => ({
      extract: 'Resumo: Contrato SP.\n---\nCláusula 2: Pagamento 30 dias.\nCláusula 3: Foro de São Paulo.',
      usage: { inputTokens: 900, outputTokens: 400 },
    });

    await engine.onMessage(makeDmMsg(ICE_JID, { messageId: 'dm_pdf_src', kind: 'document', media: { mimeType: 'application/pdf', fileName: 'Contrato_SP.pdf', fileBytes: 6, mediaRef: 'ref_contract' }, timestamp: clock.now() }));
    llm.onRespond = async (input) => {
      assert.equal(input.allowFile, true);
      assert.ok(input.context.some((m) => m.waId === 'dm_pdf_src' && m.mediaExtract?.includes('Foro de São Paulo')));
      return {
        text: '已生成中文版。', usage: { inputTokens: 1200, outputTokens: 450 }, shouldConsolidate: false,
        generatedFile: { format: 'docx', fileName: 'Contrato_SP_ZH.docx', document: { title: '合同', sections: [{ blocks: [{ type: 'paragraph', text: '第三条。' }] }] } },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: '发给我中文版', timestamp: clock.now() + 1000 }))).status, 'replied');
    const botDocWaId = wa.sentDocuments[0]!.waId;

    // Reply to bot-generated doc carries full source contract.
    llm.onRespond = async (input) => {
      assert.equal(input.allowFile, true);
      assert.ok(input.context.some((m) => m.waId === 'dm_pdf_src' && m.mediaExtract?.includes('Pagamento 30 dias')));
      return {
        text: '已修订。', usage: { inputTokens: 1300, outputTokens: 460 }, shouldConsolidate: false,
        generatedFile: { format: 'docx', fileName: 'Contrato_SP_v2.docx', document: { title: '修订', sections: [{ blocks: [{ type: 'paragraph', text: '15天。' }] }] } },
      };
    };
    assert.equal((await engine.onMessage(makeDmMsg(ICE_JID, { text: '改一下第3条', quoted: { messageId: botDocWaId, sender: { jid: BOT_LID } }, timestamp: clock.now() + 2000 }))).status, 'replied');

    // Own voice quoting doc activates allowFile; forwarded audio stays blocked.
    wa.audios.set('ref_own_v', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });
    wa.audios.set('ref_fwd_v', { bytes: new Uint8Array([4, 5, 6]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({ text: 'Me manda em português', lang: 'pt', usage: { inputTokens: 100, audioInputTokens: 80, outputTokens: 15 } });
    llm.onRespond = async () => ({ text: 'Resumo.', usage: { inputTokens: 300, outputTokens: 30 }, shouldConsolidate: false });

    await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'audio', audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'ref_own_v' }, quoted: { messageId: 'dm_pdf_src' }, timestamp: clock.now() + 3000 }));
    assert.equal(llm.respondCalls.at(-1)!.allowFile, true);
    await engine.onMessage(makeDmMsg(ICE_JID, { kind: 'audio', isForwarded: true, audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'ref_fwd_v' }, timestamp: clock.now() + 4000 }));
    assert.equal(llm.respondCalls.at(-1)!.allowFile, undefined);
    assert.equal(llm.respondCalls.at(-1)!.instruction, '');

    // Direct reply to bot explanation over two large docs prioritizes newest doc under 24k full-media budget.
    let seq = 0;
    wa.mediaFiles.set('ref_d3', { bytes: new Uint8Array([37, 80, 68, 70, 8, 3]), mimeType: 'application/pdf' });
    wa.mediaFiles.set('ref_d4', { bytes: new Uint8Array([37, 80, 68, 70, 8, 4]), mimeType: 'application/pdf' });
    llm.onExtractMedia = async () => ({
      extract: `Resumo: Doc ${++seq}.\n---\nEXTRA-${seq}-MARKER ` + '汉'.repeat(13_000),
      usage: { inputTokens: 800, outputTokens: 2000 },
    });
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_extra_3', kind: 'document', text: '@ICEstente', media: { mimeType: 'application/pdf', fileName: 'E3.pdf', fileBytes: 6, mediaRef: 'ref_d3' }, timestamp: clock.now() + 5000 }));
    await engine.onMessage(makeGroupMsg(groupId, { messageId: 'g_extra_4', kind: 'document', text: '@ICEstente', media: { mimeType: 'application/pdf', fileName: 'E4.pdf', fileBytes: 6, mediaRef: 'ref_d4' }, timestamp: clock.now() + 6000 }));
    const rExplain = await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente o que mudou nos arquivos?', timestamp: clock.now() + 7000 }));
    assert.equal(rExplain.status, 'replied');
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '发给我中文版', quoted: { messageId: rExplain.responseWaId, sender: { jid: BOT_LID } }, timestamp: clock.now() + 8000 }));
    const ctx = llm.respondCalls.at(-1)!.context;
    assert.equal(llm.respondCalls.at(-1)!.allowFile, true);
    assert.ok(ctx.find((m) => m.waId === 'g_extra_4')?.mediaExtract?.includes('EXTRA-2-MARKER'));
    assert.equal(ctx.find((m) => m.waId === 'g_extra_3')?.mediaExtract?.includes('EXTRA-1-MARKER'), false);
  });
});
