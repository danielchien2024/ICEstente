import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it, type TestContext } from 'node:test';
import { BudgetLedger, GEMINI_MODEL } from '../src/budget.ts';
import { openDatabase, SCHEMA_VERSION } from '../src/memory/database.ts';
import { Store } from '../src/memory/store.ts';
import { publish } from '../src/ops/cloud.ts';
import { managedConfig, supervise } from '../src/ops/managed.ts';
import { exportState, snapshot, verifyState } from '../src/ops/state.ts';
import { createSqliteAuthState } from '../src/whatsapp/auth-store.ts';
import { FakeLogSink, FakeWhatsApp } from './fakes.ts';

function workspace(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'icestente-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(dir: string) {
  const db = openDatabase(path.join(dir, 'icestente.db'));
  new Store(db).ensureChat('test@g.us', 'group', 'Teste');
  const session = createSqliteAuthState(path.join(dir, 'wa-session.db'));
  session.state.creds.me = { id: '123@s.whatsapp.net', name: 'Demo' };
  await session.saveCreds();
  await session.state.keys.set({ session: { example: new Uint8Array([9, 4]) } });
  const ledger = new BudgetLedger(path.join(dir, 'budget.db'));
  const now = Date.UTC(2026, 11, 15);
  assert.ok(ledger.reserve({ task: 'respond', model: GEMINI_MODEL, passive: false, now, estimate: { inputTokens: 600, outputTokens: 0 } }).ok);
  return { db, session, ledger, now, close() { db.close(); session.close(); ledger.close(); } };
}

it('takes online backups of WAL databases and exclusive ledger, supervises single-publish snapshots, and validates managedConfig', async (t) => {
  const dir = workspace(t);
  const live = await fixture(dir);
  const previous = process.env.RUNTIME_DIRECTORY;
  process.env.RUNTIME_DIRECTORY = dir;
  try {
    assert.throws(() => new BudgetLedger(path.join(dir, 'budget.db')), /locked/);
    const copyDir = path.join(dir, 'copy');
    await snapshot(copyDir, live.db, live.session.db, live.ledger.db);
    assert.equal(verifyState(copyDir)[0]!.micros, 900);

    const env = { STATE_DIRECTORY: dir, RUNTIME_DIRECTORY: dir, AUTHORIZED_NUMBERS: '123456789@lid', ICE_ID: '123456789@lid', GEMINI_API_KEY: 'fake' };
    assert.throws(() => managedConfig({ ...env, ICE_ID: '' }), /Missing/);
    const config = managedConfig(env);
    assert.equal(config.wa.shadowMode, true);
    assert.equal(config.dbPath, path.join(dir, 'icestente.db'));

    const sink = new FakeLogSink();
    const runBeat = () => supervise(config, new FakeWhatsApp(), live.db, live.session.db, live.ledger.db, sink.logger)();
    const ready = path.join(dir, 'snapshot.ready');
    const last = path.join(dir, 'last-backup');
    await runBeat();
    assert.equal(readFileSync(path.join(dir, 'heartbeat'), 'utf8'), 'connected');
    await runBeat(); // skipped while snapshot.ready is still pending
    assert.equal(sink.entries().filter((e) => e.event === 'backup.ready').length, 1);
    writeFileSync(last, '');
    renameSync(ready, path.join(dir, 'uploaded'));
    utimesSync(last, 1, 1);
    await runBeat();
    assert.equal(sink.entries().filter((e) => e.event === 'backup.ready').length, 2);
  } finally {
    if (previous === undefined) delete process.env.RUNTIME_DIRECTORY;
    else process.env.RUNTIME_DIRECTORY = previous;
    live.close();
  }
});

it('exports normal state and --fresh even from an incompatible conversation schema without mutating source', async (t) => {
  const dir = workspace(t);
  (await fixture(dir)).close();
  const original = verifyState(dir);

  const normalDest = path.join(dir, 'normal');
  assert.deepEqual(await exportState(dir, normalDest, false), original);
  const normalDb = openDatabase(path.join(normalDest, 'runtime', 'icestente.db'));
  assert.equal(new Store(normalDb).getChat('test@g.us')?.name, 'Teste');
  normalDb.close();
  await assert.rejects(exportState(dir, normalDest, false), /EEXIST/);

  // Simulate schema drift on v1 (extra index/column) and incompatible version: normal export rejects, --fresh succeeds and creates clean v1 DB.
  const oldSrc = new DatabaseSync(path.join(dir, 'icestente.db'));
  oldSrc.exec('CREATE INDEX idx_stale ON reactions (chat_id, ts)');
  oldSrc.close();
  await assert.rejects(exportState(dir, path.join(dir, 'normal2'), false), /Invalid conversation database/);

  const oldVer = new DatabaseSync(path.join(dir, 'icestente.db'));
  oldVer.exec('PRAGMA user_version = 99');
  oldVer.close();
  await assert.rejects(exportState(dir, path.join(dir, 'normal3'), false), /Invalid conversation database/);

  const freshDest = path.join(dir, 'fresh');
  assert.deepEqual(await exportState(dir, freshDest, true), original);
  const freshRuntime = path.join(freshDest, 'runtime');
  assert.deepEqual(verifyState(freshRuntime), original);
  const freshDb = openDatabase(path.join(freshRuntime, 'icestente.db'));
  assert.equal(freshDb.prepare('PRAGMA user_version').get()!.user_version, SCHEMA_VERSION);
  const freshStore = new Store(freshDb);
  assert.equal(freshStore.getChat('test@g.us'), null);
  assert.ok(Number(freshStore.getKv('history_start_ms')) > 0);
  freshDb.close();
});

it('uploads create-only archives with MD5 checksum and publishes content-free health heartbeat', async (t) => {
  const file = path.join(workspace(t), 'sample.tar.gz');
  writeFileSync(file, 'archive');
  let calls = 0;
  const mock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === 'metadata.google.internal') {
      assert.equal(headers.get('Metadata-Flavor'), 'Google');
      return url.pathname.endsWith('/token') ? Response.json({ access_token: 'fake' }) : new Response('example-project');
    }
    if (calls++ === 0) {
      assert.equal(init?.method, 'PUT');
      assert.equal(headers.get('x-goog-if-generation-match'), '0');
      assert.equal(headers.get('Content-MD5'), createHash('md5').update('archive').digest('base64'));
    } else {
      assert.equal(init?.method, 'POST');
      const [point] = JSON.parse(String(init?.body)).timeSeries;
      assert.equal(point.metric.type, 'custom.googleapis.com/icestente/healthy');
    }
    return new Response('{}');
  };
  await publish(file, mock);
  await publish(undefined, mock);
  assert.equal(calls, 2);
  await assert.rejects(publish(file, async () => new Response('', { status: 403 })), /Metadata HTTP 403/);
  assert.match(readFileSync(path.join(process.cwd(), 'deploy/icestente-maintenance.service'), 'utf8'), /^TimeoutStartSec=3min$/m);
});
