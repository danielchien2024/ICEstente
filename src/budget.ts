import { DatabaseSync } from 'node:sqlite';
import { LlmError, type Clock } from './app/ports.ts';
import { createLocalClock } from './domain/local-clock.ts';
import { transaction } from './memory/database.ts';

/** Model pricing in USD per 1M tokens. Unknown models are rejected (fail closed). */

export const GEMINI_MODEL = 'gemini-4-hydrogen';
export const GEMINI_MEDIA_MODEL = 'gemini-4-neon';

interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
}

export type PriceTable = Readonly<Record<string, ModelPrice>>;

// Text, audio, selection, responses, and memory use hydrogen; image/document extraction uses neon.
export const PRICING: PriceTable = {
  [GEMINI_MODEL]: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
  [GEMINI_MEDIA_MODEL]: { inputPerMTok: 3.0, outputPerMTok: 15.0 },
};

export interface TokenUsage {
  estimated?: boolean;
  inputTokens: number;
  audioInputTokens?: number;
  outputTokens: number;
  /** Subset of `outputTokens` spent on internal reasoning (observability only; already included in `outputTokens`). */
  thoughtsTokens?: number;
}

export class UnknownModelPriceError extends Error {
  constructor(model: string) {
    super(`No price configured for model "${model || '(empty)'}"`);
    this.name = 'UnknownModelPriceError';
  }
}

export function priceFor(table: PriceTable, model: string): ModelPrice {
  const p = table[model];
  if (!p || !Object.hasOwn(table, model)) throw new UnknownModelPriceError(model);
  return p;
}

/** Cost in micro-dollars (integer), rounded up. */
export function costMicros(price: ModelPrice, usage: TokenUsage): number {
  // USD per million tokens equals micro-dollars per token, including audio and reasoning.
  return Math.ceil(usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok);
}

export const usdToMicros = (usd: number): number => Math.round(usd * 1_000_000);

const billingClock = createLocalClock('America/Los_Angeles');
const DEFAULT_MONTHLY_BUDGET_USD = 100;

export type BudgetDenyReason = 'monthly_limit';

interface BudgetSnapshot {
  month: string;
  monthSpentMicros: number;
  /** Monthly ceiling in micro-dollars (0 means tracking only, no blocking). */
  monthlyLimitMicros: number;
  /** Remaining allowance in micro-dollars, or null when unlimited (`monthlyLimitMicros === 0`). */
  monthlyRemainingMicros: number | null;
  activeReservations: number;
}

interface BudgetLedgerOptions {
  pricing?: PriceTable;
  monthlyBudgetUsd?: number;
}

export interface ReserveInput {
  task: 'transcribe' | 'respond' | 'consolidate' | 'extract_media' | 'select_media';
  model: string;
  passive: boolean;
  /**
   * True when continuing an already-admitted direct request (e.g. respond after
   * on-demand media/audio, or a bounded retry). Continuation steps are allowed
   * to complete so in-flight work is never interrupted mid-way, while still
   * recording spend accurately so new tasks stop once the cap is reached.
   */
  continuation?: boolean;
  estimate: TokenUsage;
  ref?: string;
  now: number;
}

type ReserveResult =
  | { ok: true; id: number }
  | { ok: false; reason: BudgetDenyReason };

export class BudgetLedger {
  readonly db: DatabaseSync;
  private readonly pricing: PriceTable;
  private readonly monthlyLimitMicros: number;

  constructor(file: string, opts: BudgetLedgerOptions = {}) {
    this.pricing = opts.pricing ?? PRICING;
    const budgetUsd = opts.monthlyBudgetUsd ?? DEFAULT_MONTHLY_BUDGET_USD;
    this.monthlyLimitMicros = budgetUsd > 0 ? usdToMicros(budgetUsd) : 0;
    this.db = new DatabaseSync(file);
    // Hold the file lock until shutdown so recovery cannot settle another process's work.
    try {
      this.db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS budget_ledger (
          id INTEGER PRIMARY KEY,
          created_at INTEGER NOT NULL,
          day TEXT NOT NULL,
          month TEXT NOT NULL,
          task TEXT NOT NULL,
          model TEXT NOT NULL,
          passive INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
          reserved_micros INTEGER NOT NULL,
          actual_micros INTEGER,
          input_tokens INTEGER,
          output_tokens INTEGER,
          thoughts_tokens INTEGER,
          audio_input_tokens INTEGER,
          ref TEXT,
          settled_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_budget_month ON budget_ledger (month);
        CREATE INDEX IF NOT EXISTS idx_budget_reserved ON budget_ledger (status, created_at) WHERE status = 'reserved';
        COMMIT;
      `);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  snapshot(now: number): BudgetSnapshot {
    return this.snapshotFor(billingClock.parts(now).date.slice(0, 7));
  }

  private snapshotFor(month: string): BudgetSnapshot {
    const row = this.db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_micros ELSE actual_micros END), 0) AS spent,
        COUNT(*) FILTER (WHERE status = 'reserved') AS active
      FROM budget_ledger WHERE month = ? AND status <> 'released'`).get(month)!;
    const monthSpentMicros = Number(row.spent);
    const monthlyLimitMicros = this.monthlyLimitMicros;
    return {
      month,
      monthSpentMicros,
      monthlyLimitMicros,
      activeReservations: Number(row.active),
      monthlyRemainingMicros: monthlyLimitMicros > 0 ? Math.max(0, monthlyLimitMicros - monthSpentMicros) : null,
    };
  }

  /** Atomically checks caps and records a preventive reservation before an API call. */
  reserve(input: ReserveInput): ReserveResult {
    const price = priceFor(this.pricing, input.model);
    const reservedMicros = costMicros(price, input.estimate);
    const day = billingClock.parts(input.now).date;
    const month = day.slice(0, 7);

    return transaction(this.db, () => {
      const snap = this.snapshotFor(month);
      if (
        !input.continuation &&
        snap.monthlyLimitMicros > 0 &&
        ((snap.monthlyRemainingMicros ?? 0) === 0 || reservedMicros > (snap.monthlyRemainingMicros ?? 0))
      ) {
        return { ok: false, reason: 'monthly_limit' };
      }

      const r = this.db
        .prepare(
          `INSERT INTO budget_ledger (created_at, day, month, task, model, passive, status, reserved_micros, ref)
           VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
        )
        .run(input.now, day, month, input.task, input.model, input.passive ? 1 : 0, reservedMicros, input.ref ?? null);

      return { ok: true, id: Number(r.lastInsertRowid) };
    });
  }

  /** Replaces a reservation with the actual billed token cost. */
  settle(id: number, model: string, usage: TokenUsage, now: number): number {
    const price = priceFor(this.pricing, model);
    const actualMicros = costMicros(price, usage);

    const result = this.db.prepare(
      `UPDATE budget_ledger
       SET status='settled', actual_micros=?, input_tokens=?, output_tokens=?,
           thoughts_tokens=?, audio_input_tokens=?, settled_at=?
       WHERE id=? AND status='reserved'`,
    ).run(actualMicros, usage.inputTokens, usage.outputTokens, usage.thoughtsTokens ?? null, usage.audioInputTokens ?? null, now, id);
    return result.changes ? actualMicros : 0;
  }

  /** Releases a reservation when an error occurred before any billable API call was executed. */
  release(id: number, now: number): void {
    this.db
      .prepare(
        `UPDATE budget_ledger SET status = 'released', actual_micros = 0, settled_at = ?
         WHERE id = ? AND status = 'reserved'`,
      )
      .run(now, id);
  }

  /**
   * Conservatively settles a reservation at its reserved ceiling when an API call
   * failed ambiguously (e.g., timeout after sending request) so retries cannot bypass caps.
   */
  settleUnknown(id: number, now: number): number {
    const row = this.db.prepare(
      `UPDATE budget_ledger SET status='settled', actual_micros=reserved_micros, settled_at=?
       WHERE id=? AND status='reserved' RETURNING actual_micros`,
    ).get(now, id);
    return Number(row?.actual_micros ?? 0);
  }

  /**
   * Startup recovery (single-instance): conservatively settles every orphaned
   * 'reserved' entry at its reserved ceiling so a crash or fast restart never
   * undercounts spend or leaves reservations stuck.
   */
  reconcileStale(now: number): number {
    const r = this.db
      .prepare(
        `UPDATE budget_ledger SET status = 'settled', actual_micros = reserved_micros, settled_at = ?
         WHERE status = 'reserved'`,
      )
      .run(now);
    return Number(r.changes);
  }
}

export interface PaidWork {
  admitted: boolean;
  costMicros: number;
}

export async function callPaid<T extends { usage: TokenUsage }>(
  budget: BudgetLedger,
  clock: Clock,
  authorized: () => Promise<boolean>,
  work: PaidWork,
  reserveInput: Omit<ReserveInput, 'now' | 'continuation'>,
  invoke: () => Promise<T>,
): Promise<
  | { ok: true; output: T; costMicros: number }
  | { ok: false; kind: 'unauthorized' }
  | { ok: false; kind: 'budget_denied'; reason: BudgetDenyReason }
  | { ok: false; kind: 'config_error'; reason: string }
  | { ok: false; kind: 'llm_error'; error: string; retryable: boolean; possiblyBilled: boolean }
> {
  if (!(await authorized())) return { ok: false, kind: 'unauthorized' };

  let reservation;
  try {
    reservation = budget.reserve({ ...reserveInput, now: clock.now(), continuation: work.admitted });
  } catch (err) {
    return { ok: false, kind: 'config_error', reason: err instanceof Error ? err.message : 'pricing_error' };
  }
  if (!reservation.ok) return { ok: false, kind: 'budget_denied', reason: reservation.reason };

  work.admitted = true;
  try {
    const output = await invoke();
    const costMicros = budget.settle(reservation.id, reserveInput.model, output.usage, clock.now());
    work.costMicros += costMicros;
    return { ok: true, output, costMicros };
  } catch (err) {
    const retryable = err instanceof LlmError && err.retryable;
    const possiblyBilled = !(err instanceof LlmError) || err.possiblyBilled;
    if (possiblyBilled) work.costMicros += budget.settleUnknown(reservation.id, clock.now());
    else budget.release(reservation.id, clock.now());
    return { ok: false, kind: 'llm_error', error: err instanceof Error ? err.message : 'llm_error', retryable, possiblyBilled };
  }
}
