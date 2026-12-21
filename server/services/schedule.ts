import { ApiError } from '../lib/errors.js';

/**
 * Timezone-aware workflow scheduling. All computation is stored as UTC
 * timestamps (workflows.next_run_at); the job worker only compares with now().
 */

export type ScheduleType = 'interval' | 'daily' | 'weekly' | 'monthly';

export interface ScheduleInput {
  scheduleType?: string;
  intervalMinutes?: number;
  time?: string;
  timezone?: string;
  daysOfWeek?: number[];
  dayOfMonth?: number;
}

export interface NormalizedSchedule {
  type: ScheduleType;
  timezone: string;
  intervalMinutes: number;
  time: { hour: number; minute: number };
  daysOfWeek: number[];
  dayOfMonth: number;
}

const DEFAULT_TZ = 'UTC';

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseTime(value: unknown): { hour: number; minute: number } {
  const raw = String(value ?? '09:00').trim();
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (!match) throw ApiError.badRequest('Schedule time must use HH:MM (24-hour) format');
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function normalizeSchedule(raw: ScheduleInput): NormalizedSchedule {
  const typeRaw = String(raw.scheduleType ?? 'interval').trim().toLowerCase();
  const type = (typeRaw === 'custom' ? 'interval' : typeRaw) as ScheduleType;
  if (!['interval', 'daily', 'weekly', 'monthly'].includes(type)) {
    throw ApiError.badRequest('Schedule type must be interval, daily, weekly or monthly');
  }
  const timezone = String(raw.timezone ?? DEFAULT_TZ).trim() || DEFAULT_TZ;
  if (!isValidTimezone(timezone)) throw ApiError.badRequest(`Unknown timezone: ${timezone}`);

  let intervalMinutes = Number(raw.intervalMinutes ?? 60);
  if (!Number.isFinite(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 10080) {
    throw ApiError.badRequest('Interval must be between 1 and 10080 minutes');
  }
  intervalMinutes = Math.round(intervalMinutes);

  const time = parseTime(raw.time);

  let daysOfWeek = Array.isArray(raw.daysOfWeek)
    ? raw.daysOfWeek.map((day) => Number(day)).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    : [];
  daysOfWeek = Array.from(new Set(daysOfWeek)).sort((a, b) => a - b);
  if (type === 'weekly' && !daysOfWeek.length) {
    throw ApiError.badRequest('Weekly schedules need at least one day of the week (0 = Sunday … 6 = Saturday)');
  }

  let dayOfMonth = Number(raw.dayOfMonth ?? 1);
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    throw ApiError.badRequest('Monthly schedules need a day of month between 1 and 31');
  }

  return { type, timezone, intervalMinutes, time, daysOfWeek, dayOfMonth };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function zonedParts(date: Date, timezone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return {
    year: parts.year ?? 1970,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour === 24 ? 0 : parts.hour ?? 0,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  };
}

function offsetMs(date: Date, timezone: string): number {
  const p = zonedParts(date, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Converts a wall-clock time in a timezone to the matching UTC instant. */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let ts = guess - offsetMs(new Date(guess), timezone);
  // A second pass corrects across a DST boundary.
  const secondOffset = offsetMs(new Date(ts), timezone);
  ts = guess - secondOffset;
  return new Date(ts);
}

function addDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Next UTC instant strictly after `from` for the schedule, or null if none. */
export function computeNextRun(raw: ScheduleInput, from: Date = new Date()): Date | null {
  if (!raw || typeof raw !== 'object') return null;
  const schedule = normalizeSchedule(raw);

  if (schedule.type === 'interval') {
    return new Date(from.getTime() + schedule.intervalMinutes * 60_000);
  }

  const local = zonedParts(from, schedule.timezone);
  const { hour, minute } = schedule.time;

  if (schedule.type === 'daily') {
    for (let offset = 0; offset <= 2; offset += 1) {
      const date = addDays(local.year, local.month, local.day, offset);
      const candidate = zonedTimeToUtc(date.year, date.month, date.day, hour, minute, schedule.timezone);
      if (candidate.getTime() > from.getTime()) return candidate;
    }
    return null;
  }

  if (schedule.type === 'weekly') {
    for (let offset = 0; offset <= 8; offset += 1) {
      const date = addDays(local.year, local.month, local.day, offset);
      if (!schedule.daysOfWeek.includes(weekdayOf(date.year, date.month, date.day))) continue;
      const candidate = zonedTimeToUtc(date.year, date.month, date.day, hour, minute, schedule.timezone);
      if (candidate.getTime() > from.getTime()) return candidate;
    }
    return null;
  }

  // Monthly: clamp to the last day of shorter months (e.g. day 31 in April).
  for (let offset = 0; offset <= 13; offset += 1) {
    const base = new Date(Date.UTC(local.year, local.month - 1 + offset, 1));
    const year = base.getUTCFullYear();
    const month = base.getUTCMonth() + 1;
    const day = Math.min(schedule.dayOfMonth, daysInMonth(year, month));
    const candidate = zonedTimeToUtc(year, month, day, hour, minute, schedule.timezone);
    if (candidate.getTime() > from.getTime()) return candidate;
  }
  return null;
}

/** Short human label used in API responses and the UI. */
export function describeSchedule(raw: ScheduleInput): string {
  const schedule = normalizeSchedule(raw);
  const hh = String(schedule.time.hour).padStart(2, '0');
  const mm = String(schedule.time.minute).padStart(2, '0');
  if (schedule.type === 'interval') return `Every ${schedule.intervalMinutes} minutes`;
  if (schedule.type === 'daily') return `Daily at ${hh}:${mm} (${schedule.timezone})`;
  if (schedule.type === 'weekly') {
    const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return `Weekly on ${schedule.daysOfWeek.map((day) => names[day]).join(', ')} at ${hh}:${mm} (${schedule.timezone})`;
  }
  return `Monthly on day ${schedule.dayOfMonth} at ${hh}:${mm} (${schedule.timezone})`;
}

/** Validates a schedule trigger config or throws a 400 with a clear message. */
export function validateScheduleConfig(raw: ScheduleInput): NormalizedSchedule {
  return normalizeSchedule(raw);
}
