import type { LocalClock } from './local-clock.ts';
import { detectLang } from './text.ts';
import type { ChatType, Lang } from './types.ts';

/** Pure domain rules, parsers, and formatters for Admin and ICE personal scheduled messages (0 I/O). */

export type ScheduleCommand =
  | { kind: 'list' }
  | { kind: 'cancel'; ids: number[] };

export interface ScheduleTarget {
  chatId: string;
  type: ChatType;
  name: string;
}

export interface ScheduleSpec {
  targetChatId: string;
  text: string;
  /** Explicit local `"YYYY-MM-DD HH:mm"` in configured TIMEZONE, or `null` for next business opening. */
  sendAt: string | null;
}

export interface StoredSchedule {
  owner: string;
  id: number;
  targetChatId: string;
  text: string;
  sendAt: number;
}

function parseHashIdList(raw: string): number[] {
  const trimmed = raw.trim();
  const tokens = trimmed ? trimmed.split(/[\s,]+/).filter(Boolean) : [];
  const ids: number[] = [];
  for (const token of tokens) {
    const m = /^#?([1-9]\d*)$/.exec(token);
    const id = m ? Number(m[1]) : NaN;
    if (!Number.isSafeInteger(id)) return [];
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function isWeekday(weekday: string): boolean {
  return weekday !== 'Sat' && weekday !== 'Sun';
}

function nextBusinessOpening(ms: number, clock: LocalClock): number {
  const p = clock.parts(ms);
  if (isWeekday(p.weekday) && p.hour < 9) {
    return clock.toUtcMs(p.year, p.month, p.day, 9, 0)!;
  }
  const baseDayMs = Date.UTC(p.year, p.month - 1, p.day);
  for (let add = 1; add <= 7; add++) {
    const d = new Date(baseDayMs + add * 86_400_000);
    const utc = clock.toUtcMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 9, 0);
    if (utc !== null && isWeekday(clock.parts(utc).weekday)) return utc;
  }
  return ms;
}

/** Resolves reply language for personal DM schedule commands: profile -> fallback text -> defaultLang. */
export function resolvePersonalLang(opts: {
  profile: { pt: number; zh: number } | null;
  fallbackText?: string | null;
  defaultLang: Lang;
}): Lang {
  if (opts.profile && opts.profile.pt !== opts.profile.zh) return opts.profile.zh > opts.profile.pt ? 'zh' : 'pt';
  const fallback = detectLang(opts.fallbackText);
  if (fallback === 'pt' || fallback === 'zh') return fallback;
  return opts.defaultLang;
}

/** Deterministic, case-insensitive parser for `/s` and `/sx <id...>` (0 AI calls). */
export function parseScheduleCommand(raw: string | null | undefined): ScheduleCommand | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^\/s$/i.test(text)) return { kind: 'list' };

  const cancelMatch = /^\/sx(?:\s+([\s\S]*))?$/i.exec(text);
  return cancelMatch ? { kind: 'cancel', ids: parseHashIdList(cancelMatch[1] ?? '') } : null;
}

/** Parses the optional `schedule` object returned by Gemini's structured respond JSON. */
export function parseScheduleSpec(raw: unknown): ScheduleSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const targetChatId = typeof obj['targetChatId'] === 'string' ? obj['targetChatId'].trim() : '';
  const text = typeof obj['text'] === 'string' ? obj['text'].trim() : '';
  const rawSendAt = obj['sendAt'];
  const sendAt = typeof rawSendAt === 'string' && rawSendAt.trim() ? rawSendAt.trim() : null;
  if (!targetChatId || !text) return null;
  return { targetChatId, text, sendAt };
}

/**
 * Resolves a schedule timestamp in the configured local time zone:
 * - Explicit `"YYYY-MM-DD HH:mm"` (or ISO `T`): uses exact local time if strictly in the future.
 * - Explicit `"YYYY-MM-DD"` (date only): defaults to `09:00` (advancing weekend dates to Monday `09:00`) if strictly future.
 * - `null`: schedules for `09:00` of the next Mon–Fri business opening.
 * - Invalid or past values return `null`.
 */
export function resolveScheduleSendAt(rawSendAt: string | null, nowMs: number, clock: LocalClock): number | null {
  if (rawSendAt === null) return nextBusinessOpening(nowMs, clock);

  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/.exec(rawSendAt);
  if (dtMatch) {
    const utc = clock.toUtcMs(
      Number(dtMatch[1]),
      Number(dtMatch[2]),
      Number(dtMatch[3]),
      Number(dtMatch[4]),
      Number(dtMatch[5]),
    );
    return utc !== null && utc > nowMs ? utc : null;
  }

  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawSendAt);
  if (dateMatch) {
    const utc = clock.toUtcMs(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3]), 9, 0);
    if (utc === null) return null;
    const resolved = isWeekday(clock.parts(utc).weekday) ? utc : nextBusinessOpening(utc, clock);
    return resolved > nowMs ? resolved : null;
  }

  return null;
}

export function formatScheduleTarget(chatId: string, type: ChatType, name: string | null, lang: Lang): string {
  if (type === 'direct') return lang === 'zh' ? '私聊' : 'Seu privado';
  return name?.trim() || chatId;
}

export function formatScheduleList(
  items: ReadonlyArray<{ id: number; when: string; target: string; text: string }>,
  lang: Lang,
): string {
  if (items.length === 0) {
    return lang === 'zh' ? '目前没有待发送的定时消息。' : 'Nenhum agendamento pendente.';
  }
  const header = lang === 'zh' ? '待发送的定时消息：' : 'Agendamentos pendentes:';
  return [header, ...items.map((i) => `#${i.id} · ${i.when} · ${i.target} — ${i.text}`)].join('\n');
}

export function formatScheduleInvalidId(lang: Lang): string {
  return lang === 'zh'
    ? '请提供有效的编号，例如：/sx 1 或 /sx 1 2'
    : 'Informe um ou mais IDs válidos. Ex.: /sx 1 ou /sx 1 2';
}

export function formatSchedulesCancelled(deleted: readonly number[], missing: readonly number[], lang: Lang): string {
  const joinIds = (ids: readonly number[]) => ids.map((id) => `#${id}`).join(lang === 'zh' ? '、' : ', ');
  if (lang === 'zh') {
    if (deleted.length === 0) return `未找到定时消息 ${joinIds(missing)}。`;
    const base = `已取消定时消息 ${joinIds(deleted)}。`;
    return missing.length > 0 ? `${base} 未找到：${joinIds(missing)}。` : base;
  }
  const pick = (singular: string, plural: string, n: number) => (n === 1 ? singular : plural);
  if (deleted.length === 0) {
    return `${pick('Agendamento', 'Agendamentos', missing.length)} ${joinIds(missing)} ${pick('não encontrado', 'não encontrados', missing.length)}.`;
  }
  const base = `${pick('Agendamento', 'Agendamentos', deleted.length)} ${joinIds(deleted)} ${pick('cancelado', 'cancelados', deleted.length)}.`;
  if (missing.length === 0) return base;
  const miss = pick('não encontrado', 'não encontrados', missing.length);
  return `${base} ${miss[0]!.toUpperCase()}${miss.slice(1)}: ${joinIds(missing)}.`;
}

export function formatScheduleConfirmation(
  schedule: StoredSchedule,
  targetLabel: string,
  formattedWhen: string,
  lang: Lang,
): string {
  return lang === 'zh'
    ? `已定时 #${schedule.id}（${formattedWhen} · ${targetLabel} · 取消：/sx ${schedule.id}）：\n“${schedule.text}”`
    : `Agendado #${schedule.id} para ${formattedWhen} em ${targetLabel} (cancelar: /sx ${schedule.id}):\n"${schedule.text}"`;
}
