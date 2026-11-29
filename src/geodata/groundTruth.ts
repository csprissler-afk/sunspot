import type {
  DayResult,
  HorizonMask,
  Spot,
} from '../../contracts/types.ts';
import { azToBin, evaluateDay, sunPosition } from '../engine/index.ts';
import type {
  GroundTruthComparison,
  GroundTruthEntry,
  SpotSevenDayRow,
  TransitionComparison,
  TransitionComparisonStatus,
} from './types.ts';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_MIN = 60_000;

export type EngineDayRunner = (date: string, spot: Spot, mask: HorizonMask) => DayResult;
export type EngineSunLocator = (
  utc: string,
  lat: number,
  lon: number,
  elevM?: number,
) => { azDeg: number; elDegApparent: number };

function parseHhMmToMin(hhmm?: string): number | null {
  if (!hhmm) return null;
  const trimmed = hhmm.trim();
  if (trimmed === '24:00') return 1440;
  const match = HHMM_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid local time "${hhmm}"; expected HH:MM (00:00–23:59).`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

function buildMaskVariants(mask: HorizonMask): {
  midMask: HorizonMask;
  minSunMask: HorizonMask;
  maxSunMask: HorizonMask;
} {
  const mid = mask.lo.map((loVal, idx) => 0.5 * (loVal + mask.hi[idx]!));
  return {
    midMask: { ...mask, lo: mid, hi: mid.slice() },
    minSunMask: { ...mask, lo: mask.hi.slice(), hi: mask.hi.slice() },
    maxSunMask: { ...mask, lo: mask.lo.slice(), hi: mask.lo.slice() },
  };
}

function getLocalWallParts(
  epochMs: number,
  tz: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  for (const part of fmt.formatToParts(epochMs)) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
  }
  return { year, month, day, hour, minute };
}

/** Converts local civil `YYYY-MM-DD` + `HH:MM` in `tz` to an ISO 8601 UTC timestamp. */
export function localDateTimeToUtcIso(date: string, hhmm: string, tz: string): string {
  const dMatch = DATE_RE.exec(date);
  if (!dMatch) throw new Error(`Invalid date "${date}"; expected YYYY-MM-DD.`);
  const minOfDay = parseHhMmToMin(hhmm);
  if (minOfDay === null) throw new Error(`Invalid time "${hhmm}".`);

  const year = Number(dMatch[1]);
  const month = Number(dMatch[2]);
  const day = Number(dMatch[3]);
  const hour = Math.floor(minOfDay / 60);
  const minute = minOfDay % 60;
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0);

  let guessMs = targetWallMs;
  for (let i = 0; i < 4; i++) {
    const p = getLocalWallParts(guessMs, tz);
    const gotWallMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    guessMs += targetWallMs - gotWallMs;
  }
  return new Date(Math.round(guessMs / MS_PER_MIN) * MS_PER_MIN).toISOString();
}

function computeImpliedElDelta(
  spot: Spot,
  midMask: HorizonMask,
  date: string,
  hhmm: string | undefined,
  locateSun: EngineSunLocator,
): number | null {
  if (!hhmm) return null;
  const utc = localDateTimeToUtcIso(date, hhmm, spot.tz);
  const pos = locateSun(utc, spot.lat, spot.lon, spot.elevM ?? 0);
  const bin = azToBin(pos.azDeg);
  const maskEl = midMask.lo[bin]!;
  return Number((pos.elDegApparent - maskEl).toFixed(2));
}

function evaluateTransition(
  kind: 'arrival' | 'departure',
  spot: Spot,
  midMask: HorizonMask,
  date: string,
  predMid: string | null,
  predEarliest: string | null,
  predLatest: string | null,
  dappledTime: string | undefined,
  clearSunTime: string | undefined,
  locateSun: EngineSunLocator,
  maxSunFallbackEnd?: string | null,
): TransitionComparison {
  const predMin = parseHhMmToMin(predMid ?? undefined);
  const earliestMin = parseHhMmToMin(predEarliest ?? undefined);
  const latestMin = parseHhMmToMin(predLatest ?? undefined);
  const fallbackEndMin = parseHhMmToMin(maxSunFallbackEnd ?? undefined);
  const dappledMin = parseHhMmToMin(dappledTime);
  const clearMin = parseHhMmToMin(clearSunTime);

  const errVsDappledMin =
    predMin !== null && dappledMin !== null ? predMin - dappledMin : null;
  const errVsClearSunMin =
    predMin !== null && clearMin !== null ? predMin - clearMin : null;

  const impliedElDeltaVsDappledDeg = computeImpliedElDelta(
    spot,
    midMask,
    date,
    dappledTime,
    locateSun,
  );
  const impliedElDeltaVsClearSunDeg = computeImpliedElDelta(
    spot,
    midMask,
    date,
    clearSunTime,
    locateSun,
  );

  let consistentWithBareBranchTransmission = false;
  let withinPredictedUncertaintyBand = false;
  let status: TransitionComparisonStatus = 'no observation recorded';

  const bandLo =
    earliestMin !== null && latestMin !== null
      ? Math.min(earliestMin, latestMin)
      : earliestMin !== null && fallbackEndMin !== null
        ? Math.min(earliestMin, fallbackEndMin)
        : null;
  const bandHi =
    earliestMin !== null && latestMin !== null
      ? Math.max(earliestMin, latestMin)
      : earliestMin !== null && fallbackEndMin !== null
        ? Math.max(earliestMin, fallbackEndMin)
        : null;

  const obsTimesPresent = dappledMin !== null || clearMin !== null;
  if (!obsTimesPresent) {
    status = 'no observation recorded';
  } else if (predMin === null) {
    status = 'no direct sun predicted';
    if (bandLo !== null && bandHi !== null) {
      const obsLo = Math.min(dappledMin ?? clearMin!, clearMin ?? dappledMin!);
      const obsHi = Math.max(dappledMin ?? clearMin!, clearMin ?? dappledMin!);
      withinPredictedUncertaintyBand = bandLo <= obsHi && bandHi >= obsLo;
    }
  } else if (dappledMin !== null && clearMin !== null) {
    const winLo = Math.min(dappledMin, clearMin);
    const winHi = Math.max(dappledMin, clearMin);
    if (predMin >= winLo && predMin <= winHi) {
      consistentWithBareBranchTransmission = true;
      status = 'consistent with bare-branch transmission';
    } else if (predMin < winLo) {
      status = 'earlier than window';
    } else {
      status = 'later than window';
    }

    if (bandLo !== null && bandHi !== null) {
      withinPredictedUncertaintyBand = bandLo <= winHi && bandHi >= winLo;
    }
  } else {
    const singleMin = (dappledMin ?? clearMin)!;
    status = Math.abs(predMin - singleMin) <= 5
      ? 'matches single observation'
      : 'offset from single observation';
    if (bandLo !== null && bandHi !== null) {
      withinPredictedUncertaintyBand = singleMin >= bandLo && singleMin <= bandHi;
    }
  }

  void kind;

  return {
    predictedTime: predMid,
    predictedEarliestTime: predEarliest,
    predictedLatestTime: predLatest,
    dappledObservedTime: dappledTime ?? null,
    clearSunObservedTime: clearSunTime ?? null,
    errVsDappledMin,
    errVsClearSunMin,
    impliedElDeltaVsDappledDeg,
    impliedElDeltaVsClearSunDeg,
    consistentWithBareBranchTransmission,
    withinPredictedUncertaintyBand,
    status,
  };
}

function firstStart(day: DayResult): string | null {
  return day.intervals.length > 0 ? day.intervals[0]!.start : null;
}

function lastEnd(day: DayResult): string | null {
  return day.intervals.length > 0
    ? day.intervals[day.intervals.length - 1]!.end
    : null;
}

/**
 * Compares one logged clear-day ground-truth record against `/src/engine` `evaluateDay`
 * predictions for a spot's geodata `HorizonMask`.
 */
export function compareGroundTruthEntry(
  spot: Spot,
  mask: HorizonMask,
  entry: GroundTruthEntry,
  runDay: EngineDayRunner = evaluateDay,
  locateSun: EngineSunLocator = sunPosition,
): GroundTruthComparison {
  const { midMask, minSunMask, maxSunMask } = buildMaskVariants(mask);
  const predictedDay = runDay(entry.date, spot, midMask);
  const minSunDay = runDay(entry.date, spot, minSunMask);
  const maxSunDay = runDay(entry.date, spot, maxSunMask);

  const arrival = evaluateTransition(
    'arrival',
    spot,
    midMask,
    entry.date,
    firstStart(predictedDay),
    firstStart(maxSunDay),
    firstStart(minSunDay),
    entry.arrival?.firstDappled,
    entry.arrival?.clearSun,
    locateSun,
    lastEnd(maxSunDay),
  );

  const departure = evaluateTransition(
    'departure',
    spot,
    midMask,
    entry.date,
    lastEnd(predictedDay),
    lastEnd(minSunDay),
    lastEnd(maxSunDay),
    entry.departure?.lastDappled,
    entry.departure?.clearSunEnds,
    locateSun,
    firstStart(maxSunDay),
  );

  return {
    entry,
    predictedDay,
    predictedIntervals: predictedDay.intervals,
    arrival,
    departure,
  };
}

export function evaluateGroundTruthSuite(
  spotsById: ReadonlyMap<string, Spot>,
  masksBySpotId: ReadonlyMap<string, HorizonMask>,
  entries: readonly GroundTruthEntry[],
  runDay: EngineDayRunner = evaluateDay,
  locateSun: EngineSunLocator = sunPosition,
): GroundTruthComparison[] {
  const results: GroundTruthComparison[] = [];
  for (const entry of entries) {
    const spot = spotsById.get(entry.spotId);
    const mask = masksBySpotId.get(entry.spotId);
    if (!spot || !mask) {
      throw new Error(
        `Ground-truth entry "${entry.id}" references unknown spotId "${entry.spotId}".`,
      );
    }
    results.push(compareGroundTruthEntry(spot, mask, entry, runDay, locateSun));
  }
  return results;
}

function fmtErr(errMin: number | null): string {
  if (errMin === null) return '—';
  const sign = errMin > 0 ? '+' : '';
  return `${sign}${errMin} min`;
}

function fmtDeg(deg: number | null): string {
  if (deg === null) return '—';
  const sign = deg > 0 ? '+' : '';
  return `${sign}${deg.toFixed(2)}°`;
}

/** Formats a plain-text report summarizing observed vs predicted transitions in minutes & degrees. */
export function formatGroundTruthReport(
  comparisons: readonly GroundTruthComparison[],
): string {
  if (comparisons.length === 0) {
    return 'No ground-truth observations logged yet in data/ground-truth.json.';
  }
  const lines: string[] = [
    '# SunSpot Geodata Ground-Truth Validation Report',
    '',
    '| Spot | Date | Transition | Predicted (band) | Dappled Obs | Clear-Sun Obs | Err vs Dappled | Err vs Clear | Implied ΔEl (Dap / Clr) | Verdict |',
    '|---|---|---|---|---|---|---:|---:|---|---|',
  ];

  for (const c of comparisons) {
    const rows: Array<{ name: string; t: TransitionComparison }> = [
      { name: 'Arrive', t: c.arrival },
      { name: 'Depart', t: c.departure },
    ];
    for (const r of rows) {
      const band =
        r.t.predictedEarliestTime && r.t.predictedLatestTime
          ? `${r.t.predictedTime ?? '—'} (${r.t.predictedEarliestTime}–${r.t.predictedLatestTime})`
          : (r.t.predictedTime ?? 'none');
      lines.push(
        `| ${c.entry.spotId} | ${c.entry.date} | ${r.name} | ${band} | ${r.t.dappledObservedTime ?? '—'} | ${r.t.clearSunObservedTime ?? '—'} | ${fmtErr(r.t.errVsDappledMin)} | ${fmtErr(r.t.errVsClearSunMin)} | ${fmtDeg(r.t.impliedElDeltaVsDappledDeg)} / ${fmtDeg(r.t.impliedElDeltaVsClearSunDeg)} | ${r.t.status} |`,
      );
    }
  }
  return lines.join('\n');
}

export const ZERO_CLEAR_SUN_LABEL = 'no clear-sun hours (leaf-on Oct 2022 lidar)';

function addDaysYmd(ymd: string, deltaDays: number): string {
  const match = DATE_RE.exec(ymd);
  if (!match) throw new Error(`Invalid date "${ymd}".`);
  const dt = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays),
  );
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Computes predicted sun-arrive and sun-leave times across `days` consecutive local dates
 * starting on `startDateYmd` using `/src/engine` `evaluateDay`.
 */
export function computeSevenDayForecast(
  spot: Spot,
  mask: HorizonMask,
  startDateYmd: string,
  days = 7,
  runDay: EngineDayRunner = evaluateDay,
): SpotSevenDayRow[] {
  const { midMask, minSunMask, maxSunMask } = buildMaskVariants(mask);
  const flatMask: HorizonMask = {
    spotId: spot.id,
    leaf: 'off',
    binDeg: 1,
    lo: new Array<number>(360).fill(0),
    hi: new Array<number>(360).fill(0),
  };

  const rows: SpotSevenDayRow[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDaysYmd(startDateYmd, i);
    const flatDay = runDay(date, spot, flatMask);
    const midDay = runDay(date, spot, midMask);
    const minDay = runDay(date, spot, minSunMask);
    const maxDay = runDay(date, spot, maxSunMask);

    const sr = firstStart(flatDay) ?? '—';
    const ss = lastEnd(flatDay) ?? '—';
    const minH = Number(minDay.directSunH[0].toFixed(2));
    const maxH = Number(maxDay.directSunH[1].toFixed(2));
    const hasZeroClearSun =
      (midDay.directSunH[0] === 0 && midDay.intervals.length === 0) ||
      maxH <= 0.01;

    rows.push({
      date,
      sunriseToSunset: `${sr}–${ss}`,
      predictedArrive: firstStart(midDay),
      predictedLeave: lastEnd(midDay),
      earliestArrive: firstStart(maxDay),
      latestLeave: lastEnd(maxDay),
      directSunH: [minH, maxH],
      clearEnergyKWhM2: Number(midDay.energyKWhM2.clear.toFixed(2)),
      ...(hasZeroClearSun ? { statusLabel: ZERO_CLEAR_SUN_LABEL } : {}),
    });
  }
  return rows;
}
