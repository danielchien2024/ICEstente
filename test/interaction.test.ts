import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyInteraction, resolveResponseLang, type BotIdentity } from '../src/domain/interaction.ts';
import type { InboundMessage } from '../src/domain/types.ts';
import { BOT_JID, BOT_LID } from './fakes.ts';

const bot: BotIdentity = {
  ids: new Set([BOT_JID, BOT_LID]),
  name: 'ICEstente',
};

function msg(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    chatId: '1203630001@g.us',
    chatType: 'group',
    messageId: 'm1',
    sender: { jid: '5511888880000@s.whatsapp.net' },
    timestamp: 1_700_000_000_000,
    kind: 'text',
    text: '',
    mentions: [],
    isForwarded: false,
    fromMe: false,
    ...overrides,
  };
}

describe('domain/interaction', () => {
  it('stays silent on non-trigger group messages, forwards, and stickers', () => {
    for (const text of ['Bom dia pessoal!', '今天下午三点开会', 'Alguém viu o ICEstente hoje?', '/status', 'email@ICEstente']) {
      assert.equal(classifyInteraction(msg({ text }), { bot, chatType: 'group' }).type, 'none', text);
    }
    assert.equal(classifyInteraction(msg({ text: '@ICEstente oi', isForwarded: true }), { bot, chatType: 'group' }).type, 'none');
    assert.equal(
      classifyInteraction(msg({ kind: 'sticker', quoted: { messageId: 'b1', sender: { jid: BOT_LID } } }), { bot, chatType: 'group' }).type,
      'none',
    );
  });

  it('classifies group mentions, help, and reply-to-bot continuations', () => {
    assert.deepEqual(
      classifyInteraction(msg({ text: '@ICEstente', mentions: [BOT_LID], quoted: { messageId: 'q1', text: '差不多' } }), { bot, chatType: 'group' }),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'quoted', waId: 'q1' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '@5511900000000', mentions: [BOT_JID] }), { bot, chatType: 'group' }),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' } },
    );
    assert.deepEqual(
      classifyInteraction(msg({ text: '@ICEstente traduza pro ICE', quoted: { messageId: 'q2' } }), { bot, chatType: 'group' }),
      { type: 'request', intent: 'ask', instruction: 'traduza pro ICE', target: { kind: 'quoted', waId: 'q2' } },
    );
    assert.deepEqual(classifyInteraction(msg({ text: '@ICEstente help' }), { bot, chatType: 'group' }), { type: 'help' });
    assert.deepEqual(classifyInteraction(msg({ text: '@5511900000000 HELP', mentions: [BOT_JID] }), { bot, chatType: 'group' }), { type: 'help' });
    assert.equal(classifyInteraction(msg({ text: '@ICEstente preciso de help' }), { bot, chatType: 'group' }).type, 'request');
    assert.deepEqual(
      classifyInteraction(msg({ text: 'e qual foi o valor?', quoted: { messageId: 'b1', sender: { jid: BOT_LID } } }), { bot, chatType: 'group' }),
      { type: 'request', intent: 'continue', instruction: 'e qual foi o valor?', target: { kind: 'quoted', waId: 'b1' } },
    );
  });

  it('classifies DM forwards, natural instructions, lone mentions, and ignores stickers', () => {
    const dmOpts = { bot, chatType: 'direct' as const };
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: 'teste encaminhado', isForwarded: true }), dmOpts), {
      type: 'request', intent: 'translate', instruction: '', target: { kind: 'self' },
    });
    assert.deepEqual(
      classifyInteraction(msg({ chatType: 'direct', kind: 'audio', audio: { seconds: 12, mimeType: 'audio/ogg', mediaRef: 'r1' }, isForwarded: true }), dmOpts),
      { type: 'request', intent: 'explain', instruction: '', target: { kind: 'self' } },
    );
    for (const text of ['Me explique melhor o último áudio', '这批货什么时候发？', 'help']) {
      assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text }), dmOpts), {
        type: 'request', intent: 'ask', instruction: text, target: { kind: 'none' },
      });
    }
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '@ICEstente help' }), dmOpts), { type: 'help' });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', text: '@ICEstente', mentions: [BOT_LID] }), dmOpts), {
      type: 'request', intent: 'explain', instruction: '', target: { kind: 'previous' },
    });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker' }), dmOpts), { type: 'none' });
    assert.deepEqual(classifyInteraction(msg({ chatType: 'direct', kind: 'sticker', isForwarded: true }), dmOpts), { type: 'none' });
  });

  it('resolves default response language for group lone mentions, questions, DM forwards, and dmLang fallback', () => {
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: 'o que ele falou em chinês?', chatType: 'group', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'zh' }), 'pt');
    assert.equal(resolveResponseLang({ intent: 'ask', instruction: '没听懂', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'group', dmLang: 'pt', requesterProfile: { pt: 1, zh: 9 }, targetLang: 'und' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'explain', instruction: '', chatType: 'direct', dmLang: 'zh', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '', chatType: 'direct', dmLang: 'pt', requesterProfile: { pt: 10, zh: 0 }, targetLang: 'pt' }), 'zh');
    assert.equal(resolveResponseLang({ intent: 'translate', instruction: '', chatType: 'direct', dmLang: 'zh', requesterProfile: { pt: 0, zh: 10 }, targetLang: 'zh' }), 'pt');
  });
});
