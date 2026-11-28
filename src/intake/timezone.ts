import tzLookup from '@photostructure/tz-lookup';

export type WallClockParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
};

export type TzResolutionResult = {
  utc?: string;
  ambiguousOffsets?: string[];
  nonexistent?: boolean;
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = FORMATTER_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'shortOffset',
    });
    FORMATTER_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

/** Look up an IANA timezone identifier offline from GPS coordinates. */
export function lookupTimezoneFromGps(lat: number, lon: number): string | undefined {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined;
  try {
    const tz = tzLookup(lat, lon);
    return typeof tz === 'string' && tz.length > 0 ? tz : undefined;
  } catch {
    return undefined;
  }
}

/** Parse EXIF or ISO wall-clock timestamp strings (e.g. "2026:06:21 13:10:00") into parts. */
export function parseWallClockParts(
  timestamp: string,
  subSecStr?: string,
): WallClockParts | undefined {
  const trimmed = timestamp.trim();
  const match = /^(\d{4})[:-](\d{2})[:-](\d{2})[T\s](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(
    trimmed,
  );
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? subSecStr?.replace(/\D/g, '');
  const millisecond = fracRaw ? Number(fracRaw.slice(0, 3).padEnd(3, '0')) : 0;

  if (
    !Number.isInteger(year) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return undefined;
  }

  // Validate calendar day (e.g. reject Feb 30).
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return undefined;
  }

  return { year, month, day, hour, minute, second, millisecond };
}

/** Format parsed wall-clock parts as "YYYY-MM-DD HH:mm:ss". */
export function formatWallClockString(parts: WallClockParts): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

/** Parse an offset string ("Z", "+02:00", "-04:00", "-0400", "-04") into minutes east of UTC. */
export function parseUtcOffsetMinutes(offsetStr: string): number | undefined {
  const s = offsetStr.trim().toUpperCase();
  if (s === 'Z' || s === 'UTC' || s === '+00:00' || s === '-00:00' || s === '+0000') {
    return 0;
  }
  const match = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(s);
  if (!match) return undefined;
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2]);
  const mins = Number(match[3] ?? '0');
  if (hours > 14 || mins > 59) return undefined;
  const total = sign * (hours * 60 + mins);
  return Math.abs(total) <= 14 * 60 ? total : undefined;
}

/** Format UTC offset in minutes as "±HH:MM". */
export function formatOffsetMinutes(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/** Combine a local wall-clock timestamp and explicit UTC offset into an ISO 8601 Z string. */
export function resolveWallClockWithOffset(
  timestamp: string,
  offsetStr: string,
  subSecStr?: string,
): string | undefined {
  const parts = parseWallClockParts(timestamp, subSecStr);
  const offsetMin = parseUtcOffsetMinutes(offsetStr);
  if (!parts || offsetMin === undefined) return undefined;

  const utcMs =
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
      parts.millisecond,
    ) -
    offsetMin * 60_000;
  return new Date(utcMs).toISOString();
}

function extractZonedParts(
  utcMs: number,
  timeZone: string,
): { parts: WallClockParts; offsetMinutes: number } | undefined {
  try {
    const fmt = getTzFormatter(timeZone);
    const formatted = fmt.formatToParts(new Date(utcMs));
    const map = new Map<string, string>();
    for (const entry of formatted) {
      map.set(entry.type, entry.value);
    }

    const year = Number(map.get('year'));
    const month = Number(map.get('month'));
    const day = Number(map.get('day'));
    const rawHour = Number(map.get('hour'));
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = Number(map.get('minute'));
    const second = Number(map.get('second'));
    const tzName = map.get('timeZoneName') ?? 'GMT';

    let offsetMinutes = 0;
    if (tzName !== 'GMT' && tzName !== 'UTC') {
      const m = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(tzName);
      if (!m) return undefined;
      const sign = m[1] === '-' ? -1 : 1;
      offsetMinutes = sign * (Number(m[2]) * 60 + Number(m[3] ?? '0'));
    }

    return {
      parts: {
        year,
        month,
        day,
        hour,
        minute,
        second,
        millisecond: 0,
      },
      offsetMinutes,
    };
  } catch {
    return undefined;
  }
}

function sameWallClockSecond(a: WallClockParts, b: WallClockParts): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  );
}

/**
 * Convert a local wall-clock timestamp in an IANA timezone to UTC ISO 8601 Z,
 * detecting DST fall-back repeated hours (ambiguous) and spring-forward gaps.
 */
export function resolveLocalWallClockInTz(
  timestamp: string,
  timeZone: string,
  subSecStr?: string,
): TzResolutionResult {
  const target = parseWallClockParts(timestamp, subSecStr);
  if (!target) return {};

  const wallAsUtcMs = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute,
    target.second,
    0,
  );

  // Two-step fixed-point estimate around wallAsUtcMs.
  const probe0 = extractZonedParts(wallAsUtcMs, timeZone);
  if (!probe0) return {};
  const baseGuessMs = wallAsUtcMs - probe0.offsetMinutes * 60_000;

  // Check standard & half-hour offsets around the fixed-point guess to catch all DST transitions.
  const candidateOffsetsMs = [-5400_000, -3600_000, -1800_000, 0, 1800_000, 3600_000, 5400_000];
  const matches = new Map<number, string>();

  for (const deltaMs of candidateOffsetsMs) {
    const candidateMs = baseGuessMs + deltaMs;
    const zoned = extractZonedParts(candidateMs, timeZone);
    if (!zoned) continue;
    if (sameWallClockSecond(zoned.parts, target)) {
      matches.set(candidateMs + target.millisecond, formatOffsetMinutes(zoned.offsetMinutes));
    }
  }

  if (matches.size === 1) {
    const [utcMs] = matches.keys();
    return { utc: utcMs !== undefined ? new Date(utcMs).toISOString() : undefined };
  }

  if (matches.size > 1) {
    // Sort chronologically (earlier instant = daylight offset, later instant = standard offset).
    const sorted = [...matches.entries()].sort((a, b) => a[0] - b[0]);
    return {
      ambiguousOffsets: sorted.map(([, offset]) => offset),
    };
  }

  // Zero exact matches -> spring-forward nonexistent local time (e.g. 02:30 during DST jump).
  const fallbackZoned = extractZonedParts(baseGuessMs, timeZone);
  if (!fallbackZoned) return { nonexistent: true };
  return {
    utc: new Date(baseGuessMs + target.millisecond).toISOString(),
    nonexistent: true,
  };
}
