import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyInteraction, introReply, normalizeFeedbackEmoji, resolveResponseLang, type BotIdentity } from '../src/domain/interaction.ts';
import { detectLang, estimateTokens, fold, parseHashIdList, resolvePersonalLang, sliceUtf16Safe, truncate } from '../src/domain/text.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { BOT_JID, BOT_LID } from './fakes.ts';

const bot: BotIdentity = { ids: new Set([BOT_JID, BOT_LID]), name: 'ICEstente' };

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    chatId: '1203630001@g.us', chatType: 'group', messageId: 'm1',
    sender: { jid: '5511888880000@s.whatsapp.net' }, timestamp: 1_700_000_000_000,
    kind: 'text', text: '', mentions: [], isForwarded: false, fromMe: false,
    ...overrides,
  };
}

describe('domain/text & domain/interaction', () => {
  it('detects pt, zh, code-switching, and und accurately and handles text/ID utilities', () => {
    const ptSamples = [
      'Bom dia pessoal, qual o valor do frete aéreo para São Paulo?',
      'o que é 发票?', 'traduz 合同 por favor', 'eles sempre falam 差不多, o que quer dizer?',
      'mandei o código do WeChat dele',
    ];
    const zhSamples = [
      '深圳的供应商昨天下午寄出了样品。', '合同', '钱',
      '这是 WhatsApp 吗？', '把那个 PDF 发给我', '我明天去 São Paulo 出差', '刚收到 DHL 的快递单号',
    ];
    for (const s of ptSamples) assert.equal(detectLang(s), 'pt', s);
    for (const s of zhSamples) assert.equal(detectLang(s), 'zh', s);
    for (const s of ['', '   ', '?', '12345', '👍👍', 'a', null, undefined]) assert.equal(detectLang(s), 'und');

    assert.ok(estimateTokens('合同明天签') >= 5 && estimateTokens('olá mundo') >= 2);
    assert.equal(fold('Tradução e Reuniões'), 'traducao e reunioes');
    assert.equal(sliceUtf16Safe('ab😀cd', 3), 'ab');
    assert.equal(truncate('abcdef', 4), 'abc…');
    assert.deepEqual(parseHashIdList('#2, 1 #2 3'), [2, 1, 3]);
    assert.deepEqual(parseHashIdList('1 abc'), []);
    assert.equal(resolvePersonalLang({ text: '中文任务', profile: { pt: 5, zh: 0 }, defaultLang: 'pt' }), 'zh');
    assert.equal(resolvePersonalLang({ profile: { pt: 3, zh: 1 }, defaultLang: 'zh' }), 'pt');
    assert.equal(resolvePersonalLang({ profile: null, defaultLang: 'zh' }), 'zh');
  });

  it('classifies group mentions, group-only help (@bot help & @bot /help), DM triggers without help, and feedback emojis', () => {
    for (const text of ['Bom dia!', '今天开会', '/status', 'email@ICEstente']) {
      assert.equal(classifyInteraction(msg({ text }), { bot, chatType: 'group' }).type, 'none', text);
    }
    assert.equal(classifyInteraction(msg({ text: '@ICEstente oi', isForwarded: true }), { bot, chatType: 'group' }).type, 'none');
    assert.equal(classifyInteraction(msg({ kind: 'sticker', quoted: { messageId: 'b1', sender: { jid: BOT_LID } } }), { bot, chatType: 'group' }).type, 'none');

    // Group triggers
    assert.deepEqual(classifyInteraction(msg({ text: '@ICEstente', mentions: [BOT_LID] }), { bot, chatType: 'group' }), {
      type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' },
    });
    assert.deepEqual(classifyInteraction(msg({ text: '@ICEstente help' }), { bot, chatType: 'group' }), { type: 'help' });
    assert.deepEqual(classifyInteraction(msg({ text: '@5511900000000 /HELP', mentions: [BOT_JID] }), { bot, chatType: 'group' }), { type: 'help' });
    assert.equal(classifyInteraction(msg({ text: '@ICEstente preciso de help' }), { bot, chatType: 'group' }).type, 'request');
    assert.deepEqual(
      classifyInteraction(msg({ text: 'e o valor?', quoted: { messageId: 'b1', sender: { jid: BOT_LID } } }), { bot, chatType: 'group' }),
      { type: 'request', intent: 'continue', instruction: 'e o valor?', target: { kind: 'quoted', waId: 'b1' } },
    );

    // DM triggers: NO help trigger even with @bot help or /help
    const dmOpts = { bot, chatType: 'direct' as const };
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 'teste', isForwarded: true }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '', target: { kind: 'self' },
    });
    for (const text of ['@ICEstente help', '@ICEstente /help', '/help', 'help']) {
      const res = classifyInteraction(msg({ chatType: 'direct', text }), dmOpts);
      assert.equal(res.type, 'request', text);
      assert.equal(res.intent, 'ask', text);
    }
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '@ICEstente', mentions: [BOT_LID] }), dmOpts), {
      type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' },
    });
    assert.equal(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker' }), dmOpts).type, 'none');

    // Intro copy stays pt-BR group-focused and shows only *@<bot> help*
    const intro = introReply('ICEstente');
    assert.match(intro, /\*@ICEstente help\*/);
    assert.equal(/\/help|\/t\b|\/ok\b|\/s\b|\/sx\b/.test(intro), false);

    // Feedback emojis
    assert.equal(normalizeFeedbackEmoji('👍🏽'), '👍');
    assert.equal(normalizeFeedbackEmoji('👎'), '👎');
    assert.equal(normalizeFeedbackEmoji('❤️'), null);
  });

  it('resolves response language for group lone mentions, questions, DM forwards, and dmLang fallback', () => {
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: '没听懂', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '', chatType: 'direct', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'direct', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
  });
});
