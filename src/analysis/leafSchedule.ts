import type { LeafScheduleConfig } from './types';

export const DEFAULT_PEC_LEAF_ON_START = '05-20';
export const DEFAULT_PEC_LEAF_ON_END = '10-20';

const MMDD_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const monthDayFormatters = new Map<string, Intl.DateTimeFormat>();

function getMonthDayFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = monthDayFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
    });
    monthDayFormatters.set(tz, fmt);
  }
  return fmt;
}

/** Validates an `MM-DD` string, throwing a clear error on malformed input. */
export function assertValidMmDd(mmdd: string, label = 'date'): string {
  if (!MMDD_RE.test(mmdd)) {
    throw new Error(`Invalid ${label} "${mmdd}"; expected MM-DD (e.g. "05-20").`);
  }
  return mmdd;
}

/** Returns local civil `MM-DD` in IANA timezone `tz` for a UTC ISO 8601 timestamp. */
export function getLocalMonthDay(utc: string, tz: string): string {
  const epochMs = Date.parse(utc);
  if (!Number.isFinite(epochMs)) {
    throw new Error(`Invalid UTC timestamp "${utc}".`);
  }
  const parts = getMonthDayFormatter(tz).formatToParts(epochMs);
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  if (!month || !day) {
    throw new Error(`Failed to resolve local month-day for "${utc}" in "${tz}".`);
  }
  return `${month}-${day}`;
}

/**
 * Resolves deciduous canopy leaf state (`'on' | 'off'`) for a photo timestamp in `tz`.
 * Defaults to Prince Edward County (PEC) schedule: May 20 (`05-20`) through Oct 20 (`10-20`) inclusive.
 * Supports wrap-around `MM-DD` intervals (e.g. southern hemisphere `11-01` .. `04-01`).
 */
export function resolveLeafState(
  utc: string,
  tz: string,
  config: LeafScheduleConfig = { mode: 'pec-default' },
): 'on' | 'off' {
  if (config.mode === 'always-on') return 'on';
  if (config.mode === 'always-off') return 'off';

  const startMmDd = assertValidMmDd(
    config.mode === 'custom' && config.leafOnStartMmDd
      ? config.leafOnStartMmDd
      : DEFAULT_PEC_LEAF_ON_START,
    'leafOnStartMmDd',
  );
  const endMmDd = assertValidMmDd(
    config.mode === 'custom' && config.leafOnEndMmDd
      ? config.leafOnEndMmDd
      : DEFAULT_PEC_LEAF_ON_END,
    'leafOnEndMmDd',
  );

  const localMmDd = getLocalMonthDay(utc, tz);
  if (startMmDd <= endMmDd) {
    return localMmDd >= startMmDd && localMmDd <= endMmDd ? 'on' : 'off';
  }
  return localMmDd >= startMmDd || localMmDd <= endMmDd ? 'on' : 'off';
}
