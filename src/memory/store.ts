import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type { MemoryNote } from '../app/ports.ts';
import { phoneJid, refIds } from '../domain/identity.ts';
import type { StoredSchedule, StoredTask } from '../domain/personal.ts';
import type {
  ChatType,
  DetectedLang,
  FeedbackEmoji,
  Intent,
  MediaStatus,
  MessageKind,
  ParticipantRole,
  PersonRef,
  StoredMessage,
} from '../domain/types.ts';
import { transaction, type Db } from './database.ts';
import { toIndexText } from './retrieval.ts';

export const ADMIN_MEMORY_SCOPE = 'admin';

export function isPersonalMemoryScope(scope: string): boolean {
  return scope.startsWith('ice:') || scope === ADMIN_MEMORY_SCOPE;
}

export type ChatStatus = 'unknown' | 'active' | 'suspended' | 'pending_leave' | 'unauthorized' | 'left';

export interface ChatRow {
  id: string;
  type: ChatType;
  name: string | null;
  status: ChatStatus;
  leaveAfter: number | null;
  evaluatedAt: number | null;
  memoryScope: string | null;
}

type NewMessage = Omit<
  StoredMessage,
  'id' | 'mediaMime' | 'mediaName' | 'mediaBytes' | 'mediaStatus' | 'mediaText' | 'mediaAttempts'
> & {
  mediaMime?: string | null;
  mediaName?: string | null;
  mediaBytes?: number | null;
  mediaStatus?: MediaStatus;
  mediaText?: string | null;
};

export type RequestStatus = 'pending' | 'done' | 'denied' | 'failed' | 'expired';

export interface ResolvedIdentity {
  /** Stable person id: phone JID when known, otherwise the (LID) JID. */
  personId: string;
  phone: string | null;
  jid: string;
}

type Row = Record<string, unknown>;

const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toMessage(r: Row): StoredMessage {
  return {
    id: Number(r['id']),
    chatId: String(r['chat_id']),
    waId: String(r['wa_id']),
    senderId: String(r['sender_id']),
    senderName: s(r['sender_name']),
    timestamp: Number(r['ts']),
    kind: String(r['kind']) as MessageKind,
    text: s(r['text']),
    lang: String(r['lang']) as DetectedLang,
    isBot: Number(r['is_bot']) === 1,
    isForwarded: Number(r['is_forwarded']) === 1,
    audioSeconds: n(r['audio_seconds']),
    mediaRef: s(r['media_ref']),
    mediaMime: s(r['media_mime']),
    mediaName: s(r['media_name']),
    mediaBytes: n(r['media_bytes']),
    mediaStatus: (s(r['media_status']) ?? 'none') as MediaStatus,
    mediaText: s(r['media_text']),
    mediaAttempts: Number(r['media_attempts'] ?? 0),
  };
}

function toChat(r: Row): ChatRow {
  return {
    id: String(r['id']),
    type: String(r['type']) as ChatType,
    name: s(r['name']),
    status: String(r['status']) as ChatStatus,
    leaveAfter: n(r['leave_after']),
    evaluatedAt: n(r['evaluated_at']),
    memoryScope: s(r['memory_scope']),
  };
}

function toTask(r: Row): StoredTask {
  return {
    owner: String(r['owner']),
    id: Number(r['id']),
    chatId: String(r['chat_id']),
    text: String(r['text']),
    createdAt: Number(r['created_at']),
  };
}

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

export interface StoredNote extends MemoryNote {
  /** Which principal could read the evidence used to generate this version. Local metadata only. */
  audience?: string;
}

interface StoredReaction {
  chatId: string;
  messageId: number;
  requestId: number | null;
  participantId: string;
  participantRole: ParticipantRole;
  emoji: FeedbackEmoji;
  timestamp: number;
}

/** Unified SQLite repository for conversations, memory, reactions, tasks, and scheduled messages. */
export class Store {
  readonly db: Db;
  private readonly cache = new Map<string, StatementSync>();

  constructor(db: Db) {
    this.db = db;
  }

  private q(sql: string): StatementSync {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.cache.set(sql, st);
    }
    return st;
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.q(sql).get(...params) as Row | undefined;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.q(sql).all(...params) as Row[];
  }

  private run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.q(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  // ---------------------------------------------------------------- presence & audience
  setIcePresence(chatId: string, principal: string | null, now: number): void {
    const since = principal ? now - (now % 1000) : null;
    this.run(
      `UPDATE chats SET ice_member = ?, ice_since = CASE WHEN ice_member IS ? THEN ice_since ELSE ? END
       WHERE id = ?`,
      principal, principal, since, chatId,
    );
  }

  clearIcePresence(): void {
    this.run('UPDATE chats SET ice_member = NULL, ice_since = NULL WHERE ice_member IS NOT NULL');
  }

  hasIcePresence(chatId: string, principal: string): boolean {
    return !!this.get("SELECT 1 FROM chats WHERE id = ? AND ice_member = ? AND status = 'active' AND evaluated_at IS NOT NULL", chatId, principal);
  }

  setAdminPresence(chatId: string, present: boolean): void {
    this.run('UPDATE chats SET admin_present = ? WHERE id = ?', present ? 1 : 0, chatId);
  }

  clearAdminPresence(): void {
    this.run('UPDATE chats SET admin_present = 0 WHERE admin_present <> 0');
  }

  hasAdminPresence(chatId: string): boolean {
    return !!this.get("SELECT 1 FROM chats WHERE id = ? AND admin_present = 1 AND status = 'active' AND evaluated_at IS NOT NULL", chatId);
  }

  wasVisible(id: number, principal: string): boolean {
    return !!this.get('SELECT 1 FROM messages WHERE id = ? AND ice_audience = ?', id, principal);
  }

  // ---------------------------------------------------------------- memories
  memory(scope: string): { notes: StoredNote[]; cursor: number; wanted: number; chatId: string } | null {
    const row = this.get('SELECT * FROM memories WHERE scope = ?', scope);
    return row ? { notes: JSON.parse(String(row.notes)), cursor: Number(row.cursor), wanted: Number(row.wanted), chatId: String(row.chat_id) } : null;
  }

  /** Called in the transaction that completes the interaction or silent threshold. Ordinary traffic stays in messages. */
  activateMemory(scope: string, chatId: string, recent: number, sources: readonly number[], extraIds: readonly number[] = []): void {
    const chat = this.get('SELECT memory_scope, memory_through FROM chats WHERE id = ?', chatId);
    const through = Number(chat?.memory_through ?? 0);
    const firstUse = !chat?.memory_scope && through === 0;
    const ownOnly = isPersonalMemoryScope(scope) ? 1 : 0;
    const include = firstUse ? sources : extraIds;
    this.run(
      `INSERT OR IGNORE INTO memory_changes (scope, message_id)
       SELECT ?, id FROM (
         SELECT id FROM (
           SELECT id FROM messages WHERE chat_id = ? AND is_bot = 0 AND (? = 0 OR is_forwarded = 0) AND id > ?
             AND (text IS NOT NULL OR media_text IS NOT NULL) ORDER BY id DESC LIMIT ?
         )
         UNION
         SELECT id FROM messages WHERE chat_id = ? AND is_bot = 0 AND (? = 0 OR is_forwarded = 0)
           AND id IN (SELECT value FROM json_each(?))
           AND (text IS NOT NULL OR media_text IS NOT NULL)
       ) ORDER BY id`,
      scope, chatId, ownOnly, through, firstUse ? recent : -1, chatId, ownOnly, JSON.stringify(include),
    );
    this.run(
      `UPDATE chats SET memory_scope = ?, memory_through = (SELECT COALESCE(MAX(id), 0) FROM messages WHERE chat_id = ?)
       WHERE id = ?`,
      scope, chatId, chatId,
    );
    this.run(
      `INSERT INTO memories (scope, chat_id, cursor, wanted)
       VALUES (?, ?, 0, (SELECT COALESCE(MAX(seq), 0) FROM memory_changes WHERE scope = ?))
       ON CONFLICT(scope) DO UPDATE SET wanted = MAX(memories.wanted, excluded.wanted), chat_id = excluded.chat_id`,
      scope, chatId, scope,
    );
  }

  /** Advances `memory_through` without enqueuing consolidation, stopping before any still-pending audio. */
  markMemorySeen(chatId: string, ownOnly = false): void {
    const ownFlag = ownOnly ? 1 : 0;
    this.run(
      `UPDATE chats
       SET memory_through = MAX(
         memory_through,
         COALESCE(
           (SELECT MIN(id) - 1 FROM messages
            WHERE chat_id = ? AND is_bot = 0 AND (? = 0 OR is_forwarded = 0)
              AND kind = 'audio' AND media_status IN ('pending', 'processing')),
           (SELECT COALESCE(MAX(id), 0) FROM messages WHERE chat_id = ?)
         )
       )
       WHERE id = ?`,
      chatId, ownFlag, chatId, chatId,
    );
  }

  /** Counts human messages stored after `chats.memory_through` (unseen by memory consolidation). */
  countUnseenHumanMessages(chatId: string): number {
    return Number(
      this.get(
        `SELECT COUNT(*) AS c FROM messages
         WHERE chat_id = ? AND is_bot = 0
           AND id > COALESCE((SELECT memory_through FROM chats WHERE id = ?), 0)`,
        chatId, chatId,
      )?.['c'] ?? 0,
    );
  }

  pendingMemories(): string[] {
    return this.all('SELECT scope FROM memories WHERE wanted > cursor ORDER BY wanted').map((row) => String(row.scope));
  }

  memoryDelta(scope: string, cursor: number, wanted: number, limit: number): { seq: number; message: StoredMessage }[] {
    return this.all(
      `SELECT m.*, d.seq FROM memory_changes d JOIN messages m ON m.id = d.message_id
       WHERE d.scope = ? AND d.seq > ? AND d.seq <= ? ORDER BY d.seq LIMIT ?`,
      scope, cursor, wanted, limit,
    ).map((row) => ({ seq: Number(row.seq), message: toMessage(row) }));
  }

  saveMemory(scope: string, cursor: number, next: number, notes: StoredNote[]): boolean {
    return transaction(this.db, () => {
      const saved = this.run(
        'UPDATE memories SET cursor = ?, notes = ? WHERE scope = ? AND cursor = ?',
        next, JSON.stringify(notes), scope, cursor,
      ).changes === 1;
      if (saved) this.run('DELETE FROM memory_changes WHERE scope = ? AND seq <= ?', scope, next);
      return saved;
    });
  }

  // ---------------------------------------------------------------- kv
  getKv(key: string): string | null {
    return s(this.get('SELECT value FROM kv WHERE key = ?', key)?.['value']);
  }

  setKv(key: string, value: string, now: number): void {
    this.run(
      'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      key, value, now,
    );
  }

  /** Sets the key only if absent. Returns true when this call created it. */
  setKvOnce(key: string, value: string, now: number): boolean {
    return this.run('INSERT OR IGNORE INTO kv (key, value, updated_at) VALUES (?, ?, ?)', key, value, now).changes === 1;
  }

  // ---------------------------------------------------------------- chats
  getChat(id: string): ChatRow | null {
    const r = this.get('SELECT * FROM chats WHERE id = ?', id);
    return r ? toChat(r) : null;
  }

  ensureChat(id: string, type: ChatType, name: string | null, now: number): ChatRow {
    this.run(
      `INSERT INTO chats (id, type, name, status, updated_at) VALUES (?, ?, ?, 'unknown', ?)
       ON CONFLICT (id) DO UPDATE SET name = COALESCE(excluded.name, chats.name), updated_at = excluded.updated_at`,
      id, type, name, now,
    );
    return this.getChat(id) as ChatRow;
  }

  setChatStatus(id: string, status: ChatStatus, leaveAfter: number | null, now: number): void {
    this.run(
      'UPDATE chats SET status = ?, leave_after = ?, evaluated_at = ?, updated_at = ? WHERE id = ?',
      status, leaveAfter, now, now, id,
    );
  }

  /** Clears cached evaluation freshness on active groups (all groups, or a specific group). */
  invalidateActiveGroups(chatId?: string): void {
    if (chatId) {
      this.run("UPDATE chats SET evaluated_at = NULL WHERE id = ? AND type = 'group' AND status = 'active'", chatId);
    } else {
      this.run("UPDATE chats SET evaluated_at = NULL WHERE type = 'group' AND status = 'active'");
    }
  }

  listGroups(statuses: readonly ChatStatus[]): ChatRow[] {
    const placeholders = statuses.map(() => '?').join(',');
    return this.all(`SELECT * FROM chats WHERE type = 'group' AND status IN (${placeholders}) ORDER BY id`, ...statuses).map(toChat);
  }

  listDirectChats(statuses: readonly ChatStatus[] = ['active']): ChatRow[] {
    const placeholders = statuses.map(() => '?').join(',');
    return this.all(`SELECT * FROM chats WHERE type = 'direct' AND status IN (${placeholders}) ORDER BY id`, ...statuses).map(toChat);
  }

  // ---------------------------------------------------------------- identity & profiles
  /** Resolves a person reference, learning LID↔phone links when both are present. */
  resolve(ref: PersonRef, now: number): ResolvedIdentity {
    const ids = refIds(ref);
    if (ids.lid && ids.phone) {
      this.run(
        'INSERT INTO identity_links (lid, phone, updated_at) VALUES (?, ?, ?) ON CONFLICT (lid) DO UPDATE SET phone = excluded.phone, updated_at = excluded.updated_at',
        ids.lid, ids.phone, now,
      );
    }
    const phone = ids.phone ?? (ids.lid ? s(this.get('SELECT phone FROM identity_links WHERE lid = ?', ids.lid)?.['phone']) : null);
    return { personId: phone ? phoneJid(phone) : ids.jid, phone, jid: ids.jid };
  }

  bumpLang(personId: string, displayName: string | null, lang: DetectedLang, now: number): void {
    const pt = lang === 'pt' ? 1 : 0;
    const zh = lang === 'zh' ? 1 : 0;
    this.run(
      `INSERT INTO participant_profiles (person_id, display_name, pt_count, zh_count, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (person_id) DO UPDATE SET display_name = COALESCE(excluded.display_name, display_name),
         pt_count = pt_count + excluded.pt_count, zh_count = zh_count + excluded.zh_count, updated_at = excluded.updated_at`,
      personId, displayName, pt, zh, now,
    );
  }

  getProfile(personId: string): { displayName: string | null; pt: number; zh: number } | null {
    const r = this.get('SELECT display_name, pt_count, zh_count FROM participant_profiles WHERE person_id = ?', personId);
    return r ? { displayName: s(r['display_name']), pt: Number(r['pt_count']), zh: Number(r['zh_count']) } : null;
  }

  // ---------------------------------------------------------------- messages
  /** Inserts a message (computing `ice_audience` directly on insert); duplicates `(chat_id, wa_id)` are ignored. */
  insertMessage(m: NewMessage): { id: number; inserted: boolean } {
    return transaction(this.db, () => {
      const mediaStatus: MediaStatus = m.mediaStatus ?? 'none';
      const isBotInt = m.isBot ? 1 : 0;
      const r = this.run(
        `INSERT OR IGNORE INTO messages (
           chat_id, wa_id, sender_id, sender_name, ts, kind, text, lang,
           is_bot, is_forwarded, ice_audience, audio_seconds, media_ref,
           media_mime, media_name, media_bytes, media_status, media_text
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           CASE WHEN ? = 0 THEN (
             SELECT ice_member FROM chats
             WHERE id = ? AND status = 'active' AND evaluated_at IS NOT NULL AND ? >= ice_since
           ) ELSE NULL END,
           ?, ?, ?, ?, ?, ?, ?
         )`,
        m.chatId, m.waId, m.senderId, m.senderName, m.timestamp, m.kind, m.text, m.lang,
        isBotInt, m.isForwarded ? 1 : 0, isBotInt, m.chatId, m.timestamp,
        m.audioSeconds, m.mediaRef, m.mediaMime ?? null, m.mediaName ?? null, m.mediaBytes ?? null,
        mediaStatus, m.mediaText ?? null,
      );
      if (r.changes === 0) {
        const existing = this.get('SELECT id FROM messages WHERE chat_id = ? AND wa_id = ?', m.chatId, m.waId);
        return { id: Number(existing?.['id']), inserted: false };
      }
      const id = r.lastInsertRowid;
      const indexableMedia = (m.kind === 'image' || m.kind === 'document') && mediaStatus !== 'skipped' && m.mediaRef !== null;
      if (!m.isBot && (m.text?.trim() || m.mediaName?.trim() || indexableMedia)) this.reindex(id);
      return { id, inserted: true };
    });
  }

  getMessage(id: number): StoredMessage | null {
    const r = this.get('SELECT * FROM messages WHERE id = ?', id);
    return r ? toMessage(r) : null;
  }

  getMessageByWaId(chatId: string, waId: string): StoredMessage | null {
    const r = this.get('SELECT * FROM messages WHERE chat_id = ? AND wa_id = ?', chatId, waId);
    return r ? toMessage(r) : null;
  }

  /** Apply the audience before LIMIT so an absence never masks the last visible messages. */
  recentBefore(chatId: string, beforeId: number, limit: number, audience?: string): StoredMessage[] {
    if (limit <= 0) return [];
    return this.all(
      `SELECT * FROM messages WHERE chat_id = ? AND id < ?
       AND (? IS NULL OR ice_audience = ?) ORDER BY ts DESC, id DESC LIMIT ?`,
      chatId, beforeId, audience ?? null, audience ?? null, limit,
    ).map(toMessage).reverse();
  }

  /** The message a lone mention most likely refers to: last non-bot message with text or eligible media (excluding textless `other`). */
  findPreviousRelevant(chatId: string, beforeId: number, excludeSenderId: string): StoredMessage | null {
    const eligible =
      "(kind IN ('audio', 'video') OR (kind IN ('image', 'document') AND (media_status IN ('done', 'skipped', 'failed') OR (media_status = 'none' AND media_ref IS NOT NULL))) OR (text IS NOT NULL AND trim(text) <> ''))";
    const r =
      this.get(
        `SELECT * FROM messages WHERE chat_id = ? AND id < ? AND is_bot = 0 AND ${eligible} AND sender_id <> ? ORDER BY ts DESC, id DESC LIMIT 1`,
        chatId, beforeId, excludeSenderId,
      ) ??
      this.get(
        `SELECT * FROM messages WHERE chat_id = ? AND id < ? AND is_bot = 0 AND ${eligible} ORDER BY ts DESC, id DESC LIMIT 1`,
        chatId, beforeId,
      );
    return r ? toMessage(r) : null;
  }

  /** Messages immediately around `id` (same chat), excluding it. */
  neighbors(chatId: string, id: number, radius: number): StoredMessage[] {
    if (radius <= 0) return [];
    const before = this.all('SELECT * FROM messages WHERE chat_id = ? AND id < ? ORDER BY id DESC LIMIT ?', chatId, id, radius);
    const after = this.all('SELECT * FROM messages WHERE chat_id = ? AND id > ? ORDER BY id ASC LIMIT ?', chatId, id, radius);
    return [...before.reverse(), ...after].map(toMessage);
  }

  /** Prefer direct authors and recent activity for ICE/Admin. FTS5 ranks topical relevance. */
  search(
    chats: string | readonly string[],
    ftsQuery: string,
    limit: number,
    options?: { audience: string; terms: string[]; since: number },
  ): StoredMessage[] {
    if (limit <= 0) return [];
    const groups = typeof chats === 'string' ? [chats] : chats;
    const audience = options?.audience ?? null;
    return this.all(
      `SELECT m.* FROM message_fts JOIN messages m ON m.id = message_fts.rowid
       WHERE message_fts MATCH ? AND m.chat_id IN (SELECT value FROM json_each(?))
         AND (? IS NULL OR m.ice_audience = ?)
       ORDER BY (m.is_forwarded = 0 AND EXISTS (
         SELECT 1 FROM json_each(?) WHERE instr(lower(m.sender_name), value) > 0)) DESC,
         (m.ts >= ?) DESC, bm25(message_fts), m.ts DESC, m.id DESC LIMIT ?`,
      ftsQuery, JSON.stringify(groups), audience, audience, JSON.stringify(options?.terms ?? []), options?.since ?? 0, limit,
    ).map(toMessage);
  }

  /** Rebuilds the FTS entry of a human message from its sender, media metadata, original text, and materialized media text. */
  private reindex(id: number): void {
    this.run('DELETE FROM message_fts WHERE rowid = ?', id);
    const r = this.get(
      'SELECT sender_name, kind, text, media_name, media_mime, media_status, media_ref, media_text, is_bot FROM messages WHERE id = ?',
      id,
    );
    if (!r || Number(r['is_bot']) === 1) return;
    const kind = String(r['kind']);
    const text = s(r['text']);
    const mediaName = s(r['media_name']);
    const mediaMime = s(r['media_mime']);
    const mediaStatus = s(r['media_status']) ?? 'none';
    const mediaText = s(r['media_text']);
    const hasSearchableMedia =
      (kind === 'image' || kind === 'document') &&
      mediaStatus !== 'skipped' &&
      (mediaStatus === 'done' || r['media_ref'] !== null);
    if (!text?.trim() && !mediaName?.trim() && !mediaText?.trim() && !hasSearchableMedia) return;

    let kindMarker: string | null = null;
    if (kind === 'audio') {
      kindMarker = 'audio voz 语音';
    } else if (kind === 'image' && hasSearchableMedia) {
      kindMarker = 'imagem foto print captura image 图片 照片 截图';
    } else if (kind === 'document' && hasSearchableMedia) {
      const base = 'documento arquivo anexo document file 文件 文档';
      if (mediaMime === 'application/pdf') kindMarker = `${base} pdf`;
      else if (mediaMime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') kindMarker = `${base} xlsx excel planilha tabela 表格`;
      else if (mediaMime === 'application/vnd.ms-excel') kindMarker = `${base} xls excel planilha tabela 表格`;
      else if (mediaMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') kindMarker = `${base} docx word`;
      else if (mediaMime === 'application/msword') kindMarker = `${base} doc word`;
      else if (mediaMime === 'text/csv') kindMarker = `${base} csv planilha tabela 表格`;
      else if (mediaMime === 'text/plain') kindMarker = `${base} txt texto`;
      else kindMarker = base;
    }

    const cleanName = mediaName ? `${mediaName} ${mediaName.replace(/[_\-.]+/g, ' ')}` : null;
    const body = [s(r['sender_name']), kindMarker, cleanName, text, mediaText].filter(Boolean).join('\n');
    this.run('INSERT INTO message_fts (rowid, body) VALUES (?, ?)', id, toIndexText(body));
  }

  // ---------------------------------------------------------------- unified media & audio
  /** Atomically claims a specific audio message for transcription. */
  claimAudio(id: number): StoredMessage | null {
    const row = this.get(
      `UPDATE messages SET media_status = 'processing'
       WHERE id = ? AND kind = 'audio' AND media_status IN ('pending', 'none') AND media_ref IS NOT NULL
       RETURNING *`,
      id,
    );
    return row ? toMessage(row) : null;
  }

  /** Atomically claims an eligible unopened image/document for on-demand extraction. */
  claimAttachment(id: number): StoredMessage | null {
    const row = this.get(
      `UPDATE messages SET media_status = 'processing'
       WHERE id = ? AND kind IN ('image', 'document') AND media_status = 'none' AND media_ref IS NOT NULL
       RETURNING *`,
      id,
    );
    return row ? toMessage(row) : null;
  }

  /** Claims the oldest ready pending audio from a freshly active chat, respecting retry backoff and cursor. */
  claimNextAudio(now: number, afterId: number): StoredMessage | null {
    const r = this.get(
      `UPDATE messages SET media_status = 'processing'
       WHERE id = (
         SELECT m.id FROM messages m
         JOIN chats c ON c.id = m.chat_id
         WHERE c.status = 'active'
           AND (c.type = 'direct' OR c.evaluated_at IS NOT NULL)
           AND m.kind = 'audio'
           AND m.media_status = 'pending'
           AND m.media_ref IS NOT NULL
           AND (m.media_next_retry_at IS NULL OR m.media_next_retry_at <= ?)
           AND m.id > ?
         ORDER BY m.id LIMIT 1
       )
       RETURNING *`,
      now, afterId,
    );
    return r ? toMessage(r) : null;
  }

  /** Looks up an already-processed media result scoped by both `kind` and SHA-256 hash (human messages only). */
  findMediaByHash(kind: MessageKind, sha256: string): { text: string; lang: DetectedLang } | null {
    const r = this.get(
      `SELECT media_text, lang FROM messages
       WHERE kind = ? AND media_sha256 = ? AND media_status = 'done' AND media_text IS NOT NULL AND is_bot = 0
       ORDER BY id DESC LIMIT 1`,
      kind, sha256,
    );
    if (!r) return null;
    return {
      text: String(r['media_text']),
      lang: (s(r['lang']) as DetectedLang | null) ?? 'und',
    };
  }

  /** Stores audio transcript + detected language, drops `media_ref`, enqueues eligible late transcriptions, and reindexes. */
  completeAudio(id: number, transcript: string, lang: DetectedLang, audioSha256?: string): void {
    transaction(this.db, () => {
      const prev = this.get('SELECT media_text, is_bot, is_forwarded, chat_id FROM messages WHERE id = ?', id);
      this.run(
        `UPDATE messages
         SET media_text = ?, lang = ?, media_sha256 = COALESCE(?, media_sha256),
             media_status = 'done', media_next_retry_at = NULL, media_ref = NULL
         WHERE id = ?`,
        transcript, lang, audioSha256 ?? null, id,
      );
      if (prev && Number(prev['is_bot']) === 0 && s(prev['media_text']) !== transcript) {
        const chat = this.get('SELECT memory_scope, memory_through FROM chats WHERE id = ?', String(prev['chat_id']));
        const scope = s(chat?.['memory_scope']);
        const through = Number(chat?.['memory_through'] ?? 0);
        const forwarded = Number(prev['is_forwarded']) === 1;
        if (scope && through >= id && !(forwarded && isPersonalMemoryScope(scope))) {
          const inserted = this.get(
            'INSERT OR REPLACE INTO memory_changes (scope, message_id) VALUES (?, ?) RETURNING seq',
            scope, id,
          );
          if (inserted) {
            this.run('UPDATE memories SET wanted = MAX(wanted, ?) WHERE scope = ?', Number(inserted['seq']), scope);
          }
        }
      }
      this.reindex(id);
    });
  }

  /** Stores image/document extraction without overwriting caption (`text`), clears `media_ref`, and reindexes FTS. */
  completeAttachment(id: number, extract: string, sha256: string, actualBytes?: number): void {
    transaction(this.db, () => {
      this.run(
        `UPDATE messages
         SET media_text = ?, media_sha256 = ?, media_bytes = COALESCE(?, media_bytes),
             media_status = 'done', media_ref = NULL
         WHERE id = ?`,
        extract, sha256, actualBytes ?? null, id,
      );
      this.reindex(id);
    });
  }

  /** Records an audio failure; terminal failure (`retryAt === null`) drops `media_ref`. */
  failAudio(id: number, retryAt: number | null): StoredMessage {
    const row = this.get(
      `UPDATE messages
       SET media_attempts = media_attempts + 1,
           media_status = ?, media_next_retry_at = ?,
           media_ref = CASE WHEN ? IS NULL THEN NULL ELSE media_ref END
       WHERE id = ? RETURNING *`,
      retryAt === null ? 'failed' : 'pending', retryAt, retryAt, id,
    );
    return toMessage(row!);
  }

  /** Marks image/document extraction failed; clears `media_ref` ONLY on permanent failure. */
  failAttachment(id: number, permanent: boolean): StoredMessage | null {
    const row = this.get(
      `UPDATE messages
       SET media_status = ?, media_ref = CASE WHEN ? = 1 THEN NULL ELSE media_ref END
       WHERE id = ? RETURNING *`,
      permanent ? 'failed' : 'none', permanent ? 1 : 0, id,
    );
    return row ? toMessage(row) : null;
  }

  /** Releases a claimed audio/media item back to a non-processing status without counting an attempt. */
  releaseMedia(id: number, status: MediaStatus): void {
    this.run("UPDATE messages SET media_status = ? WHERE id = ? AND media_status = 'processing'", status, id);
  }

  /** Permanently skips an unsupported or oversized file, drops `media_ref`, and refreshes FTS. */
  skipMedia(id: number, actualBytes?: number): void {
    transaction(this.db, () => {
      this.run(
        `UPDATE messages
         SET media_status = 'skipped', media_ref = NULL, media_bytes = COALESCE(?, media_bytes)
         WHERE id = ?`,
        actualBytes ?? null, id,
      );
      this.reindex(id);
    });
  }

  /** Startup recovery: resets interrupted in-flight audio (preserving queue semantics) and attachments. */
  recoverStaleMedia(audioTargetStatus: MediaStatus): { audio: number; media: number } {
    const audio = this.run(
      `UPDATE messages
       SET media_status = CASE WHEN media_ref IS NULL THEN 'failed' ELSE ? END,
           media_next_retry_at = NULL
       WHERE kind = 'audio' AND media_status = 'processing'`,
      audioTargetStatus,
    ).changes;
    const media = this.run(
      `UPDATE messages
       SET media_status = CASE WHEN media_ref IS NULL THEN 'failed' ELSE 'none' END
       WHERE kind IN ('image', 'document') AND media_status = 'processing'`,
    ).changes;
    return { audio, media };
  }

  /** Returns recent eligible unopened images/documents within the age window for contextual selection. */
  recentPendingMedia(
    chatIds: readonly string[],
    beforeId: number,
    limit: number,
    sinceTs: number,
    audience?: { localChatIds: readonly string[]; iceId: string },
  ): StoredMessage[] {
    if (limit <= 0 || chatIds.length === 0) return [];
    const localChatIds = JSON.stringify(audience?.localChatIds ?? []);
    const iceId = audience?.iceId ?? null;
    return this.all(
      `SELECT * FROM messages
       WHERE chat_id IN (SELECT value FROM json_each(?))
         AND id < ?
         AND ts >= ?
         AND is_bot = 0
         AND kind IN ('image', 'document')
         AND media_status = 'none'
         AND media_ref IS NOT NULL
         AND (? IS NULL OR chat_id IN (SELECT value FROM json_each(?)) OR ice_audience = ?)
       ORDER BY ts DESC, id DESC LIMIT ?`,
      JSON.stringify(chatIds), beforeId, sinceTs, iceId, localChatIds, iceId, limit,
    ).map(toMessage);
  }

  // ---------------------------------------------------------------- requests
  insertRequest(
    r: { chatId: string; triggerMessageId: number; requesterId: string; intent: Intent; targetKind: string },
    now: number,
  ): { id: number; inserted: boolean } {
    const res = this.run(
      `INSERT OR IGNORE INTO requests (chat_id, trigger_message_id, requester_id, intent, target_kind, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      r.chatId, r.triggerMessageId, r.requesterId, r.intent, r.targetKind, now, now,
    );
    if (res.changes === 1) return { id: res.lastInsertRowid, inserted: true };
    const existing = this.get('SELECT id FROM requests WHERE trigger_message_id = ?', r.triggerMessageId);
    return { id: Number(existing?.['id']), inserted: false };
  }

  getRequest(id: number) {
    const r = this.get('SELECT status, status_reason, cost_micros FROM requests WHERE id = ?', id);
    return r ? { status: r.status as RequestStatus, statusReason: s(r.status_reason), costMicros: Number(r.cost_micros) } : null;
  }

  requestByResponseMessage(messageId: number) {
    const r = this.get('SELECT id, target_message_id, sources FROM requests WHERE response_message_id = ?', messageId);
    return r
      ? { id: Number(r.id), targetMessageId: n(r.target_message_id), sources: r.sources ? (JSON.parse(String(r.sources)) as number[]) : [] }
      : null;
  }

  expirePendingRequests(now: number, reason: string): number {
    return this.run(
      "UPDATE requests SET status = 'expired', status_reason = ?, updated_at = ? WHERE status = 'pending'",
      reason, now,
    ).changes;
  }

  finishRequest(
    id: number,
    patch: {
      status: RequestStatus;
      reason?: string | null;
      targetMessageId?: number | null;
      responseLang?: string | null;
      responseMessageId?: number | null;
      sources?: number[];
      model?: string | null;
      costMicros?: number;
    },
    now: number,
  ): void {
    this.run(
      `UPDATE requests SET status = ?, status_reason = ?, target_message_id = COALESCE(?, target_message_id),
         response_lang = COALESCE(?, response_lang), response_message_id = COALESCE(?, response_message_id),
         sources = COALESCE(?, sources), model = COALESCE(?, model), cost_micros = cost_micros + ?, updated_at = ?
       WHERE id = ?`,
      patch.status, patch.reason ?? null, patch.targetMessageId ?? null, patch.responseLang ?? null, patch.responseMessageId ?? null,
      patch.sources ? JSON.stringify(patch.sources) : null, patch.model ?? null, patch.costMicros ?? 0, now, id,
    );
  }

  // ---------------------------------------------------------------- reactions
  private reactionAliases(participantId: string, extraAliases: readonly string[], phone: string | null): string[] {
    const set = new Set<string>([participantId, ...extraAliases]);
    if (phone) {
      for (const r of this.all('SELECT lid FROM identity_links WHERE phone = ?', phone)) {
        set.add(String(r['lid']));
      }
    }
    return [...set];
  }

  /** Inserts or replaces the active 👍/👎 reaction for (bot message, resolved participant), collapsing any prior LID alias. */
  upsertReaction(r: StoredReaction, extraAliases: readonly string[] = [], phone: string | null = null): void {
    transaction(this.db, () => {
      const stale = this.reactionAliases(r.participantId, extraAliases, phone).filter((id) => id !== r.participantId);
      if (stale.length > 0) {
        this.run(
          'DELETE FROM reactions WHERE message_id = ? AND participant_id IN (SELECT value FROM json_each(?))',
          r.messageId,
          JSON.stringify(stale),
        );
      }
      this.run(
        `INSERT INTO reactions (chat_id, message_id, request_id, participant_id, participant_role, emoji, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (message_id, participant_id) DO UPDATE SET
           chat_id = excluded.chat_id,
           request_id = excluded.request_id,
           participant_role = excluded.participant_role,
           emoji = excluded.emoji,
           ts = excluded.ts`,
        r.chatId, r.messageId, r.requestId, r.participantId, r.participantRole, r.emoji, r.timestamp,
      );
    });
  }

  deleteReaction(messageId: number, participantId: string, extraAliases: readonly string[] = [], phone: string | null = null): boolean {
    const aliases = this.reactionAliases(participantId, extraAliases, phone);
    return (
      this.run(
        'DELETE FROM reactions WHERE message_id = ? AND participant_id IN (SELECT value FROM json_each(?))',
        messageId,
        JSON.stringify(aliases),
      ).changes > 0
    );
  }

  listReactions(messageId?: number): StoredReaction[] {
    const rows =
      messageId === undefined
        ? this.all('SELECT * FROM reactions ORDER BY ts ASC, message_id ASC, participant_id ASC')
        : this.all('SELECT * FROM reactions WHERE message_id = ? ORDER BY ts ASC, participant_id ASC', messageId);
    return rows.map((r) => ({
      chatId: String(r['chat_id']),
      messageId: Number(r['message_id']),
      requestId: n(r['request_id']),
      participantId: String(r['participant_id']),
      participantRole: String(r['participant_role']) as ParticipantRole,
      emoji: String(r['emoji']) as FeedbackEmoji,
      timestamp: Number(r['ts']),
    }));
  }

  // ---------------------------------------------------------------- personal numbered items (tasks & schedules)
  private deleteOwnerItems(table: 'tasks' | 'scheduled_messages', owner: string, ids: readonly number[]): { removed: number[]; missing: number[] } {
    const deleted = new Set(
      this.all(`DELETE FROM ${table} WHERE owner = ? AND id IN (SELECT value FROM json_each(?)) RETURNING id`, owner, JSON.stringify(ids))
        .map((r) => Number(r['id'])),
    );
    const removed: number[] = [];
    const missing: number[] = [];
    for (const id of ids) (deleted.has(id) ? removed : missing).push(id);
    return { removed, missing };
  }

  private compactOwnerItems<T extends { id: number }>(table: 'tasks' | 'scheduled_messages', owner: string, items: T[]): T[] {
    if (items.every((item, i) => item.id === i + 1)) return items;
    return transaction(this.db, () =>
      items.map((item, i) => {
        const nextId = i + 1;
        if (item.id !== nextId) this.run(`UPDATE ${table} SET id = ? WHERE owner = ? AND id = ?`, nextId, owner, item.id);
        return { ...item, id: nextId };
      }),
    );
  }

  createTask(owner: string, chatId: string, text: string, now: number): StoredTask {
    return toTask(
      this.get(
        `INSERT INTO tasks (owner, id, chat_id, text, created_at)
         SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, ?
         FROM tasks WHERE owner = ?
         RETURNING owner, id, chat_id, text, created_at`,
        owner, chatId, text, now, owner,
      )!,
    );
  }

  listOpenTasks(owner: string): StoredTask[] {
    return this.all('SELECT owner, id, chat_id, text, created_at FROM tasks WHERE owner = ? ORDER BY id ASC', owner).map(toTask);
  }

  deleteTasks(owner: string, ids: readonly number[]): { closed: number[]; missing: number[] } {
    const { removed, missing } = this.deleteOwnerItems('tasks', owner, ids);
    return { closed: removed, missing };
  }

  compactTasks(owner: string): StoredTask[] {
    return this.compactOwnerItems('tasks', owner, this.listOpenTasks(owner));
  }

  createSchedule(owner: string, targetChatId: string, text: string, sendAt: number, now: number): StoredSchedule {
    return toSchedule(
      this.get(
        `INSERT INTO scheduled_messages (owner, id, target_chat_id, text, send_at, created_at)
         SELECT ?, COALESCE(MAX(id), 0) + 1, ?, ?, ?, ?
         FROM scheduled_messages WHERE owner = ?
         RETURNING owner, id, target_chat_id, text, send_at, created_at`,
        owner, targetChatId, text, sendAt, now, owner,
      )!,
    );
  }

  listPendingSchedules(owner: string): StoredSchedule[] {
    return this.all(
      'SELECT owner, id, target_chat_id, text, send_at, created_at FROM scheduled_messages WHERE owner = ? ORDER BY id ASC',
      owner,
    ).map(toSchedule);
  }

  listDueSchedules(now: number): StoredSchedule[] {
    return this.all(
      'SELECT owner, id, target_chat_id, text, send_at, created_at FROM scheduled_messages WHERE send_at <= ? ORDER BY send_at ASC, owner ASC, id ASC',
      now,
    ).map(toSchedule);
  }

  deleteSchedules(owner: string, ids: readonly number[]): { deleted: number[]; missing: number[] } {
    const { removed, missing } = this.deleteOwnerItems('scheduled_messages', owner, ids);
    return { deleted: removed, missing };
  }

  deleteSchedule(owner: string, id: number): boolean {
    return this.run('DELETE FROM scheduled_messages WHERE owner = ? AND id = ?', owner, id).changes === 1;
  }

  compactSchedules(owner: string): StoredSchedule[] {
    return this.compactOwnerItems('scheduled_messages', owner, this.listPendingSchedules(owner));
  }
}
