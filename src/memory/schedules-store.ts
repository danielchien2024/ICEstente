import type { StatementSync } from 'node:sqlite';
import type { StoredSchedule } from '../domain/schedules.ts';
import { transaction, type Db } from './database.ts';

type Row = Record<string, unknown>;

function toSchedule(r: Row): StoredSchedule {
  return {
    owner: String(r['owner']),
    id: Number(r['id']),
    targetChatId: String(r['target_chat_id']),
    text: String(r['text']),
    sendAt: Number(r['send_at']),
    createdAt: Number(r['created_at']),
  };
}

/** SQLite repository for pending Admin and ICE scheduled messages (deleted on send, cancel, or revocation). */
export class ScheduleStore {
  private readonly db: Db;
  private readonly insertStmt: StatementSync;
  private readonly listStmt: StatementSync;
  private readonly dueStmt: StatementSync;
  private readonly deleteManyStmt: StatementSync;
  private readonly deleteOneStmt: StatementSync;
  private readonly renumberStmt: StatementSync;

  constructor(db: Db) {
    this.db = db;
    this.insertStmt = db.prepare(
      `INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at)
       SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, ?, ?
       FROM scheduled_messages WHERE owner = ?
       RETURNING owner, id, target_chat_id, text, send_at, created_at`,
    );
    this.listStmt = db.prepare(
      'SELECT owner, id, target_chat_id, text, send_at, created_at FROM scheduled_messages WHERE owner = ? ORDER BY id ASC',
    );
    this.dueStmt = db.prepare(
      'SELECT owner, id, target_chat_id, text, send_at, created_at FROM scheduled_messages WHERE send_at <= ? ORDER BY send_at ASC, owner ASC, id ASC',
    );
    this.deleteManyStmt = db.prepare(
      'DELETE FROM scheduled_messages WHERE owner = ? AND id IN (SELECT value FROM json_each(?)) RETURNING id',
    );
    this.deleteOneStmt = db.prepare('DELETE FROM scheduled_messages WHERE owner = ? AND id = ?');
    this.renumberStmt = db.prepare('UPDATE scheduled_messages SET id = ? WHERE owner = ? AND id = ?');
  }

  create(owner: string, targetChatId: string, text: string, sendAt: number, now: number): StoredSchedule {
    return toSchedule(this.insertStmt.get(owner, targetChatId, text, sendAt, now, owner) as Row);
  }

  listPending(owner: string): StoredSchedule[] {
    return (this.listStmt.all(owner) as Row[]).map(toSchedule);
  }

  listDue(now: number): StoredSchedule[] {
    return (this.dueStmt.all(now) as Row[]).map(toSchedule);
  }

  deleteByIds(owner: string, ids: readonly number[]): { deleted: number[]; missing: number[] } {
    const removed = new Set(
      (this.deleteManyStmt.all(owner, JSON.stringify(ids)) as Row[]).map((r) => Number(r['id'])),
    );
    const deleted: number[] = [];
    const missing: number[] = [];
    for (const id of ids) (removed.has(id) ? deleted : missing).push(id);
    return { deleted, missing };
  }

  deleteOne(owner: string, id: number): boolean {
    return Number(this.deleteOneStmt.run(owner, id).changes) === 1;
  }

  compact(owner: string): StoredSchedule[] {
    const pending = this.listPending(owner);
    if (pending.every((s, i) => s.id === i + 1)) return pending;
    return transaction(this.db, () =>
      pending.map((s, i) => {
        const nextId = i + 1;
        if (s.id !== nextId) this.renumberStmt.run(nextId, owner, s.id);
        return { ...s, id: nextId };
      }),
    );
  }
}
