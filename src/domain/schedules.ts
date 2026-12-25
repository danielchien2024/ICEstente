import { isWeekday, nextBusinessOpening, type LocalClock } from './local-clock.ts';
import type { ChatType, Lang } from './types.ts';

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
  /** Explicit local `"YYYY-MM-DD HH:mm"` in configured TIMEZONE, or `null` for default business window. */
  sendAt: string | null;
}

export interface StoredSchedule {
  owner: string;
  id: number;
  targetChatId: string;
  text: string;
  sendAt: number;
  createdAt: number;
}

/** Deterministic, case-insensitive parser for `/s` and `/sx <id...>` commands (0 AI calls). */
export function parseScheduleCommand(raw: string | null | undefined): ScheduleCommand | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^\/s$/i.test(text)) return { kind: 'list' };

  const cancelMatch = /^\/sx(?:\s+([\s\S]*))?$/i.exec(text);
  if (!cancelMatch) return null;

  const arg = (cancelMatch[1] ?? '').trim();
  const tokens = arg ? arg.split(/[\s,]+/).filter(Boolean) : [];
  const ids: number[] = [];
  for (const token of tokens) {
    const m = /^#?([1-9]\d*)$/.exec(token);
    const id = m ? Number(m[1]) : NaN;
    if (!Number.isSafeInteger(id)) return { kind: 'cancel', ids: [] };
    if (!ids.includes(id)) ids.push(id);
  }
  return { kind: 'cancel', ids };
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
 * - `null`: always schedules for `09:00` of the next Mon–Fri business opening (today `09:00` if weekday before `09:00`, else next weekday `09:00`).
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
  if (deleted.length === 0) {
    return missing.length === 1
      ? `Agendamento ${joinIds(missing)} não encontrado.`
      : `Agendamentos ${joinIds(missing)} não encontrados.`;
  }
  const base =
    deleted.length === 1
      ? `Agendamento ${joinIds(deleted)} cancelado.`
      : `Agendamentos ${joinIds(deleted)} cancelados.`;
  if (missing.length === 0) return base;
  const missLabel = missing.length === 1 ? 'Não encontrado' : 'Não encontrados';
  return `${base} ${missLabel}: ${joinIds(missing)}.`;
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
