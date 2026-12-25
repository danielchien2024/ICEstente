import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildGeneratedFile,
  detectFileGenerationIntent,
  MAX_GENERATED_SHEET_ROWS,
  neutralizeCsvText,
  sanitizeFileName,
  sanitizeSheetName,
} from '../src/domain/file-gen.ts';
import { buildFtsQuery } from '../src/memory/retrieval.ts';
import { AUTH_JID, BOT_JID, createTestEngine, FRIEND_JID, ICE_JID, makeDmMsg, makeGroupMsg } from './fakes.ts';

describe('On-demand file generation (offline)', () => {
  it('detects file intent, neutralizes CSV formulas, sanitizes names/tabs, and builds valid .csv/.xlsx/.docx under caps', () => {
    assert.equal(detectFileGenerationIntent('Qual foi o preço?').active, false);
    assert.equal(detectFileGenerationIntent('Gera uma planilha de fretes').active, true);
    assert.equal(detectFileGenerationIntent('Exporta em CSV').requestedCsv, true);
    assert.equal(detectFileGenerationIntent('Traduz para chinês', { hasDocument: true }).active, true);

    assert.equal(neutralizeCsvText('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(neutralizeCsvText('+55 11 99999-1111'), '+55 11 99999-1111');
    assert.equal(neutralizeCsvText('-15%'), '-15%');
    assert.equal(sanitizeFileName('../a/b:c?.pdf', 'docx'), 'b c.docx');
    const used = new Set<string>();
    assert.equal(sanitizeSheetName('History', 0, used), 'Aba 1');
    assert.equal(sanitizeSheetName('Aba 1', 1, used), 'Aba 1 (2)');

    const xlsx = buildGeneratedFile(
      { format: 'csv', fileName: 'Fretes.csv', requestedPdf: true, sheets: [{ name: 'Resumo', headers: ['Item', 'Valor'], rows: [['A', 1200]] }] },
      { lang: 'pt', caption: 'Segue.', requestedCsv: false },
    );
    assert.equal(xlsx.ok, true);
    if (xlsx.ok) {
      assert.equal(xlsx.file.format, 'xlsx');
      assert.equal(xlsx.file.bytes[0], 0x50); // ZIP magic PK
      assert.match(xlsx.file.caption, /\.xlsx.*PDF/);
    }

    const csv = buildGeneratedFile(
      { format: 'csv', fileName: 'Dados.csv', sheets: [{ name: 'S', headers: ['F'], rows: [['=CMD()']] }] },
      { lang: 'pt', caption: 'CSV', requestedCsv: true },
    );
    assert.equal(csv.ok, true);
    if (csv.ok) assert.ok(new TextDecoder().decode(csv.file.bytes).includes("'=CMD()"));

    const docx = buildGeneratedFile(
      {
        format: 'docx', fileName: 'Relatorio.docx',
        document: { title: 'Resumo', sections: [{ heading: '1', blocks: [{ type: 'paragraph', text: 'Texto' }, { type: 'table', headers: ['A'], rows: [['B']] }] }] },
      },
      { lang: 'zh', caption: '文档已生成' },
    );
    assert.equal(docx.ok, true);
    if (docx.ok) assert.equal(docx.file.bytes[0], 0x50);

    const over = buildGeneratedFile(
      { format: 'xlsx', fileName: 'Big.xlsx', sheets: [{ name: 'S', headers: ['A'], rows: Array.from({ length: MAX_GENERATED_SHEET_ROWS + 1 }, () => ['x']) }] },
      { lang: 'pt', caption: '' },
    );
    assert.equal(over.ok, false);
    if (!over.ok) assert.equal(over.reason, 'limit_exceeded');
  });

  it('executes single-call generation, stores bot summary outside FTS5/hash, handles MAX_TOKENS/false-positives, and activates on focused docs', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = createTestEngine({
      initialIso: '2026-12-18T14:00:00Z',
      groupName: 'Logística',
      env: { ICE_ID: '5511999992222' },
      members: [{ jid: BOT_JID }, { jid: AUTH_JID }, { jid: ICE_JID }, { jid: FRIEND_JID }],
    });

    // 1. False-positive keyword returns plain text when model sets file: null.
    llm.onRespond = async (inp) => {
      assert.equal(inp.allowFile, true);
      return { text: 'Foi o contrato de terça.', shouldConsolidate: false, usage: { inputTokens: 300, outputTokens: 40 } };
    };
    await engine.onMessage(makeGroupMsg(groupId, { sender: { jid: AUTH_JID }, text: '@ICEstente qual documento fechamos?', timestamp: clock.now() }));
    assert.equal(wa.sentDocuments.length, 0);
    assert.equal(wa.sent.at(-1)?.text, 'Foi o contrato de terça.');

    // 2. MAX_TOKENS in file mode returns safe text warning without sending partial binary.
    llm.onRespond = async () => ({ text: '', truncated: true, usage: { inputTokens: 300, outputTokens: 16384 } });
    await engine.onMessage(makeDmMsg(AUTH_JID, { text: 'Gere uma planilha completa', timestamp: clock.now() + 1000 }));
    assert.equal(wa.sentDocuments.length, 0);
    assert.match(wa.sent.at(-1)!.text, /grande demais/);

    // 3. Focused document upload + follow-up generates .docx, stores compact summary (is_bot=1) outside FTS5, and redacts logs.
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45]);
    wa.mediaFiles.set('ref_pdf', { bytes: pdfBytes, mimeType: 'application/pdf' });
    llm.onExtractMedia = async () => ({ extract: 'Resumo contrato\n---\nCláusula 1: prazo 15 dias.', usage: { inputTokens: 500, outputTokens: 100 } });
    llm.onRespond = async (inp) => ({
      text: 'Contrato traduzido.',
      shouldConsolidate: false,
      ...(inp.allowFile
        ? {
            generatedFile: {
              format: 'docx' as const,
              fileName: 'Contrato_ZH.docx',
              document: { title: '合同', sections: [{ blocks: [{ type: 'paragraph' as const, text: '第一条：15天。' }] }] },
            },
          }
        : {}),
      usage: { inputTokens: 600, outputTokens: 200 },
    });

    await engine.onMessage(makeDmMsg(ICE_JID, {
      messageId: 'd_in', kind: 'document', text: 'Traduz para chinês',
      media: { mimeType: 'application/pdf', fileName: 'Contrato.pdf', fileBytes: 5, mediaRef: 'ref_pdf' },
      timestamp: clock.now() + 2000,
    }));
    assert.equal(wa.sentDocuments.length, 1);
    assert.equal(wa.sentDocuments[0]!.doc.fileName, 'Contrato_ZH.docx');
    const botDoc = store.getMessageByWaId(ICE_JID, wa.sentDocuments[0]!.waId)!;
    assert.equal(botDoc.isBot, true);
    assert.equal(botDoc.mediaStatus, 'done');
    assert.match(botDoc.mediaText ?? '', /Arquivo gerado \(DOCX\)/);
    assert.equal(store.search(ICE_JID, buildFtsQuery(['第一条'])!, 5).length, 0);
    assert.equal(sink.lines.join('\n').includes('Contrato_ZH.docx'), false);
  });
});
