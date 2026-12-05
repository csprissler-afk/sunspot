import type {
  DayResult,
  HorizonMask,
  Spot,
} from '../../contracts/types.ts';
import {
  azToBin,
  clearSky,
  DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
  DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  effectiveSvf,
  evaluateDay,
  hasTransmittingOccluder,
  isTransmittingOccluder,
  sunPosition,
  type ClearSkyIrradiance,
  type ClearSkySite,
  type EvaluateDayOptions,
} from '../engine/index.ts';
import type {
  GroundTruthComparison,
  GroundTruthEntry,
  GroundTruthLightMeterReading,
  LightMeterCalibrationResult,
  SpotSevenDayRow,
  TransitionComparison,
  TransitionComparisonStatus,
} from './types.ts';

export type { LightMeterCalibrationResult };

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_MIN = 60_000;
const DEG2RAD = Math.PI / 180;
const DLI_MOL_PER_KWH = 7.2;

export type EngineDayRunner = (
  date: string,
  spot: Spot,
  mask: HorizonMask,
  options?: EvaluateDayOptions,
) => DayResult;
export type EngineSunLocator = (
  utc: string,
  lat: number,
  lon: number,
  elevM?: number,
) => { azDeg: number; elDegApparent: number };
export type EngineClearSkyLocator = (utc: string, site: ClearSkySite) => ClearSkyIrradiance;

export type EstimateTauBeamContext = {
  spot?: Spot;
  date?: string;
  mask?: HorizonMask;
  leafOffDiffuseTransmittance?: number;
  locateSun?: EngineSunLocator;
  computeClearSky?: EngineClearSkyLocator;
};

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
  const extra = {
    ...(mask.occluder ? { occluder: mask.occluder.slice() } : {}),
    ...(mask.terrainElDeg ? { terrainElDeg: mask.terrainElDeg.slice() } : {}),
  };
  return {
    midMask: { ...mask, ...extra, lo: mid, hi: mid.slice() },
    minSunMask: { ...mask, ...extra, lo: mask.hi.slice(), hi: mask.hi.slice() },
    maxSunMask: { ...mask, ...extra, lo: mask.lo.slice(), hi: mask.lo.slice() },
  };
}

function clamp01(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/**
 * Estimates leaf-off bare-branch beam transmittance `τ_beam` in `[0, 1]` from field
 * light-meter measurements (open direct sun vs under bare canopy, with optional shaded-sensor
 * diffuse subtraction or clear-sky Ineichen + effective-SVF diffuse deconvolution).
 */
export function estimateTauBeamFromLightMeter(
  reading: GroundTruthLightMeterReading,
  context: EstimateTauBeamContext = {},
): LightMeterCalibrationResult {
  const { openReading, underCanopyReading, ambientShadeReading } = reading;
  if (typeof openReading !== 'number' || !Number.isFinite(openReading) || openReading <= 0) {
    throw new Error(
      `Invalid lightMeter.openReading=${String(openReading)}; expected finite number > 0.`,
    );
  }
  if (
    typeof underCanopyReading !== 'number' ||
    !Number.isFinite(underCanopyReading) ||
    underCanopyReading < 0
  ) {
    throw new Error(
      `Invalid lightMeter.underCanopyReading=${String(underCanopyReading)}; expected finite number >= 0.`,
    );
  }
  if (ambientShadeReading !== undefined) {
    if (
      typeof ambientShadeReading !== 'number' ||
      !Number.isFinite(ambientShadeReading) ||
      ambientShadeReading < 0
    ) {
      throw new Error(
        `Invalid lightMeter.ambientShadeReading=${String(ambientShadeReading)}; expected finite number >= 0.`,
      );
    }
    if (ambientShadeReading >= openReading) {
      throw new Error(
        `Invalid lightMeter.ambientShadeReading (${ambientShadeReading}) >= openReading (${openReading}); shaded diffuse reading must be strictly less than open direct-sun reading.`,
      );
    }
  }

  const timeNorm = reading.time?.trim() || undefined;
  if (timeNorm !== undefined) {
    parseHhMmToMin(timeNorm);
  }

  const unit = reading.unit?.trim() || 'lux';
  const rawRatioVal = underCanopyReading / openReading;
  const rawRatio = Number(rawRatioVal.toFixed(4));
  const defaultTauBeam = DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE;

  // 1. Diffuse-subtracted direct method (preferred when shaded-sensor reading is available)
  if (ambientShadeReading !== undefined && ambientShadeReading >= 0 && openReading > ambientShadeReading) {
    const rawTau = (underCanopyReading - ambientShadeReading) / (openReading - ambientShadeReading);
    const tauBeamEst = Number(clamp01(rawTau).toFixed(4));
    const deltaVsDefault = Number((tauBeamEst - defaultTauBeam).toFixed(3));
    const directBeamFracEst = Number(
      ((openReading - ambientShadeReading) / openReading).toFixed(4),
    );
    const clampedMsg =
      rawTau < 0 ? ' (clamped up to 0)' : rawTau > 1 ? ' (clamped down to 1)' : '';
    const note = `Diffuse-subtracted (${underCanopyReading} - ${ambientShadeReading}) / (${openReading} - ${ambientShadeReading}) ${unit} -> tau_beam=${tauBeamEst.toFixed(3)} (${deltaVsDefault >= 0 ? '+' : ''}${deltaVsDefault.toFixed(3)} vs ${defaultTauBeam.toFixed(2)})${clampedMsg}.`;
    return {
      method: 'diffuse-subtracted',
      unit,
      time: timeNorm ?? null,
      openReading,
      underCanopyReading,
      ambientShadeReading,
      rawRatio,
      tauBeamEst,
      defaultTauBeam,
      deltaVsDefault,
      directBeamFracEst,
      note,
    };
  }

  // 2. Clear-sky Ineichen + effectiveSvf diffuse deconvolution
  const { spot, date, mask } = context;
  if (spot && date && timeNorm && mask) {
    const locateSun = context.locateSun ?? sunPosition;
    const computeClearSky = context.computeClearSky ?? clearSky;
    const utc = localDateTimeToUtcIso(date, timeNorm, spot.tz);
    const pos = locateSun(utc, spot.lat, spot.lon, spot.elevM ?? 0);
    if (pos.elDegApparent > 0) {
      const irr = computeClearSky(utc, {
        lat: spot.lat,
        lon: spot.lon,
        elevM: spot.elevM ?? 0,
      });
      const cosZ = Math.cos((90 - pos.elDegApparent) * DEG2RAD);
      const directHorizWM2 = irr.dni * cosZ;
      if (directHorizWM2 > 10) {
        const effSvf = effectiveSvf(mask, {
          leafOffDiffuseTransmittance: context.leafOffDiffuseTransmittance,
        });
        const openModelWM2 = directHorizWM2 + irr.dhi;
        const rawTau = (rawRatioVal * openModelWM2 - effSvf * irr.dhi) / directHorizWM2;
        const tauBeamEst = Number(clamp01(rawTau).toFixed(4));
        const deltaVsDefault = Number((tauBeamEst - defaultTauBeam).toFixed(3));
        const directBeamFracEst = Number((directHorizWM2 / openModelWM2).toFixed(4));
        const clampedMsg =
          rawTau < 0 ? ' (clamped up to 0)' : rawTau > 1 ? ' (clamped down to 1)' : '';
        const note = `Clear-sky deconvolved at ${timeNorm} (DNI*cosZ=${directHorizWM2.toFixed(1)} W/m^2, DHI=${irr.dhi.toFixed(1)} W/m^2, effSVF=${effSvf.toFixed(3)}) -> tau_beam=${tauBeamEst.toFixed(3)} (${deltaVsDefault >= 0 ? '+' : ''}${deltaVsDefault.toFixed(3)} vs ${defaultTauBeam.toFixed(2)})${clampedMsg}.`;
        return {
          method: 'clear-sky-deconvolved',
          unit,
          time: timeNorm,
          openReading,
          underCanopyReading,
          ambientShadeReading: null,
          rawRatio,
          tauBeamEst,
          defaultTauBeam,
          deltaVsDefault,
          directBeamFracEst,
          clearSkyDniCosZWM2: Number(directHorizWM2.toFixed(2)),
          clearSkyDhiWM2: Number(irr.dhi.toFixed(2)),
          effectiveDiffuseSvf: Number(effSvf.toFixed(4)),
          note,
        };
      }
    }
  }

  // 3. Raw ratio fallback
  const tauBeamEst = Number(clamp01(rawRatioVal).toFixed(4));
  const deltaVsDefault = Number((tauBeamEst - defaultTauBeam).toFixed(3));
  const note = `Raw ratio ${underCanopyReading}/${openReading} ${unit} -> tau_beam=${tauBeamEst.toFixed(3)} (${deltaVsDefault >= 0 ? '+' : ''}${deltaVsDefault.toFixed(3)} vs ${defaultTauBeam.toFixed(2)}); no diffuse subtraction available.`;
  return {
    method: 'raw-ratio',
    unit,
    time: timeNorm ?? null,
    openReading,
    underCanopyReading,
    ambientShadeReading: null,
    rawRatio,
    tauBeamEst,
    defaultTauBeam,
    deltaVsDefault,
    note,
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

  const lightMeterCalibration = entry.lightMeter
    ? estimateTauBeamFromLightMeter(entry.lightMeter, {
        spot,
        date: entry.date,
        mask,
        locateSun,
      })
    : undefined;

  return {
    entry,
    predictedDay,
    predictedIntervals: predictedDay.intervals,
    arrival,
    departure,
    ...(lightMeterCalibration ? { lightMeterCalibration } : {}),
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

  const calRows = comparisons.filter((c) => c.lightMeterCalibration !== undefined);
  if (calRows.length > 0) {
    lines.push(
      '',
      '## Light-Meter τ_beam Calibration',
      '',
      '| Spot | Date | Time | Method | Open | Canopy | Shade | Raw Ratio | τ_beam Est | Δ vs 0.40 | Note |',
      '|---|---|---|---|---:|---:|---:|---:|---:|---:|---|',
    );
    for (const c of calRows) {
      const m = c.lightMeterCalibration!;
      const deltaStr = `${m.deltaVsDefault >= 0 ? '+' : ''}${m.deltaVsDefault.toFixed(3)}`;
      const shadeStr =
        m.ambientShadeReading !== null ? `${m.ambientShadeReading} ${m.unit}` : '—';
      lines.push(
        `| ${c.entry.spotId} | ${c.entry.date} | ${m.time ?? '—'} | ${m.method} | ${m.openReading} ${m.unit} | ${m.underCanopyReading} ${m.unit} | ${shadeStr} | ${m.rawRatio.toFixed(3)} | ${m.tauBeamEst.toFixed(3)} | ${deltaStr} | ${m.note} |`,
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

function formatLocalStepHhMm(
  startMs: number,
  stepIndex: number,
  minuteCount: number,
  tz: string,
): string {
  if (stepIndex >= minuteCount) return '24:00';
  const parts = getLocalWallParts(startMs + stepIndex * MS_PER_MIN, tz);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

function computeFilteredDayWindow(
  date: string,
  spot: Spot,
  midMask: HorizonMask,
  locateSun: EngineSunLocator,
): {
  filteredArrive: string | null;
  filteredLeave: string | null;
  filteredHours: number;
} {
  if (!midMask.occluder || !hasTransmittingOccluder(midMask)) {
    return { filteredArrive: null, filteredLeave: null, filteredHours: 0 };
  }

  const startMs = Date.parse(localDateTimeToUtcIso(date, '00:00', spot.tz));
  const endMs = Date.parse(localDateTimeToUtcIso(addDaysYmd(date, 1), '00:00', spot.tz));
  const minuteCount = Math.round((endMs - startMs) / MS_PER_MIN);
  const elevM = spot.elevM ?? 0;
  const occluder = midMask.occluder;
  const terrainElArr = midMask.terrainElDeg;

  let filteredCount = 0;
  let firstActiveStep: number | null = null;
  let lastActiveEndStep: number | null = null;

  for (let k = 0; k < minuteCount; k++) {
    const pos = locateSun(
      new Date(startMs + k * MS_PER_MIN).toISOString(),
      spot.lat,
      spot.lon,
      elevM,
    );
    if (pos.elDegApparent <= 0) continue;

    const bin = azToBin(pos.azDeg);
    const midEl = midMask.lo[bin]!;
    const terrainEl = Math.max(0, terrainElArr?.[bin] ?? 0);
    const isClear = pos.elDegApparent > midEl;
    const isFiltered =
      isTransmittingOccluder(occluder[bin], midMask.leaf) &&
      pos.elDegApparent > terrainEl &&
      pos.elDegApparent <= midEl;

    if (isFiltered) {
      filteredCount++;
    }
    if (isFiltered || isClear) {
      if (firstActiveStep === null) firstActiveStep = k;
      lastActiveEndStep = k + 1;
    }
  }

  if (filteredCount === 0 || firstActiveStep === null || lastActiveEndStep === null) {
    return { filteredArrive: null, filteredLeave: null, filteredHours: 0 };
  }

  return {
    filteredArrive: formatLocalStepHhMm(startMs, firstActiveStep, minuteCount, spot.tz),
    filteredLeave: formatLocalStepHhMm(startMs, lastActiveEndStep, minuteCount, spot.tz),
    filteredHours: Number((filteredCount / 60).toFixed(2)),
  };
}

/**
 * Computes predicted clear-sun and leaf-off bare-branch filtered arrive/leave times across
 * `days` consecutive local dates starting on `startDateYmd` using `/src/engine` `evaluateDay`.
 */
export function computeSevenDayForecast(
  spot: Spot,
  mask: HorizonMask,
  startDateYmd: string,
  days = 7,
  runDay: EngineDayRunner = evaluateDay,
  locateSun: EngineSunLocator = sunPosition,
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
    const evergreenDay = runDay(date, spot, midMask, {
      leafOffBeamTransmittance: 0,
      leafOffDiffuseTransmittance: 0,
    });
    const deciduousDay = runDay(date, spot, midMask, {
      leafOffBeamTransmittance: DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
      leafOffDiffuseTransmittance: DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
    });
    const midDay = deciduousDay;
    const minDay = runDay(date, spot, minSunMask);
    const maxDay = runDay(date, spot, maxSunMask);

    const sr = firstStart(flatDay) ?? '—';
    const ss = lastEnd(flatDay) ?? '—';
    const minH = Number(minDay.directSunH[0].toFixed(2));
    const maxH = Number(maxDay.directSunH[1].toFixed(2));
    const hasZeroClearSun =
      (midDay.directSunH[0] === 0 && midDay.intervals.length === 0) ||
      maxH <= 0.01;

    const evgEnergy = evergreenDay.energyKWhM2.clear;
    const decEnergy = Math.max(evgEnergy, deciduousDay.energyKWhM2.clear);
    const evgDli = evergreenDay.dliMol ?? evgEnergy * DLI_MOL_PER_KWH;
    const decDli = Math.max(
      evgDli,
      deciduousDay.dliMol ?? deciduousDay.energyKWhM2.clear * DLI_MOL_PER_KWH,
    );

    const filtered = computeFilteredDayWindow(date, spot, midMask, locateSun);

    rows.push({
      date,
      sunriseToSunset: `${sr}–${ss}`,
      predictedArrive: firstStart(midDay),
      predictedLeave: lastEnd(midDay),
      earliestArrive: firstStart(maxDay),
      latestLeave: lastEnd(maxDay),
      directSunH: [minH, maxH],
      clearEnergyKWhM2: Number(midDay.energyKWhM2.clear.toFixed(2)),
      filteredArrive: filtered.filteredArrive,
      filteredLeave: filtered.filteredLeave,
      filteredHours: filtered.filteredHours,
      clearEnergyRangeKWhM2: [
        Number(evgEnergy.toFixed(2)),
        Number(decEnergy.toFixed(2)),
      ],
      clearDliRangeMol: [
        Number(evgDli.toFixed(2)),
        Number(decDli.toFixed(2)),
      ],
      ...(hasZeroClearSun ? { statusLabel: ZERO_CLEAR_SUN_LABEL } : {}),
    });
  }
  return rows;
}
