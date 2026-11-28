/**
 * Zero-dependency DST-aware IANA timezone helpers using ES2022 Intl.DateTimeFormat.
 *
 * Internal solar physics always runs in UTC epoch milliseconds. Local civil dates
 * (`YYYY-MM-DD`) and local clock times (`HH:MM`) in an arbitrary IANA timezone are
 * resolved here without external timezone libraries.
 */

const MS_PER_MIN = 60_000;
const MS_PER_DAY = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type CalendarDate = {
  year: number;
  month: number;
  day: number;
};

type LocalDateTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

type OffsetSegment = {
  startMs: number;
  endMs: number;
  offsetMin: number;
};

export type LocalDaySchedule = {
  date: string;
  startMs: number;
  endMs: number;
  minuteCount: number;
  segments: OffsetSegment[];
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

/** Parses and validates a strict `YYYY-MM-DD` calendar date string. */
export function parseCalendarDate(date: string): CalendarDate {
  const match = DATE_RE.exec(date);
  if (!match) {
    throw new Error(`Invalid calendar date "${date}"; expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Non-existent calendar date "${date}".`);
  }
  return { year, month, day };
}

/** Formats calendar components as `YYYY-MM-DD`. */
export function formatCalendarDate(year: number, month: number, day: number): string {
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Returns the `YYYY-MM-DD` calendar date `deltaDays` days after `date`. */
export function addCalendarDays(date: string, deltaDays: number): string {
  const { year, month, day } = parseCalendarDate(date);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatCalendarDate(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
  );
}

/** Compares two valid `YYYY-MM-DD` dates (`< 0`, `0`, `> 0`). */
export function daysBetweenInclusive(fromDate: string, toDate: string): number {
  const a = parseCalendarDate(fromDate);
  const b = parseCalendarDate(toDate);
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / MS_PER_DAY) + 1;
}

function getLocalParts(epochMs: number, tz: string): LocalDateTimeParts {
  const parts = getFormatter(tz).formatToParts(epochMs);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }
  return { year, month, day, hour, minute, second };
}

/** Returns local UTC offset in whole minutes (`localWallMs - utcMs`) at `epochMs`. */
export function getUtcOffsetMinutes(epochMs: number, tz: string): number {
  const p = getLocalParts(epochMs, tz);
  const wallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const flooredSecMs = Math.floor(epochMs / 1000) * 1000;
  return Math.round((wallMs - flooredSecMs) / MS_PER_MIN);
}

function localDateKey(p: LocalDateTimeParts): number {
  return Date.UTC(p.year, p.month - 1, p.day);
}

/**
 * Finds the exact first UTC millisecond (at minute precision) where the local
 * calendar date in `tz` reaches or exceeds `targetDate`.
 */
function findStartOfLocalDateMs(targetDate: string, tz: string): number {
  const { year, month, day } = parseCalendarDate(targetDate);
  const targetKey = Date.UTC(year, month - 1, day);

  // Two fixed-point iterations converge within seconds for all real timezones.
  let t = targetKey;
  for (let i = 0; i < 3; i++) {
    const p = getLocalParts(t, tz);
    const wallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    t += targetKey - wallMs;
  }
  // Align to whole UTC minute, then step to exact first minute with localDate >= targetKey.
  t = Math.floor(t / MS_PER_MIN) * MS_PER_MIN;
  while (localDateKey(getLocalParts(t, tz)) < targetKey) {
    t += MS_PER_MIN;
  }
  while (localDateKey(getLocalParts(t - MS_PER_MIN, tz)) >= targetKey) {
    t -= MS_PER_MIN;
  }
  return t;
}

function findTransitionMinute(
  loMs: number,
  hiMs: number,
  loOffset: number,
  tz: string,
): number {
  let lo = loMs;
  let hi = hiMs;
  while (hi - lo > MS_PER_MIN) {
    const mid = lo + Math.floor((hi - lo) / (2 * MS_PER_MIN)) * MS_PER_MIN;
    if (getUtcOffsetMinutes(mid, tz) === loOffset) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
}

/**
 * Builds an exact minute-aligned schedule for a local calendar date in `tz`.
 * Inside the returned day `[startMs, endMs)`, `formatLocalTimeForStep` performs
 * zero `Intl.DateTimeFormat` calls even across spring-forward / fall-back DST days.
 */
export function buildLocalDaySchedule(date: string, tz: string): LocalDaySchedule {
  const startMs = findStartOfLocalDateMs(date, tz);
  const nextDate = addCalendarDays(date, 1);
  const endMs = findStartOfLocalDateMs(nextDate, tz);
  const minuteCount = Math.round((endMs - startMs) / MS_PER_MIN);

  const midMs = startMs + Math.floor(minuteCount / 2) * MS_PER_MIN;
  const lastMs = endMs - MS_PER_MIN;

  const offStart = getUtcOffsetMinutes(startMs, tz);
  const offMid = getUtcOffsetMinutes(midMs, tz);
  const offEnd = getUtcOffsetMinutes(lastMs, tz);

  const segments: OffsetSegment[] = [];
  if (offStart === offMid && offMid === offEnd) {
    segments.push({ startMs, endMs, offsetMin: offStart });
  } else if (offStart === offMid) {
    const split = findTransitionMinute(midMs, lastMs, offStart, tz);
    segments.push({ startMs, endMs: split, offsetMin: offStart });
    segments.push({ startMs: split, endMs, offsetMin: offEnd });
  } else if (offMid === offEnd) {
    const split = findTransitionMinute(startMs, midMs, offStart, tz);
    segments.push({ startMs, endMs: split, offsetMin: offStart });
    segments.push({ startMs: split, endMs, offsetMin: offEnd });
  } else {
    const split1 = findTransitionMinute(startMs, midMs, offStart, tz);
    const split2 = findTransitionMinute(midMs, lastMs, offMid, tz);
    segments.push({ startMs, endMs: split1, offsetMin: offStart });
    segments.push({ startMs: split1, endMs: split2, offsetMin: offMid });
    segments.push({ startMs: split2, endMs, offsetMin: offEnd });
  }

  return { date, startMs, endMs, minuteCount, segments };
}

/**
 * Formats the local `HH:MM` clock string at step `k` (`epochMs = startMs + k * 60_000`)
 * using pre-resolved piecewise-constant UTC offset segments.
 */
export function formatScheduleTime(schedule: LocalDaySchedule, stepIndex: number): string {
  if (stepIndex === schedule.minuteCount) {
    return '24:00';
  }
  const epochMs = schedule.startMs + stepIndex * MS_PER_MIN;
  let offsetMin = schedule.segments[0]?.offsetMin ?? 0;
  for (let i = 0; i < schedule.segments.length; i++) {
    const seg = schedule.segments[i]!;
    if (epochMs >= seg.startMs && epochMs < seg.endMs) {
      offsetMin = seg.offsetMin;
      break;
    }
  }
  const wallMin = Math.floor(epochMs / MS_PER_MIN) + offsetMin;
  const minuteOfDay = ((wallMin % 1440) + 1440) % 1440;
  const hh = Math.floor(minuteOfDay / 60);
  const mm = minuteOfDay % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
