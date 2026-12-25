import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, type GenerateContentResponse } from '@google/genai';
import { extractTruncatedRespondJson, extractUsage, GeminiLlmAdapter, mapGeminiError, type GeminiModelsClient } from '../src/ai/gemini.ts';
import { buildRespondUserPrompt } from '../src/ai/prompts.ts';
import { LlmError, type RespondInput } from '../src/app/ports.ts';
import { GEMINI_MEDIA_MODEL, GEMINI_MODEL } from '../src/budget.ts';
import { makeStoredMsg } from './fakes.ts';

const sampleMsg = makeStoredMsg();
const base: RespondInput = {
  chatId: sampleMsg.chatId, chatType: 'group', chatName: 'Test', intent: 'explain', instruction: '',
  responseLang: 'pt', requesterName: null, targets: [sampleMsg], context: [sampleMsg],
  targetUnavailable: false, quotedFallbackText: null, model: GEMINI_MODEL, maxOutputTokens: 2048,
};

function fakeRes(text: string, usage?: GenerateContentResponse['usageMetadata'], finishReason?: string): GenerateContentResponse {
  return {
    text,
    ...(usage ? { usageMetadata: usage } : {}),
    ...(finishReason ? { candidates: [{ finishReason }] } : {}),
  } as unknown as GenerateContentResponse;
}

describe('Gemini adapter & structured outputs (offline)', () => {
  it('extracts audio/thoughts usage with fallback and maps HTTP/timeout errors accurately', () => {
    assert.deepEqual(
      extractUsage(
        fakeRes('ok', {
          promptTokenCount: 1000, candidatesTokenCount: 120, thoughtsTokenCount: 80,
          promptTokensDetails: [{ modality: 'AUDIO' as never, tokenCount: 750 }],
        }),
        { inputTokens: 100, outputTokens: 50 },
      ),
      { inputTokens: 1000, audioInputTokens: 750, outputTokens: 200, thoughtsTokens: 80 },
    );
    assert.deepEqual(extractUsage(fakeRes('x'), { inputTokens: 100, outputTokens: 50 }), { estimated: true, inputTokens: 100, outputTokens: 50 });

    const e429 = mapGeminiError(new ApiError({ status: 429, message: 'quota' }));
    assert.equal(e429.retryable, true);
    assert.equal(e429.possiblyBilled, false);
    const e400 = mapGeminiError(new ApiError({ status: 400, message: 'bad' }));
    assert.equal(e400.retryable, false);
    assert.equal(e400.possiblyBilled, false);
    const e503 = mapGeminiError(new ApiError({ status: 503, message: 'down' }));
    assert.equal(e503.retryable, true);
    assert.equal(e503.possiblyBilled, true);
    const eTimeout = mapGeminiError(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    assert.equal(eTimeout.retryable, true);
    assert.equal(eTimeout.possiblyBilled, true);
  });

  it('uses LOW for interactive/media calls and MEDIUM for consolidate, projecting unified mediaText accurately', async () => {
    const calls: Array<{ model: string; level: unknown; contents: unknown }> = [];
    const client: GeminiModelsClient = {
      async generateContent(params) {
        calls.push({ model: params.model, level: params.config?.thinkingConfig?.thinkingLevel, contents: params.contents });
        if (params.config?.thinkingConfig?.thinkingLevel === 'MEDIUM') return fakeRes('{"notes":null}');
        if (params.model === GEMINI_MEDIA_MODEL) return fakeRes('Resumo\n---\nCorpo');
        return fakeRes(JSON.stringify({ text: '明天见', lang: 'zh', selectedIds: [2, 999, 1] }));
      },
    };
    const adapter = new GeminiLlmAdapter({ client, timeZone: 'America/Sao_Paulo' });

    const tr = await adapter.transcribe({ audio: new Uint8Array([1, 2]), mimeType: 'audio/ogg', model: GEMINI_MODEL, maxOutputTokens: 256 });
    assert.equal(tr.lang, 'zh');

    const ex = await adapter.extractMedia({ kind: 'document', mimeType: 'application/pdf', data: new Uint8Array([1]), model: GEMINI_MEDIA_MODEL, maxOutputTokens: 2048 });
    assert.ok(ex.extract.includes('Corpo'));

    const sel = await adapter.selectMedia({
      query: 'fatura', recentContext: [], maxSelect: 1, model: GEMINI_MODEL, maxOutputTokens: 128,
      candidates: [{ id: 2, date: '2026-12-10 10:00', sender: 'Ana', kind: 'document', fileName: 'f.pdf', mimeType: 'application/pdf', bytes: 10, caption: null }],
    });
    assert.deepEqual(sel.selectedIds, [2]);

    const audioMsg = makeStoredMsg({ id: 2, kind: 'audio', text: null, mediaText: 'Áudio falado', mediaStatus: 'done' });
    const docMsg = makeStoredMsg({ id: 3, kind: 'document', text: 'Legenda', mediaText: 'Resumo doc', mediaName: 'a.pdf', mediaStatus: 'done' });
    await adapter.consolidate({ scope: 'group', notes: [], messages: [audioMsg, docMsg], model: GEMINI_MODEL, maxOutputTokens: 512 });

    assert.deepEqual(calls.map((c) => c.level), ['LOW', 'LOW', 'LOW', 'MEDIUM']);
    const consPayload = JSON.parse(String(calls[3]!.contents)) as { messages: Array<{ transcript: string | null; mediaExtract?: string }> };
    assert.equal(consPayload.messages[0]?.transcript, 'Áudio falado');
    assert.equal(consPayload.messages[0]?.mediaExtract, undefined);
    assert.equal(consPayload.messages[1]?.transcript, null);
    assert.equal(consPayload.messages[1]?.mediaExtract, 'Resumo doc');

    // Prompt separates target from context without duplicating target inside <CONVERSATION_CONTEXT>.
    const prompt = buildRespondUserPrompt({ ...base, targets: [audioMsg], context: [sampleMsg, audioMsg] });
    const ctxBlock = prompt.slice(prompt.indexOf('<CONVERSATION_CONTEXT>'), prompt.indexOf('</CONVERSATION_CONTEXT>'));
    assert.equal(ctxBlock.includes(`#${audioMsg.id}`), false);
    assert.ok(prompt.includes('[transcrição do áudio]: Áudio falado'));
  });

  it('handles structured checkMemory/allowFile/allowSchedule responses and MAX_TOKENS truncation recovery', async () => {
    assert.deepEqual(
      extractTruncatedRespondJson('{"shouldConsolidate":true,"reply":"Linha 1\\nLinha 2 sem fechar'),
      { text: 'Linha 1\nLinha 2 sem fechar', shouldConsolidate: true },
    );

    const queue: GenerateContentResponse[] = [
      fakeRes('{"shouldConsolidate":true,"reply":"Texto cortado\\nparte 2', undefined, 'MAX_TOKENS'),
      fakeRes('{"reply":"incompleto","file":{"format":"docx"', undefined, 'MAX_TOKENS'),
      fakeRes(JSON.stringify({
        shouldConsolidate: false,
        reply: 'Ok.',
        schedule: { targetChatId: 'g@g.us', text: 'Oi', sendAt: null },
      })),
      fakeRes('{"text":"cut', undefined, 'MAX_TOKENS'),
    ];
    const adapter = new GeminiLlmAdapter({ client: { async generateContent() { return queue.shift()!; } } });

    const r1 = await adapter.respond({ ...base, checkMemory: true });
    assert.equal(r1.truncated, true);
    assert.equal(r1.shouldConsolidate, true);
    assert.equal(r1.text, 'Texto cortado\nparte 2');

    const r2 = await adapter.respond({ ...base, allowFile: true });
    assert.equal(r2.truncated, true);
    assert.equal(r2.text, '');

    const r3 = await adapter.respond({
      ...base, checkMemory: true,
      scheduleTargets: [{ chatId: 'g@g.us', type: 'group', name: 'Grupo' }],
      currentTimeMs: Date.UTC(2026, 11, 14, 15, 0),
    });
    assert.deepEqual(r3.scheduledMessage, { targetChatId: 'g@g.us', text: 'Oi', sendAt: null });

    await assert.rejects(
      () => adapter.transcribe({ audio: new Uint8Array([1]), mimeType: 'audio/ogg', model: GEMINI_MODEL, maxOutputTokens: 128 }),
      (err: unknown) => err instanceof LlmError && err.message.includes('MAX_TOKENS'),
    );
  });
});
