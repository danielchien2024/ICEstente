import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuthService } from '../src/app/auth-service.ts';
import { evaluateGroupAccess, isAuthorizer, normalizeJid, normalizePhone } from '../src/domain/identity.ts';
import { openDatabase } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { AUTH_JID, BOT_JID, BOT_LID, FakeClock, FakeLogSink, FakeWhatsApp, FRIEND_JID, makeTestConfig } from './fakes.ts';

function setupAuth(env: Record<string, string | undefined> = {}) {
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const wa = new FakeWhatsApp();
  const clock = new FakeClock();
  const config = makeTestConfig({ LEAVE_CONFIRM_DELAY_MS: '60000', ...env });
  const sink = new FakeLogSink({ clock });
  const auth = new AuthService({ store, wa, config, clock, log: sink.logger });
  return { db, store, wa, clock, auth };
}

describe('identity & presence-based authorization', () => {
  it('normalizes JIDs/phones and evaluates group access fail-closed under uncertainty', () => {
    assert.equal(normalizeJid('5511999991111:12@c.us'), AUTH_JID);
    assert.equal(normalizeJid('123456:2@LID'), '123456@lid');
    assert.equal(normalizePhone('+55 (11) 99999-1111'), '5511999991111');
    assert.equal(normalizePhone('123'), null);

    const auths = new Set(['5511999991111', '888888@lid']);
    assert.equal(isAuthorizer({ jid: AUTH_JID, phone: '5511999991111' }, auths), true);
    // Exact configured digits only (no implicit 9th-digit equivalence).
    assert.equal(isAuthorizer({ jid: '551199991111@s.whatsapp.net', phone: '551199991111' }, auths), false);
    assert.equal(evaluateGroupAccess(null, auths).status, 'uncertain');
    assert.equal(evaluateGroupAccess([], auths).status, 'uncertain');
    assert.equal(evaluateGroupAccess([{ jid: '777@lid', phone: null }], auths).status, 'uncertain');
    assert.equal(evaluateGroupAccess([{ jid: FRIEND_JID, phone: '8613800138000' }], auths).status, 'unauthorized');
    assert.equal(evaluateGroupAccess([{ jid: '888888@lid', phone: null }], auths).status, 'authorized');
  });

  it('requires confirmation delay + fresh recheck before leaving and cancels when authorizer joins or metadata fails', async () => {
    const { wa, clock, auth } = setupAuth();
    const g = 'g1@g.us';
    wa.groups.set(g, [{ jid: BOT_JID, phone: '5511900000000' }, { jid: FRIEND_JID, phone: '8613800138000' }]);

    assert.equal(await auth.evaluateGroup(g), 'pending_leave');
    clock.advance(59_000);
    assert.deepEqual(await auth.processPendingLeaves(), []);

    // Authorizer rejoins before confirmation -> cancels leave.
    wa.groups.set(g, [{ jid: AUTH_JID, phone: '5511999991111' }, { jid: FRIEND_JID, phone: '8613800138000' }]);
    clock.advance(2_000);
    assert.deepEqual(await auth.processPendingLeaves(), []);
    assert.equal(await auth.isChatAuthorized(g), true);

    // Authorizer leaves and bot-alone or non-authorizer group expires -> leaves.
    wa.groups.set(g, [{ jid: BOT_JID, phone: '5511900000000' }]);
    assert.equal(await auth.evaluateGroup(g), 'pending_leave');
    clock.advance(61_000);
    // Metadata uncertain during confirmation -> suspends instead of leaving.
    wa.groups.set(g, null);
    assert.deepEqual(await auth.processPendingLeaves(), []);
    assert.equal(wa.leftGroups.length, 0);

    wa.groups.set(g, [{ jid: BOT_JID, phone: '5511900000000' }]);
    assert.equal(await auth.evaluateGroup(g), 'pending_leave');
    clock.advance(61_000);
    assert.deepEqual(await auth.processPendingLeaves(), [g]);
    assert.deepEqual(wa.leftGroups, [g]);
  });

  it('handles stale metadata on add/remove, disconnect invalidation, LID link persistence, and bot self-removal', async () => {
    const { store, wa, clock, auth } = setupAuth();
    const g = 'g2@g.us';
    auth.registerIdentities([{ jid: '100@lid', lid: '100@lid', phone: '5511999991111' }]);
    wa.groups.set(g, [{ jid: '100@lid' }, { jid: FRIEND_JID, phone: '8613800138000' }]);
    assert.equal(await auth.evaluateGroup(g), 'active');

    // Stale groupMetadata still lists removed authorizer -> transient removal revokes immediately.
    assert.equal(await auth.onParticipantsChanged(g, { action: 'remove', participants: [{ jid: '100@lid' }] }), 'pending_leave');
    assert.equal(await auth.isChatAuthorized(g), false);

    // Stale groupMetadata omits newly added authorizer -> transient add reactivates immediately.
    wa.groups.set(g, [{ jid: FRIEND_JID, phone: '8613800138000' }]);
    assert.equal(await auth.onParticipantsChanged(g, { action: 'add', participants: [{ jid: AUTH_JID }] }), 'active');

    // Disconnect invalidates active group freshness immediately and blocks stale in-flight evaluation.
    auth.onDisconnect();
    wa.connected = false;
    assert.equal(await auth.isChatAuthorized(g), false);
    assert.equal(store.getChat(g)?.evaluatedAt, null);

    // Reconnect re-evaluates tracked groups; bot removal marks left without querying metadata again.
    wa.connected = true;
    wa.groups.set(g, [{ jid: AUTH_JID, phone: '5511999991111' }]);
    await auth.onReconnect();
    assert.equal(await auth.isChatAuthorized(g), true);

    wa.metadataErrorChats.add(g);
    assert.equal(await auth.onParticipantsChanged(g, { action: 'remove', participants: [{ jid: BOT_LID }] }), 'left');
    assert.equal(await auth.onParticipantsChanged(g, { action: 'remove', participants: [{ jid: FRIEND_JID }] }), 'left');
    clock.advance(1000);
    assert.equal(store.getChat(g)?.status, 'left');
  });
});
