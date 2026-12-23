import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { crc32, inflateRawSync } from 'node:zlib';
import { SinoBridgeEngine } from '../src/app/engine.ts';
import { buildGeneratedFile } from '../src/app/file-generator.ts';
import { BudgetLedger } from '../src/budget/ledger.ts';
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
import type { InboundMessage } from '../src/domain/types.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { FakeClock, FakeLlm, FakeLogSink, FakeWhatsApp, makeTestConfig } from './fakes.ts';

const ICE = '5511999992222@s.whatsapp.net';
const AUTH = '5511999991111@s.whatsapp.net';

/** Minimal ZIP reader validating EOCD, central directory, local headers, and CRC-32 checksums. */
function readZipEntries(bytes: Uint8Array): Map<string, string> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP must contain EOCD signature');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const out = new Map<string, string>();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, 'valid central directory signature');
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

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `valid local header for ${name}`);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : method === 0 ? raw : assert.fail(`unexpected ZIP method ${method}`);
    assert.equal(data.byteLength, uncompSize, `uncompressed size mismatch for ${name}`);
    assert.equal(crc32(data) >>> 0, expectedCrc, `CRC-32 mismatch for ${name}`);
    out.set(name, data.toString('utf8'));
  }
  return out;
}

function setupStage2() {
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const clock = new FakeClock('2026-12-19T14:00:00Z');
  const wa = new FakeWhatsApp();
  wa.bot = { ids: wa.bot.ids, name: 'ICEstente' };
  const llm = new FakeLlm();
  const config = makeTestConfig({ BOT_NAME: 'ICEstente', ICE_ID: '5511999992222' });
  const budget = new BudgetLedger(':memory:', { monthlyBudgetUsd: config.monthlyBudgetUsd });
  const sink = new FakeLogSink({ logMessageContent: false, clock });
  const engine = new SinoBridgeEngine({ store, wa, llm, budget, config, clock, log: sink.logger });

  const groupId = '1203630600@g.us';
  wa.groups.set(groupId, [
    { jid: '5511900000000@s.whatsapp.net', phone: '5511900000000' },
    { jid: AUTH, phone: '5511999991111' },
    { jid: ICE, phone: '5511999992222' },
    { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
  ]);
  wa.groupNames.set(groupId, 'Exportação');
  return { db, store, clock, wa, llm, config, budget, sink, engine, groupId };
}

function grpMsg(groupId: string, overrides: Partial<InboundMessage>): InboundMessage {
  return {
    chatId: groupId,
    chatType: 'group',
    chatName: 'Exportação',
    messageId: `m_${Math.random().toString(36).slice(2, 8)}`,
    sender: { jid: AUTH, phone: '5511999991111' },
    senderName: 'Daniel',
    timestamp: Date.parse('2026-12-19T14:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

function dmIceMsg(id: string, overrides: Partial<InboundMessage>): InboundMessage {
  return {
    chatId: ICE,
    chatType: 'direct',
    messageId: id,
    sender: { jid: ICE, phone: '5511999992222' },
    senderName: 'ICE',
    timestamp: Date.parse('2026-12-19T14:00:00Z'),
    kind: 'text',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('Stage 2 on-demand file generation (offline)', () => {
  it('detects PT/ZH/EN file creation requests deterministically without triggering on ordinary reading questions', () => {
    assert.equal(FILE_GEN_MAX_OUTPUT_TOKENS, 16_384);

    const positives = [
      'gera uma planilha com os custos dos embarques',
      'exporta essa tabela em csv',
      'cria um documento word com o resumo',
      'faz um relatório em pdf',
      'por favor, planilha de preços dos containers',
      'quero uma planilha com os custos',
      'me manda um relatório do embarque',
      'me manda o arquivo',
      'me manda a planilha de custos',
      'manda pra mim o documento',
      'quero isso em excel',
      'preciso em pdf',
      '帮我做一个Excel表格汇总运费',
      '帮我一份表格',
      '发给我一份表格',
      '发给我这个文档',
      '把表格发给我',
      '生成一份装箱单',
      '导出',
      '导出成CSV',
      '整理成Word文档发给我',
      '做成PDF报告',
      'create a spreadsheet with the shipment costs',
      'export the table as csv',
      'generate an invoice and packing list',
      'draft a report document for the client',
      'send as a file',
      'send me a spreadsheet',
      'send me the spreadsheet',
      'please, a packing list for order 14',
      'put this into a spreadsheet',
      'build a sheet of SKUs',
    ];
    for (const q of positives) {
      assert.equal(detectFileGenerationIntent(q).active, true, `expected active for "${q}"`);
    }

    const negatives = [
      'qual o prazo confirmado?',
      'resuma o que o Wei falou ontem',
      'o que diz a fatura da Ana?',
      'qual o preco na planilha da alfandega?',
      'o que diz o pdf do contrato?',
      'confere a cláusula 3',
      'DEBORAH 说什么',
      'quero saber o total na planilha que a Ana mandou',
      'preciso conferir o pdf do contrato',
      'give me the price from the invoice',
      'what did Ana put in the spreadsheet?',
      'did Wei send the packing list yet?',
      'pode enviar o arquivo que o fornecedor mandou?',
      '他发了一份文件说了什么？',
      '他把文件发给我了，里面写什么？',
      'vamos exportar os contêineres na sexta',
      'when do we export the next batch to Santos?',
      'pdf do contrato chegou errado, avisa o Wei',
      'documento da alfândega está sem assinatura',
      'arquivo anexado está corrompido',
      'invoice 14 veio com valor errado',
      'planilha da alfândega tem erro na linha 3',
      '文件里写的交期是周五',
      '发给我中文版',
      'me manda em português',
      'corrige a cláusula 3',
    ];
    for (const q of negatives) {
      assert.equal(detectFileGenerationIntent(q).active, false, `unexpected active for "${q}"`);
    }

    // With document in focus: natural language-version/translation requests activate; pinpoint questions stay false.
    for (const q of ['发给我中文版', '给我葡语版', 'me manda em português', 'versão em chinês', 'me manda traduzido', 'traduz completo', 'send me the Portuguese version']) {
      assert.equal(detectFileGenerationIntent(q, { hasDocument: true }).active, true, `expected active with doc in focus for "${q}"`);
    }
    for (const q of ['qual o prazo na cláusula 3?', '第3条写了什么？', 'traduz a cláusula 3']) {
      assert.equal(detectFileGenerationIntent(q, { hasDocument: true }).active, false, `unexpected active with doc in focus for "${q}"`);
    }

    // Replying to bot-generated document: revision/adjustment requests activate; reading questions stay false.
    for (const q of ['corrige a cláusula 3', 'adiciona coluna de imposto', '改一下第3条', 'update the total']) {
      assert.equal(detectFileGenerationIntent(q, { replyToBotDocument: true }).active, true, `expected active on bot doc revision for "${q}"`);
    }
    for (const q of ['Qual era o SKU daquela planilha?', '第2行是什么意思？']) {
      assert.equal(detectFileGenerationIntent(q, { replyToBotDocument: true }).active, false, `unexpected active on bot doc question for "${q}"`);
    }

    assert.equal(detectFileGenerationIntent('exporta em csv').requestedCsv, true);
    assert.equal(detectFileGenerationIntent('导出成CSV').requestedCsv, true);
    assert.equal(detectFileGenerationIntent('gera uma planilha').requestedCsv, false);
  });

  it('builds valid native .csv, .xlsx, and .docx archives with CSV-only neutralization, OOXML compatibility, and strict caps', () => {
    // Filename & sheet tab sanitization (invalid chars, reserved History, >31 chars, duplicates).
    assert.equal(sanitizeFileName('../segredo/Custos:2026?.pdf', 'xlsx'), 'Custos 2026.xlsx');
    const used = new Set<string>();
    assert.equal(sanitizeSheetName('History', 0, used), 'Aba 1');
    assert.equal(sanitizeSheetName("'Custos/2026:*?[FOB]'", 1, used), 'Custos 2026 FOB');
    assert.ok(sanitizeSheetName('Planilha_Com_Nome_Muito_Longo_Para_Excel_12345', 2, used).length <= 31);
    assert.notEqual(sanitizeSheetName('Custos/2026:*?[FOB]', 3, used).toLowerCase(), 'custos 2026 fob');

    // 1. .csv: UTF-8 BOM, formula neutralization on exploits ONLY, never adding visible `'` to dashes/phones/signed values.
    const csvBuilt = buildGeneratedFile(
      {
        format: 'csv',
        fileName: 'Custos.csv',
        sheets: [
          {
            name: 'Dados',
            headers: ['SKU', '=Header', 'Contato', 'Ajuste'],
            rows: [
              ['00123', '=CMD|\' /C calc\'!A0', '+55 11 99999-1111', '-15%'],
              ['-', '+1+1', '+8613800138000', '-US$ 200'],
              ['--', '-SUM(A1:A2)', '\t@SUM(A1:A2)', '-R$ 1.250,00'],
              ['MSCU1234567', 'FOB, "Shenzhen"', null, -25],
            ],
          },
        ],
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
      assert.ok(csvText.includes('MSCU1234567,"FOB, ""Shenzhen""",,-25\r\n'));
    }

    // 2. .xlsx: multi-sheet ZIP, explicit RGB default font (no missing theme), NO `'` prefix on strings, XML control chars stripped.
    const xlsxBuilt = buildGeneratedFile(
      {
        format: 'csv', // without requestedCsv, defaults to .xlsx!
        fileName: 'Embarque_14.csv',
        requestedPdf: true,
        sheets: [
          {
            name: 'Resumo:FOB',
            headers: ['Código', 'Incoterm', 'Variação', 'Total USD'],
            rows: [
              ['00421', 'FOB Shenzhen\u0000\u0007', '-15%', 12500],
              ['=HYPERLINK("http://evil")', 'HS 8471.30.12', '-US$ 200', 320],
            ],
          },
          {
            name: 'Contatos',
            headers: ['Nome', 'Telefone', 'Obs'],
            rows: [['Wei', '+86 138 0013 8000', '--']],
          },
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
      for (const p of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/sharedStrings.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']) {
        assert.ok(zip.has(p), `missing ${p}`);
      }
      const styles = zip.get('xl/styles.xml')!;
      assert.equal(styles.includes('theme='), false, 'styles.xml must not reference missing theme');
      assert.ok(styles.includes('rgb="FF000000"'), 'default font must declare explicit RGB color');
      const sst = zip.get('xl/sharedStrings.xml')!;
      assert.equal(sst.includes('\u0000') || sst.includes('\u0007'), false, 'XML illegal control chars must be stripped');
      assert.ok(sst.includes('>00421<'), 'leading zeros preserved');
      assert.ok(sst.includes('>+86 138 0013 8000<') && sst.includes('>-15%<') && sst.includes('>-US$ 200<') && sst.includes('>--<'));
      assert.ok(sst.includes('>=HYPERLINK(&quot;http://evil&quot;)<'), 'xlsx shared strings stay inert without visible apostrophe');
      const ws1 = zip.get('xl/worksheets/sheet1.xml')!;
      assert.ok(ws1.includes('s="1" t="s"') && ws1.includes('s="2" t="s"') && ws1.includes('<v>12500</v>'));
    }

    // 3. .docx: valid OOXML with trailing paragraph after final table + model-signaled PDF export notice.
    const docxBuilt = buildGeneratedFile(
      {
        format: 'docx',
        fileName: 'Relatorio_Embarque.pdf',
        requestedPdf: true,
        document: {
          title: 'Relatório de Embarque 货柜报告',
          subtitle: 'Lote 42 · FOB Shenzhen',
          sections: [
            {
              heading: 'Resumo Executivo',
              blocks: [
                { type: 'paragraph', text: 'Linha 1\nLinha 2 com & <tag>\u0000.' },
                { type: 'bullet', text: 'Contêiner MSCU1234567' },
                { type: 'numbered', text: 'Confirmar BL' },
                { type: 'numbered', text: 'Liberar alfândega' },
                { type: 'table', headers: ['SKU', 'Qty'], rows: [['00123', 50]] },
              ],
            },
          ],
        },
      },
      { lang: 'zh', caption: '已生成报告。' },
    );
    assert.equal(docxBuilt.ok, true);
    if (docxBuilt.ok) {
      assert.equal(docxBuilt.file.fileName, 'Relatorio_Embarque.docx');
      assert.match(docxBuilt.file.caption, /PDF/);
      const zip = readZipEntries(docxBuilt.file.bytes);
      for (const p of ['[Content_Types].xml', 'word/document.xml', 'word/styles.xml', 'word/numbering.xml']) {
        assert.ok(zip.has(p), `missing ${p}`);
      }
      const docXml = zip.get('word/document.xml')!;
      assert.equal(docXml.includes('\u0000'), false);
      assert.ok(docXml.includes('Relatório de Embarque 货柜报告') && docXml.includes('<w:br/>') && docXml.includes('&amp; &lt;tag&gt;'));
      assert.ok(docXml.includes('<w:tblGrid>') && docXml.includes('<w:numId w:val="1"/>') && docXml.includes('<w:numId w:val="2"/>'));
      assert.ok(docXml.includes('</w:tbl><w:p/><w:sectPr>'), 'docx body ending with table must include trailing paragraph');
    }

    // 4. Strict safety caps (including cross-sheet 500-row total and 1 MB final size) rejected cleanly.
    const limitCases: Array<[string, GeneratedFileSpec, boolean]> = [
      ['sheets', { format: 'xlsx', fileName: 'x.xlsx', sheets: Array.from({ length: MAX_GENERATED_SHEETS + 1 }, (_, i) => ({ name: `S${i}`, headers: ['A'], rows: [['1']] })) }, false],
      ['sheet_rows', {
        format: 'xlsx',
        fileName: 'x.xlsx',
        sheets: [
          { name: 'A', headers: ['H'], rows: Array.from({ length: 260 }, () => ['v']) },
          { name: 'B', headers: ['H'], rows: Array.from({ length: 260 }, () => ['v']) },
        ],
      }, false],
      ['sheet_cols', { format: 'csv', fileName: 'x.csv', sheets: [{ name: 'A', headers: Array.from({ length: MAX_GENERATED_SHEET_COLS + 1 }, (_, i) => `C${i}`), rows: [] }] }, true],
      ['doc_sections', { format: 'docx', fileName: 'd.docx', document: { sections: Array.from({ length: MAX_GENERATED_DOC_SECTIONS + 1 }, () => ({ blocks: [{ type: 'paragraph', text: 'x' }] })) } }, false],
      ['doc_blocks', { format: 'docx', fileName: 'd.docx', document: { sections: [{ blocks: Array.from({ length: MAX_GENERATED_DOC_BLOCKS + 1 }, () => ({ type: 'paragraph', text: 'x' })) }] } }, false],
      ['file_bytes', { format: 'csv', fileName: 'big.csv', sheets: [{ name: 'A', headers: ['Col'], rows: Array.from({ length: 400 }, () => ['A'.repeat(3000)]) }] }, true],
    ];
    for (const [expectedDetail, spec, requestedCsv] of limitCases) {
      const res = buildGeneratedFile(spec, { lang: 'pt', caption: '', requestedCsv });
      assert.equal(res.ok, false, `expected cap rejection for ${expectedDetail}`);
      if (!res.ok) {
        assert.equal(res.reason, 'limit_exceeded');
        assert.equal(res.detail, expectedDetail);
      }
    }
    assert.equal(MAX_GENERATED_SHEET_ROWS, 500);
    assert.equal(MAX_GENERATED_FILE_BYTES, 1024 * 1024);
  });

  it('executes single-call generation in engine with false-positive fallback, voice trigger, MAX_TOKENS safety, DB summary, log privacy, and ICE revocation', async () => {
    const { engine, wa, llm, store, clock, sink, groupId } = setupStage2();

    // Seed group fact visible to ICE.
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_fact_1',
      sender: { jid: '8613800138000@s.whatsapp.net', phone: '8613800138000' },
      senderName: 'Wei',
      text: 'Lote 42: SKU 00123 FOB Shenzhen US$ 4.850, embarque dia 28.',
      timestamp: clock.now(),
    }));

    // 1. Ordinary question -> allowFile NOT enabled (0 extra schema/token overhead).
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_normal_q',
      text: '@ICEstente qual o valor do lote 42?',
      timestamp: clock.now() + 1000,
    }));
    assert.equal(llm.respondCalls.at(-1)?.allowFile, undefined);
    assert.equal(llm.respondCalls.at(-1)?.maxOutputTokens, 2048);

    // 2. False positive with allowFile -> responds in text only, 0 documents sent.
    llm.onRespond = async () => ({
      text: 'Não há planilha pendente; o valor é US$ 4.850.',
      usage: { inputTokens: 400, outputTokens: 40 },
      shouldConsolidate: false,
    });
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_false_pos',
      text: '@ICEstente precisa gerar uma planilha ou o resumo já basta?',
      timestamp: clock.now() + 2000,
    }));
    assert.equal(llm.respondCalls.at(-1)?.allowFile, true);
    assert.equal(llm.respondCalls.at(-1)?.maxOutputTokens, FILE_GEN_MAX_OUTPUT_TOKENS);
    assert.equal(wa.sentDocuments.length, 0);
    assert.equal(wa.sent.at(-1)?.text, 'Não há planilha pendente; o valor é US$ 4.850.');

    // 3. MAX_TOKENS in generation mode -> sends text notice asking for smaller slice, 0 documents sent, no retry!
    const callsBeforeTrunc = llm.respondCalls.length;
    llm.onRespond = async () => ({
      text: '',
      truncated: true,
      usage: { inputTokens: 600, outputTokens: FILE_GEN_MAX_OUTPUT_TOKENS },
    });
    const rTrunc = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_gen_trunc',
      text: '@ICEstente gera uma planilha completa do ano inteiro',
      timestamp: clock.now() + 3000,
    }));
    assert.equal(rTrunc.status, 'replied');
    assert.equal(llm.respondCalls.length, callsBeforeTrunc + 1, 'truncated file generation must not retry');
    assert.equal(wa.sentDocuments.length, 0);
    assert.match(wa.sent.at(-1)!.text, /recorte menor/i);

    // 4. Voice request in DM ICE generating .xlsx from group fact -> sends document, saves summary (NO binary bytes), preserves log privacy!
    wa.audios.set('voice_gen_ref', { bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({
      text: 'Gera uma planilha do lote 42 do grupo Exportação',
      lang: 'pt',
      usage: { inputTokens: 200, audioInputTokens: 160, outputTokens: 25 },
    });
    llm.onRespond = async (input) => {
      assert.equal(input.model, GEMINI_MODEL);
      assert.equal(input.allowFile, true);
      return {
        text: 'Planilha do lote 42 pronta.',
        usage: { inputTokens: 500, outputTokens: 120 },
        shouldConsolidate: false,
        generatedFile: {
          format: 'xlsx',
          fileName: 'Custos_Lote_42.xlsx',
          sheets: [{ name: 'Lote 42', headers: ['SKU', 'Incoterm', 'USD'], rows: [['00123', 'FOB Shenzhen', 4850]] }],
        },
      };
    };
    const rVoice = await engine.onMessage(dmIceMsg('dm_voice_gen', {
      kind: 'audio',
      audio: { seconds: 6, mimeType: 'audio/ogg', mediaRef: 'voice_gen_ref' },
      timestamp: clock.now() + 4000,
    }));
    assert.equal(rVoice.status, 'replied');
    assert.equal(wa.sentDocuments.length, 1);
    const sentDoc = wa.sentDocuments[0]!;
    assert.equal(sentDoc.doc.fileName, 'Custos_Lote_42.xlsx');
    assert.equal(sentDoc.doc.caption, 'Planilha do lote 42 pronta.');
    assert.ok(readZipEntries(sentDoc.doc.bytes).has('xl/workbook.xml'));

    // DB stores only metadata + compact summary (no binary bytes, no media_ref) linked to request sources!
    const storedDoc = store.getMessageByWaId(ICE, sentDoc.waId)!;
    assert.equal(storedDoc.kind, 'document');
    assert.equal(storedDoc.isBot, true);
    assert.equal(storedDoc.mediaName, 'Custos_Lote_42.xlsx');
    assert.equal(storedDoc.mediaRef, null);
    assert.equal(storedDoc.mediaStatus, 'done');
    assert.ok(storedDoc.mediaExtract?.includes('Lote 42'));
    assert.ok(store.requestByResponseMessage(storedDoc.id)?.sources.includes(store.getMessageByWaId(groupId, 'g_fact_1')!.id));

    // Logs must NEVER expose fileName, caption, or summary when LOG_MESSAGE_CONTENT=false!
    const allLogs = sink.lines.join('\n');
    assert.equal(allLogs.includes('Custos_Lote_42.xlsx'), false);
    assert.equal(allLogs.includes('Planilha do lote 42 pronta'), false);
    assert.equal(allLogs.includes('FOB Shenzhen'), false);

    // 5. Follow-up quoting generated document sees its compact summary; after ICE leaves group, access is revoked!
    llm.onRespond = async (input) => ({
      text: 'Atualizado.',
      usage: { inputTokens: 300, outputTokens: 20 },
      shouldConsolidate: false,
    });
    const rFollow = await engine.onMessage(dmIceMsg('dm_follow_doc', {
      text: 'Adiciona o frete depois?',
      quoted: { messageId: sentDoc.waId, sender: { jid: '999000111@lid' } },
      timestamp: clock.now() + 5000,
    }));
    assert.equal(rFollow.status, 'replied');
    assert.equal(llm.respondCalls.at(-1)?.targets[0]?.id, storedDoc.id);
    assert.ok(llm.respondCalls.at(-1)?.targets[0]?.mediaExtract?.includes('Lote 42'));

    // ICE leaves groupId -> follow-up quoting the generated document MUST NOT see storedDoc or groupId sources!
    wa.groups.set(groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }]);
    await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE }] });
    await engine.onMessage(dmIceMsg('dm_follow_revoked', {
      text: 'Qual era o SKU daquela planilha?',
      quoted: { messageId: sentDoc.waId, sender: { jid: '999000111@lid' } },
      timestamp: clock.now() + 6000,
    }));
    const lastCall = llm.respondCalls.at(-1)!;
    assert.equal(lastCall.targets.some((t) => t.id === storedDoc.id), false, 'revoked generated doc must be filtered out');
    assert.equal(lastCall.context.some((m) => m.chatId === groupId || m.id === storedDoc.id), false, 'revoked group sources must never leak');

    // 6. Mid-flight ICE removal right before sendDocument blocks sending (denied, 0 new documents)!
    wa.groups.set(groupId, [
      { jid: '5511900000000@s.whatsapp.net' },
      { jid: AUTH, phone: '5511999991111' },
      { jid: ICE, phone: '5511999992222' },
    ]);
    await engine.onParticipantsChanged(groupId, { action: 'add', participants: [{ jid: ICE }] });
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_fact_2',
      text: 'Lote 99: SKU 00999 CIF Santos US$ 7.200.',
      timestamp: clock.now() + 7000,
    }));
    const docsBefore = wa.sentDocuments.length;
    llm.onRespond = async () => {
      wa.groups.set(groupId, [{ jid: '5511900000000@s.whatsapp.net' }, { jid: AUTH, phone: '5511999991111' }]);
      await engine.onParticipantsChanged(groupId, { action: 'remove', participants: [{ jid: ICE }] });
      return {
        text: 'Planilha do lote 99.',
        usage: { inputTokens: 400, outputTokens: 80 },
        shouldConsolidate: false,
        generatedFile: {
          format: 'xlsx',
          fileName: 'Lote_99.xlsx',
          sheets: [{ name: 'Lote 99', headers: ['SKU'], rows: [['00999']] }],
        },
      };
    };
    const rMidRevoke = await engine.onMessage(dmIceMsg('dm_mid_revoke', {
      text: 'Gera uma planilha do lote 99 do grupo Exportação',
      timestamp: clock.now() + 8000,
    }));
    assert.equal(rMidRevoke.status, 'denied');
    assert.equal(wa.sentDocuments.length, docsBefore, 'must not send document after ICE loses group presence');
  });

  it('activates file generation for document-in-focus translations/revisions and own voice while keeping forwarded audio strictly blocked', async () => {
    const { engine, wa, llm, clock, groupId } = setupStage2();

    const pdfBytes = new Uint8Array([37, 80, 68, 70, 2, 2]);
    wa.mediaFiles.set('ref_contract', { bytes: pdfBytes, mimeType: 'application/pdf' });
    const fullContract =
      'Resumo: Contrato de prestação de serviços (3 cláusulas).\n---\n' +
      'Cláusula 1: Escopo integral.\nCláusula 2: Pagamento 30 dias.\nCláusula 3: Foro de São Paulo.';
    llm.onExtractMedia = async () => ({ extract: fullContract, usage: { inputTokens: 900, outputTokens: 400 } });

    // 1. Upload & explain PDF in DM ICE -> then natural "发给我中文版" (previous doc in focus) activates allowFile with FULL extract!
    await engine.onMessage(dmIceMsg('dm_pdf_src', {
      kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Contrato_SP.pdf', fileBytes: pdfBytes.byteLength, mediaRef: 'ref_contract' },
      timestamp: clock.now(),
    }));
    llm.onRespond = async (input) => {
      assert.equal(input.allowFile, true);
      assert.ok(input.context.some((m) => m.waId === 'dm_pdf_src' && m.mediaExtract?.includes('Foro de São Paulo')));
      return {
        text: '已生成完整中文版合同。',
        usage: { inputTokens: 1200, outputTokens: 450 },
        shouldConsolidate: false,
        generatedFile: {
          format: 'docx',
          fileName: 'Contrato_SP_ZH.docx',
          document: { title: '服务合同', sections: [{ heading: '条款', blocks: [{ type: 'paragraph', text: '第三条：圣保罗管辖。' }] }] },
        },
      };
    };
    const rZhVer = await engine.onMessage(dmIceMsg('dm_ask_zh_ver', { text: '发给我中文版', timestamp: clock.now() + 1000 }));
    assert.equal(rZhVer.status, 'replied');
    assert.equal(wa.sentDocuments.length, 1);
    const botDocWaId = wa.sentDocuments[0]!.waId;

    // 2. Replying to bot-generated .docx asking for adjustment activates allowFile AND carries full source contract!
    llm.onRespond = async (input) => {
      assert.equal(input.allowFile, true);
      assert.ok(input.context.some((m) => m.waId === 'dm_pdf_src' && m.mediaExtract?.includes('Pagamento 30 dias')));
      return {
        text: '已按要求修改第三条。',
        usage: { inputTokens: 1300, outputTokens: 460 },
        shouldConsolidate: false,
        generatedFile: {
          format: 'docx',
          fileName: 'Contrato_SP_ZH_v2.docx',
          document: { title: '服务合同（修订）', sections: [{ heading: '条款', blocks: [{ type: 'paragraph', text: '第三条：15天付款。' }] }] },
        },
      };
    };
    const rRevise = await engine.onMessage(dmIceMsg('dm_revise_doc', {
      text: '改一下第3条付款改为15天',
      quoted: { messageId: botDocWaId, sender: { jid: '999000111@lid' } },
      timestamp: clock.now() + 2000,
    }));
    assert.equal(rRevise.status, 'replied');
    assert.equal(wa.sentDocuments.length, 2);

    // 3. Own non-forwarded voice quoting a group document ("me manda em português") activates allowFile as instruction;
    //    forwarded audio with the EXACT same speech stays strictly a content target (allowFile undefined, instruction empty)!
    wa.mediaFiles.set('ref_grp_pdf', { bytes: new Uint8Array([37, 80, 68, 70, 3, 3]), mimeType: 'application/pdf' });
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_doc_focus',
      kind: 'document',
      media: { mimeType: 'application/pdf', fileName: 'Cotacao_ZH.pdf', fileBytes: 6, mediaRef: 'ref_grp_pdf' },
      timestamp: clock.now() + 3000,
    }));
    wa.audios.set('ref_own_voice', { bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/ogg' });
    wa.audios.set('ref_fwd_voice', { bytes: new Uint8Array([4, 5, 6]), mimeType: 'audio/ogg' });
    llm.onTranscribe = async () => ({
      text: 'Me manda em português',
      lang: 'pt',
      usage: { inputTokens: 100, audioInputTokens: 80, outputTokens: 15 },
    });
    llm.onRespond = async () => ({
      text: 'Resumo em texto.',
      usage: { inputTokens: 300, outputTokens: 30 },
      shouldConsolidate: false,
    });

    await engine.onMessage(dmIceMsg('dm_own_voice_doc', {
      kind: 'audio',
      audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'ref_own_voice' },
      quoted: { messageId: 'dm_pdf_src' },
      timestamp: clock.now() + 4000,
    }));
    const ownCall = llm.respondCalls.at(-1)!;
    assert.equal(ownCall.instruction, 'Me manda em português');
    assert.equal(ownCall.allowFile, true);

    await engine.onMessage(dmIceMsg('dm_fwd_voice_doc', {
      kind: 'audio',
      isForwarded: true,
      audio: { seconds: 3, mimeType: 'audio/ogg', mediaRef: 'ref_fwd_voice' },
      timestamp: clock.now() + 5000,
    }));
    const fwdCall = llm.respondCalls.at(-1)!;
    assert.equal(fwdCall.instruction, '', 'forwarded audio must never act as user instruction');
    assert.equal(fwdCall.allowFile, undefined, 'forwarded audio must never activate file generation');
    assert.equal(fwdCall.targets[0]?.waId, 'dm_fwd_voice_doc');

    // 4. Document promoted via FTS search (unquoted, after filler chat) activates allowFile with full content;
    //    replying directly to the bot's text explanation about multiple documents prioritizes the newest document first!
    const oldBig = 'Resumo: Contrato antigo.\n---\nANTIGO-99 ' + 'A'.repeat(28_000);
    const newBig = 'Resumo: Contrato novo Z88-UNIQUE.\n---\nNOVO-Z88-UNIQUE ' + 'B'.repeat(28_000);
    wa.mediaFiles.set('ref_old_doc', { bytes: new Uint8Array([37, 80, 68, 70, 8, 1]), mimeType: 'application/pdf' });
    wa.mediaFiles.set('ref_new_doc', { bytes: new Uint8Array([37, 80, 68, 70, 8, 2]), mimeType: 'application/pdf' });
    let extractIdx = 0;
    llm.onExtractMedia = async () => ({
      extract: ++extractIdx === 1 ? oldBig : newBig,
      usage: { inputTokens: 800, outputTokens: 2000 },
    });
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_old_big',
      kind: 'document',
      text: '@ICEstente',
      media: { mimeType: 'application/pdf', fileName: 'Antigo.pdf', fileBytes: 6, mediaRef: 'ref_old_doc' },
      timestamp: clock.now() + 6000,
    }));
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_new_big',
      kind: 'document',
      text: '@ICEstente',
      media: { mimeType: 'application/pdf', fileName: 'Novo.pdf', fileBytes: 6, mediaRef: 'ref_new_doc' },
      timestamp: clock.now() + 7000,
    }));
    await engine.onMessage(grpMsg(groupId, { messageId: 'g_filler', text: 'Beleza, combinado.', timestamp: clock.now() + 8000 }));

    // 4a. Unquoted question matching Z88-UNIQUE via FTS promotes Novo.pdf -> document in focus -> allowFile = true!
    llm.onSelectMedia = async () => ({ selectedIds: [], usage: { inputTokens: 100, outputTokens: 10 } });
    const rFtsDoc = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_fts_translate',
      text: '@ICEstente me manda em chinês o Z88-UNIQUE',
      timestamp: clock.now() + 9000,
    }));
    assert.equal(rFtsDoc.status, 'replied');
    const ftsDocCall = llm.respondCalls.at(-1)!;
    assert.equal(ftsDocCall.allowFile, true, 'FTS-promoted document must count as document in focus');
    assert.ok(ftsDocCall.context.some((m) => m.waId === 'g_new_big' && m.mediaExtract?.includes('NOVO-Z88-UNIQUE')));

    // 4b. Bot explains two large documents in text (13k Han tokens each); replying directly to that bot explanation
    //     asking "发给我中文版" activates allowFile and prioritizes the NEWEST document under the 24k full-media budget!
    wa.mediaFiles.set('ref_doc_3', { bytes: new Uint8Array([37, 80, 68, 70, 8, 3]), mimeType: 'application/pdf' });
    wa.mediaFiles.set('ref_doc_4', { bytes: new Uint8Array([37, 80, 68, 70, 8, 4]), mimeType: 'application/pdf' });
    let extraSeq = 0;
    llm.onExtractMedia = async () => ({
      extract: `Resumo: Doc extra ${++extraSeq}.\n---\nEXTRA-${extraSeq}-MARKER ` + '汉'.repeat(13_000),
      usage: { inputTokens: 800, outputTokens: 2000 },
    });
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_extra_3',
      kind: 'document',
      text: '@ICEstente',
      media: { mimeType: 'application/pdf', fileName: 'Extra3.pdf', fileBytes: 6, mediaRef: 'ref_doc_3' },
      timestamp: clock.now() + 11_000,
    }));
    await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_extra_4',
      kind: 'document',
      text: '@ICEstente',
      media: { mimeType: 'application/pdf', fileName: 'Extra4.pdf', fileBytes: 6, mediaRef: 'ref_doc_4' },
      timestamp: clock.now() + 12_000,
    }));
    const rExplainRecent = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_explain_recent',
      text: '@ICEstente o que mudou entre os arquivos?',
      timestamp: clock.now() + 13_000,
    }));
    assert.equal(rExplainRecent.status, 'replied');
    const recentExplainWaId = rExplainRecent.status === 'replied' ? rExplainRecent.responseWaId : '';

    const rReplyExplain = await engine.onMessage(grpMsg(groupId, {
      messageId: 'g_reply_explain',
      text: '发给我中文版',
      quoted: { messageId: recentExplainWaId, sender: { jid: '999000111@lid' } },
      timestamp: clock.now() + 14_000,
    }));
    assert.equal(rReplyExplain.status, 'replied');
    const replyExplainCall = llm.respondCalls.at(-1)!;
    assert.equal(replyExplainCall.allowFile, true, 'direct reply to bot explanation about a document must count as document in focus');
    const extra4InCtx = replyExplainCall.context.find((m) => m.waId === 'g_extra_4');
    const extra3InCtx = replyExplainCall.context.find((m) => m.waId === 'g_extra_3');
    assert.ok(extra4InCtx?.mediaExtract?.includes('EXTRA-2-MARKER'), 'newest prior source document must be promoted first');
    assert.equal(extra3InCtx?.mediaExtract?.includes('EXTRA-1-MARKER'), false, 'older document beyond 24k full-media budget stays as summary');
  });
});
