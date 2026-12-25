export interface LocalTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  date: string;
  weekday: string;
}

export interface LocalClock {
  parts(ms: number): LocalTimeParts;
  formatDateTime(ms: number): string;
  toUtcMs(year: number, month: number, day: number, hour: number, minute: number): number | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Pure local clock/calendar utility shared by tasks and scheduled messages (zero I/O). */
export function createLocalClock(timeZone: string): LocalClock {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });

  const parts = (ms: number): LocalTimeParts => {
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let minute = 0;
    let weekday = '';
    for (const p of dtf.formatToParts(ms)) {
      if (p.type === 'year') year = Number(p.value);
      else if (p.type === 'month') month = Number(p.value);
      else if (p.type === 'day') day = Number(p.value);
      else if (p.type === 'hour') hour = Number(p.value) % 24;
      else if (p.type === 'minute') minute = Number(p.value);
      else if (p.type === 'weekday') weekday = p.value;
    }
    return {
      year,
      month,
      day,
      hour,
      minute,
      date: `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`,
      weekday,
    };
  };

  const formatDateTime = (ms: number): string => {
    const p = parts(ms);
    return `${p.date} ${pad2(p.hour)}:${pad2(p.minute)}`;
  };

  const toUtcMs = (year: number, month: number, day: number, hour: number, minute: number): number | null => {
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return null;
    }
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return null;
    }
    const targetWallMs = Date.UTC(year, month - 1, day, hour, minute);
    let utcMs = targetWallMs;
    for (let i = 0; i < 2; i++) {
      const p = parts(utcMs);
      const diff = targetWallMs - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
      if (diff === 0) break;
      utcMs += diff;
    }
    return utcMs;
  };

  return { parts, formatDateTime, toUtcMs };
}

export function isWeekday(weekday: string): boolean {
  return weekday !== 'Sat' && weekday !== 'Sun';
}

/** Snaps a local timestamp into Mon–Fri 09:00–16:00 (or 09:00 of the next weekday when outside). */
export function snapToBusinessWindow(ms: number, clock: LocalClock): number {
  const p = clock.parts(ms);
  const inWindow = isWeekday(p.weekday) && p.hour >= 9 && (p.hour < 16 || (p.hour === 16 && p.minute === 0));
  if (inWindow) return ms;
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
