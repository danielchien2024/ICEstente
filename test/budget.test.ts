import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  BudgetLedger,
  costMicros,
  GEMINI_MEDIA_MODEL,
  GEMINI_MODEL,
  priceFor,
  PRICING,
  UnknownModelPriceError,
  usdToMicros,
} from '../src/budget.ts';

const unitPrices = { 'unit-model': { inputPerMTok: 1.0, outputPerMTok: 1.0 } };

describe('budget ledger', () => {
  it('computes micro-dollar costs and fails closed on unknown models', () => {
    assert.equal(costMicros(priceFor(PRICING, GEMINI_MODEL), { inputTokens: 1000, audioInputTokens: 600, outputTokens: 100, thoughtsTokens: 75 }), 2250);
    assert.equal(costMicros(priceFor(PRICING, GEMINI_MEDIA_MODEL), { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 18_000_000);
    const ledger = new BudgetLedger(':memory:', { pricing: unitPrices });
    for (const model of ['unpriced-model', 'constructor']) {
      assert.throws(() => ledger.reserve({ task: 'respond', model, passive: false, estimate: { inputTokens: 100, outputTokens: 10 }, now: 1000 }), UnknownModelPriceError);
    }
  });

  it('enforces monthly cap in America/Los_Angeles, allows continuations, persists token breakdowns, and supports unlimited tracking', () => {
    const ledger = new BudgetLedger(':memory:', { pricing: unitPrices, monthlyBudgetUsd: 10 });
    const now = Date.UTC(2026, 11, 10);
    const reserve = (usd: number, continuation = false, ts = now) =>
      ledger.reserve({ task: 'respond', model: 'unit-model', passive: false, now: ts, continuation, estimate: { inputTokens: usd * 1_000_000, outputTokens: 0 } });

    const first = reserve(9);
    assert.ok(first.ok);
    ledger.settle(first.id, 'unit-model', { inputTokens: 9_000_000, audioInputTokens: 320, outputTokens: 0, thoughtsTokens: 45 }, now + 10);
    assert.deepEqual({ ...ledger.db.prepare('SELECT thoughts_tokens, audio_input_tokens FROM budget_ledger WHERE id = ?').get(first.id) }, { thoughts_tokens: 45, audio_input_tokens: 320 });

    assert.equal(reserve(2).ok, false);
    const second = reserve(1);
    assert.ok(second.ok);
    ledger.release(second.id, now);
    assert.equal(reserve(1).ok, true);
    const cont = reserve(2, true);
    assert.ok(cont.ok);
    ledger.settleUnknown(cont.id, now);
    assert.equal(ledger.snapshot(now).monthSpentMicros, usdToMicros(12));
    assert.equal(reserve(1, false, Date.UTC(2027, 0, 1, 7, 59)).ok, false);
    assert.equal(reserve(1, false, Date.UTC(2027, 0, 1, 8)).ok, true);
    ledger.close();

    const unlimited = new BudgetLedger(':memory:', { pricing: unitPrices, monthlyBudgetUsd: 0 });
    assert.equal(unlimited.snapshot(now).monthlyRemainingMicros, null);
    const big = unlimited.reserve({ task: 'extract_media', model: 'unit-model', passive: false, estimate: { inputTokens: 250_000_000, outputTokens: 0 }, now });
    assert.ok(big.ok);
    unlimited.settle(big.id, 'unit-model', { inputTokens: 250_000_000, outputTokens: 0 }, now + 10);
    assert.equal(unlimited.snapshot(now).monthSpentMicros, usdToMicros(250));
    unlimited.close();
  });

  it('preserves prior ledger entries, holds exclusive lock, and reconciles stale reservations once', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'icestente-billing-'));
    const file = path.join(dir, 'budget.db');
    const now = Date.UTC(2026, 11, 10);
    try {
      new BudgetLedger(file).close();
      const existing = new DatabaseSync(file);
      existing.exec(`INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, actual_micros)
        VALUES (1, '2026-12-09', '2026-12', 'respond', 'unit-model', 0, 'settled', 300000, 300000)`);
      existing.close();

      const first = new BudgetLedger(file, { pricing: unitPrices });
      try {
        assert.equal(first.snapshot(now).monthSpentMicros, 300_000);
        assert.ok(first.reserve({ task: 'consolidate', model: 'unit-model', passive: true, estimate: { inputTokens: 100_000, outputTokens: 0 }, now }).ok);
        assert.throws(() => new BudgetLedger(file), /locked/);
      } finally { first.close(); }

      const reopened = new BudgetLedger(file);
      try {
        assert.equal(reopened.reconcileStale(now), 1);
        assert.equal(reopened.reconcileStale(now), 0);
        assert.equal(reopened.snapshot(now).monthSpentMicros, 400_000);
      } finally { reopened.close(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
