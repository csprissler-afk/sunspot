import type {
  DayResult,
  HorizonMask,
  Spot,
  SunCategory,
} from '@contracts/types';
import {
  azToBin,
  DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
  DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  effectiveSvf,
  evaluateDay,
  hasTransmittingOccluder,
  isTransmittingOccluder,
  seasonSummary,
  sunPosition,
  svf,
} from '@src/engine';
import {
  collectUncertainBinsForDate,
  computeSeasonalPhotoAdvice,
  evaluateSeasonMaskCoverage,
  findLocalDayStartMs,
  getTodayCalendarDateInTz,
} from './maskUpdater';
import type {
  BuildSeasonViewModelOptions,
  HorizonCoverageReport,
  MaskProvenance,
  SeasonViewModel,
} from './types';

export const DEFAULT_GROWING_SEASON_START_MMDD = '05-01';
export const DEFAULT_GROWING_SEASON_END_MMDD = '09-30';
export const MAX_FACTUAL_UNCERTAINTY_H = 2.0;

/**
 * Documented mid-latitude / Great Lakes (PEC, ~44°N) monthly typical-to-clear-sky
 * irradiance ratio (`Kt_typical / Kt_clear`, derived from NASA POWER 20-year climatology).
 * Allows offline Result Card labeling of both clear-sky upper bound and typical average day.
 */
export const MONTHLY_TYPICAL_CLEAR_RATIO: readonly number[] = [
  0.48, // Jan
  0.55, // Feb
  0.59, // Mar
  0.61, // Apr
  0.65, // May
  0.69, // Jun
  0.72, // Jul
  0.71, // Aug
  0.66, // Sep
  0.56, // Oct
  0.44, // Nov
  0.42, // Dec
];

export function getMonthlyClearnessRatio(dateStr: string): number {
  const month = Number(dateStr.slice(5, 7));
  if (!Number.isFinite(month) || month < 1 || month > 12) return 0.65;
  return MONTHLY_TYPICAL_CLEAR_RATIO[month - 1]!;
}

export function formatHoursRange(
  range: readonly [number, number],
  forceRange = false,
): string {
  const lo = Math.max(0, range[0]);
  const hi = Math.max(lo, range[1]);
  if (!forceRange && hi - lo <= 0.01) {
    return `${((lo + hi) * 0.5).toFixed(1)} h`;
  }
  return `${lo.toFixed(1)}–${hi.toFixed(1)} h`;
}

export function getTimezoneShortLabel(dateStr: string, tz: string): string {
  try {
    const dt = new Date(`${dateStr}T17:00:00Z`);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      timeZoneName: 'short',
    }).formatToParts(dt);
    return parts.find((p) => p.type === 'timeZoneName')?.value ?? tz;
  } catch {
    return tz;
  }
}

/** Formats `"HH:MM"` local 24h clock into plain 12-hour rounded hour, e.g. `"10 am"`, `"4 pm"`. */
export function formatHour12Plain(hhmm: string): string {
  const [hhRaw, mmRaw] = hhmm.split(':').map(Number);
  const hh = Number.isFinite(hhRaw) ? hhRaw! : 12;
  const mm = Number.isFinite(mmRaw) ? mmRaw! : 0;
  const roundedHour = ((mm >= 30 ? hh + 1 : hh) % 24 + 24) % 24;
  if (roundedHour === 0) return '12 am';
  if (roundedHour < 12) return `${roundedHour} am`;
  if (roundedHour === 12) return '12 pm';
  return `${roundedHour - 12} pm`;
}

/**
 * Extracts up to `maxCount` representative plain clock times (e.g. `["10 am", "4 pm"]`)
 * directly from contiguous `lit === null` spans in `day.series`.
 */
export function extractMissingPhotoClockTimes(
  series: ReadonlyArray<{ t: string; wM2: number; lit: boolean | null }>,
  maxCount = 2,
): string[] {
  const runs: Array<Array<{ t: string }>> = [];
  let current: Array<{ t: string }> = [];

  for (const pt of series) {
    if (pt.lit === null) {
      current.push({ t: pt.t });
    } else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);
  if (runs.length === 0) return [];

  const picked: string[] = [];
  const pushUnique = (hhmm: string) => {
    const label = formatHour12Plain(hhmm);
    if (!picked.includes(label)) picked.push(label);
  };

  if (runs.length === 1) {
    const run = runs[0]!;
    if (run.length >= 48 && maxCount >= 2) {
      // Wide single uncertain span (e.g. sunrise to sunset): pick ~30% and ~70% (~10 am, ~4 pm)
      pushUnique(run[Math.floor(run.length * 0.3)]!.t);
      pushUnique(run[Math.floor(run.length * 0.7)]!.t);
    } else {
      pushUnique(run[Math.floor(run.length * 0.5)]!.t);
    }
    return picked.slice(0, maxCount);
  }

  // Multiple uncertain spans: pick midpoint of up to `maxCount` longest runs, ordered chronologically
  const ranked = runs
    .map((r, idx) => ({ idx, len: r.length, midT: r[Math.floor(r.length / 2)]!.t }))
    .sort((a, b) => b.len - a.len)
    .slice(0, maxCount)
    .sort((a, b) => a.idx - b.idx);

  for (const r of ranked) {
    pushUnique(r.midT);
  }
  return picked.slice(0, maxCount);
}

export function formatMissingTimesPlain(times: readonly string[]): string {
  if (times.length === 0) return 'different times of day';
  if (times.length === 1) return `around ${times[0]!}`;
  if (times.length === 2) return `around ${times[0]!} or ${times[1]!}`;
  return `around ${times.slice(0, -1).join(', ')}, or ${times[times.length - 1]!}`;
}

/**
 * Derives the two extreme deterministic masks directly from `mask { lo, hi }`:
 * - `minMask`: every uncertain bin treated as shaded (`lo = hi = mask.hi`)
 * - `maxMask`: every uncertain bin treated as lit (`lo = hi = mask.lo`)
 */
export function deriveExtremeMasks(mask: HorizonMask): {
  minMask: HorizonMask;
  maxMask: HorizonMask;
} {
  return {
    minMask: {
      ...mask,
      lo: mask.hi.slice(),
      hi: mask.hi.slice(),
      ...(mask.occluder ? { occluder: mask.occluder.slice() } : {}),
      ...(mask.terrainElDeg ? { terrainElDeg: mask.terrainElDeg.slice() } : {}),
    },
    maxMask: {
      ...mask,
      lo: mask.lo.slice(),
      hi: mask.lo.slice(),
      ...(mask.occluder ? { occluder: mask.occluder.slice() } : {}),
      ...(mask.terrainElDeg ? { terrainElDeg: mask.terrainElDeg.slice() } : {}),
    },
  };
}

function classifyHours(hours: number): Exclude<SunCategory, 'uncertain'> {
  if (hours >= 6) return 'full sun';
  if (hours >= 3) return 'part sun';
  return 'shade';
}

function deriveSeasonPlantVerdict(
  directSunH: [number, number],
  isSeasonTooUncertain: boolean,
  coverage: HorizonCoverageReport,
  seasonMissingPhotoTimes: readonly string[],
): {
  category: SunCategory;
  title: string;
  detail: string;
} {
  const [minH, maxH] = directSunH;
  const cMin = classifyHours(minH);
  const cMax = classifyHours(maxH);
  const adviceText =
    coverage.seasonalAdvice.adviceText ||
    `Add a photo taken ${formatMissingTimesPlain(seasonMissingPhotoTimes)}.`;

  if (isSeasonTooUncertain) {
    return {
      category: 'uncertain',
      title: `Not enough photos yet: between ${minH.toFixed(1)} and ${maxH.toFixed(1)} h`,
      detail: `${adviceText} That will narrow the sun path within 2 hours so we can give you a reliable plant answer.`,
    };
  }

  if (cMin !== cMax) {
    const title =
      minH >= 3 && minH < 6 && maxH >= 6
        ? 'Borderline: full sun / part sun'
        : minH < 3 && maxH >= 3 && maxH < 6
          ? 'Borderline: part sun / shade'
          : 'Borderline: full sun / part sun / shade';
    const extra = !coverage.hasEnoughPhotos
      ? adviceText
      : 'Check the monthly dates below before planting heat-loving crops.';
    return {
      category: 'uncertain',
      title,
      detail: `Gets ${minH.toFixed(1)}–${maxH.toFixed(1)} h of direct sun per day across the May–Sep growing season, straddling a category line. ${extra}`,
    };
  }

  if (cMin === 'full sun' && cMax === 'full sun') {
    return {
      category: 'full sun',
      title: 'Yes — Full sun (6+ hours)',
      detail: `Gets ${formatHoursRange(directSunH, false)} of direct sun across the May–Sep growing season — plenty for tomatoes, peppers, and sun-loving flowers.`,
    };
  }

  if (cMin === 'shade' && cMax === 'shade') {
    return {
      category: 'shade',
      title: 'No — Shade (under 3 hours)',
      detail: `Gets ${formatHoursRange(directSunH, false)} of direct sun across May–Sep. Best for shade plants like hostas, ferns, or leafy greens.`,
    };
  }

  return {
    category: 'part sun',
    title: 'Part sun (3–6 hours)',
    detail: `Gets ${formatHoursRange(directSunH, false)} of direct sun across May–Sep — a bit light for fruiting full-sun crops, great for herbs, lettuce, and part-sun perennials.`,
  };
}

function evaluateSurveyRelianceOnSunPath(
  provenance: MaskProvenance | undefined,
  crossedBins: readonly number[] | undefined,
  dayMask: HorizonMask,
): {
  uses2022SurveyOnSunPath: boolean;
  surveySunPathBinsCount: number;
  surveyNoticeText?: string;
} {
  if (!provenance) {
    return { uses2022SurveyOnSunPath: false, surveySunPathBinsCount: 0 };
  }
  const bins = crossedBins ?? Array.from({ length: 360 }, (_, i) => i);
  const leafSrc = dayMask.leaf === 'off' ? provenance.off : provenance.on;
  let surveySunPathBinsCount = 0;
  let userMeasuredCount = 0;
  for (const b of bins) {
    const src = leafSrc[b];
    if (src === 'lidar') {
      surveySunPathBinsCount++;
    } else if (
      src === 'skyscan' ||
      src === 'photo' ||
      src === 'photo+lidar' ||
      src === 'photo-override'
    ) {
      userMeasuredCount++;
    }
  }
  if (surveySunPathBinsCount === 0) {
    return { uses2022SurveyOnSunPath: false, surveySunPathBinsCount: 0 };
  }
  const surveyNoticeText =
    userMeasuredCount === 0
      ? "Estimate from the 2022 aerial survey — trees may have changed. Scan the skyline here to measure today's canopy."
      : "Partly based on the 2022 aerial survey — trees may have changed in unmeasured directions. Scan the skyline here to measure today's canopy.";
  return {
    uses2022SurveyOnSunPath: true,
    surveySunPathBinsCount,
    surveyNoticeText,
  };
}

/**
 * Identifies 5-minute `day.series` points receiving bare-branch beam transmission
 * (`'vegetation'` in `leaf === 'off'` or `'bare_all_year'` year-round) above `terrainElDeg`,
 * matching `src/engine/day.ts`.
 */
export function computeDaySeriesFiltered(
  spot: Spot,
  dateStr: string,
  dayMask: HorizonMask,
  series: ReadonlyArray<{ t: string; wM2: number; lit: boolean | null }>,
): boolean[] {
  if (!dayMask.occluder || !hasTransmittingOccluder(dayMask)) {
    return series.map(() => false);
  }
  const dayStartMs = findLocalDayStartMs(dateStr, spot.tz);
  const elevM = spot.elevM ?? 0;
  const occluder = dayMask.occluder;
  const terrainElArr = dayMask.terrainElDeg;

  return series.map((s, i) => {
    if (s.lit !== false) return false;
    const tMs = dayStartMs + i * 5 * 60_000;
    const pos = sunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, elevM);
    const bin = azToBin(pos.azDeg);
    return (
      isTransmittingOccluder(occluder[bin], dayMask.leaf) &&
      pos.elDegApparent > Math.max(0, terrainElArr?.[bin] ?? 0)
    );
  });
}

/**
 * Selects the appropriate active `HorizonMask` (`'on'` vs `'off'`) for a calendar date
 * in `spot.tz` using PEC default (May 20–Oct 20) or user leaf schedule override.
 */
export function selectMaskForDate(
  dateStr: string,
  leafOnMask: HorizonMask,
  leafOffMask: HorizonMask,
  leafOnStartMmDd = '05-20',
  leafOnEndMmDd = '10-20',
  forceLeaf?: 'on' | 'off',
): HorizonMask {
  if (forceLeaf === 'on') return leafOnMask;
  if (forceLeaf === 'off') return leafOffMask;
  const mmdd = dateStr.slice(5, 10);
  const isOn =
    leafOnStartMmDd <= leafOnEndMmDd
      ? mmdd >= leafOnStartMmDd && mmdd <= leafOnEndMmDd
      : mmdd >= leafOnStartMmDd || mmdd <= leafOnEndMmDd;
  return isOn ? leafOnMask : leafOffMask;
}

/**
 * Builds the complete Season-first Result Card view model strictly from `/src/engine`
 * outputs (`seasonSummary`, `evaluateDay`, `svf`, `effectiveSvf`, `hasVegetationOccluder`),
 * deriving exact min/max bounds from `minMask` (uncertain shaded & evergreen opaque τ=0)
 * and `maxMask` (uncertain lit & bare-branch deciduous τ=0.40/0.50).
 */
export function buildSeasonViewModel(
  spot: Spot,
  leafOnMask: HorizonMask,
  leafOffMask: HorizonMask,
  options: BuildSeasonViewModelOptions = {},
): SeasonViewModel {
  const year = options.year ?? new Date().getUTCFullYear();
  const seasonFromDate = options.seasonFromDate ?? `${year}-${DEFAULT_GROWING_SEASON_START_MMDD}`;
  const seasonToDate = options.seasonToDate ?? `${year}-${DEFAULT_GROWING_SEASON_END_MMDD}`;
  const representativeDate = options.representativeDate ?? `${year}-06-21`;
  const currentDate = options.currentDate ?? getTodayCalendarDateInTz(spot.tz);

  const seasonMask = options.forceLeaf === 'off' ? leafOffMask : leafOnMask;
  const dayMask = selectMaskForDate(
    representativeDate,
    leafOnMask,
    leafOffMask,
    '05-20',
    '10-20',
    options.forceLeaf,
  );

  const season = seasonSummary(spot, seasonMask, seasonFromDate, seasonToDate);
  const { minMask, maxMask } = deriveExtremeMasks(dayMask);

  const rawDay = evaluateDay(representativeDate, spot, dayMask);
  // Condition (3): minMask evaluates all vegetation as evergreen/opaque (τ = 0);
  // maxMask evaluates deciduous bare-branch transmission at engine defaults (0.40 / 0.50).
  const rawDayMin = evaluateDay(representativeDate, spot, minMask, {
    leafOffBeamTransmittance: 0,
    leafOffDiffuseTransmittance: 0,
  });
  const rawDayMax = evaluateDay(representativeDate, spot, maxMask, {
    leafOffBeamTransmittance: DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
    leafOffDiffuseTransmittance: DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  });

  const coverage = evaluateSeasonMaskCoverage(spot, seasonMask, {
    fromDate: seasonFromDate,
    toDate: seasonToDate,
    currentDate,
  });

  const dayClearnessKt =
    options.clearnessRatioOverride ?? getMonthlyClearnessRatio(representativeDate);

  const scaleDay = (d: DayResult): DayResult => ({
    ...d,
    energyKWhM2: {
      clear: d.energyKWhM2.clear,
      typical: Number((d.energyKWhM2.clear * dayClearnessKt).toFixed(2)),
    },
  });

  const day = scaleDay(rawDay);
  const dayMin = scaleDay(rawDayMin);
  const dayMax = scaleDay(rawDayMax);

  const dayRangeWidthH = Math.max(0, day.directSunH[1] - day.directSunH[0]);
  const isDayTooUncertain = dayRangeWidthH > MAX_FACTUAL_UNCERTAINTY_H;

  // Measure mask-driven uncertainty across the season (separate from natural Jun-vs-Sep day length).
  const seasonRangeWidthH = Math.max(0, season.directSunH[1] - season.directSunH[0]);
  const seasonCheckDates = [
    seasonFromDate,
    `${year}-06-21`,
    `${year}-08-01`,
    seasonToDate,
  ];
  let seasonMaskUncertaintyH = dayRangeWidthH;
  let seasonMissingPhotoTimes = extractMissingPhotoClockTimes(day.series);
  for (const checkDate of seasonCheckDates) {
    const checkMask = selectMaskForDate(
      checkDate,
      leafOnMask,
      leafOffMask,
      '05-20',
      '10-20',
      options.forceLeaf,
    );
    const checkRes = evaluateDay(checkDate, spot, checkMask);
    const span = Math.max(0, checkRes.directSunH[1] - checkRes.directSunH[0]);
    if (span > seasonMaskUncertaintyH) {
      seasonMaskUncertaintyH = span;
      if (seasonMissingPhotoTimes.length === 0) {
        seasonMissingPhotoTimes = extractMissingPhotoClockTimes(checkRes.series);
      }
    }
  }
  const isSeasonTooUncertain = seasonMaskUncertaintyH > MAX_FACTUAL_UNCERTAINTY_H;

  const missingPhotoTimes = extractMissingPhotoClockTimes(day.series);
  if (coverage.seasonalAdvice.canMeasureToday && coverage.seasonalAdvice.todayTimes.length > 0) {
    seasonMissingPhotoTimes = coverage.seasonalAdvice.todayTimes;
  } else if (coverage.seasonalAdvice.unreachableTimes.length > 0) {
    seasonMissingPhotoTimes = coverage.seasonalAdvice.unreachableTimes;
  } else if (seasonMissingPhotoTimes.length === 0) {
    seasonMissingPhotoTimes = missingPhotoTimes;
  }

  const dayUncertainBins = collectUncertainBinsForDate(
    spot,
    dayMask,
    representativeDate,
  );
  const daySeasonalAdvice = computeSeasonalPhotoAdvice(
    spot,
    dayUncertainBins,
    currentDate,
  );

  const dayMinTypicalEnergyKWhM2 = Number(
    (dayMin.energyKWhM2.clear * dayClearnessKt).toFixed(2),
  );
  const dayMaxTypicalEnergyKWhM2 = Number(
    (dayMax.energyKWhM2.clear * dayClearnessKt).toFixed(2),
  );
  const dayMinTypicalDliMol = Number(((dayMin.dliMol ?? 0) * dayClearnessKt).toFixed(1));
  const dayMaxTypicalDliMol = Number(((dayMax.dliMol ?? 0) * dayClearnessKt).toFixed(1));

  const svfValue = svf(dayMask);
  const effectiveSvfValue = effectiveSvf(dayMask);
  const skyVisiblePct = Math.round(svfValue * 100);
  const effectiveSkyVisiblePct = Math.round(effectiveSvfValue * 100);

  const hasLeafOffVegetationRange =
    hasTransmittingOccluder(dayMask) &&
    (dayMax.energyKWhM2.clear - dayMin.energyKWhM2.clear > 0.005 ||
      (dayMax.dliMol ?? 0) - (dayMin.dliMol ?? 0) > 0.05);

  const daySeriesFiltered = computeDaySeriesFiltered(
    spot,
    representativeDate,
    dayMask,
    day.series,
  );

  const surveyReliance = evaluateSurveyRelianceOnSunPath(
    options.provenance,
    coverage.crossedBins,
    dayMask,
  );

  const seasonHasUncertainty = !coverage.hasEnoughPhotos || seasonRangeWidthH > 0.01;
  const dayHasUncertainty = dayRangeWidthH > 0.01 || day.series.some((s) => s.lit === null);

  const verdict = deriveSeasonPlantVerdict(
    season.directSunH,
    isSeasonTooUncertain,
    coverage,
    seasonMissingPhotoTimes,
  );

  return {
    spot,
    season,
    representativeDate,
    day,
    dayMin,
    dayMax,
    dayRangeWidthH,
    isDayTooUncertain,
    seasonRangeWidthH,
    seasonMaskUncertaintyH,
    isSeasonTooUncertain,
    missingPhotoTimes,
    seasonMissingPhotoTimes,
    dayTypicalEnergyKWhM2: dayMaxTypicalEnergyKWhM2,
    dayMinTypicalEnergyKWhM2,
    dayMaxTypicalEnergyKWhM2,
    dayClearnessKt,
    dayTypicalDliMol: dayMaxTypicalDliMol,
    dayMinTypicalDliMol,
    dayMaxTypicalDliMol,
    skyVisiblePct,
    svfValue,
    effectiveSvfValue,
    effectiveSkyVisiblePct,
    hasLeafOffVegetationRange,
    dayLeaf: dayMask.leaf,
    daySeriesFiltered,
    daySeasonalAdvice,
    ...(options.provenance ? { provenance: options.provenance } : {}),
    uses2022SurveyOnSunPath: surveyReliance.uses2022SurveyOnSunPath,
    surveySunPathBinsCount: surveyReliance.surveySunPathBinsCount,
    ...(surveyReliance.surveyNoticeText
      ? { surveyNoticeText: surveyReliance.surveyNoticeText }
      : {}),
    ...(options.structureAlignmentCheck
      ? { structureAlignmentCheck: options.structureAlignmentCheck }
      : {}),
    seasonHasUncertainty,
    dayHasUncertainty,
    coverage,
    plantAnswerTitle: verdict.title,
    plantAnswerDetail: verdict.detail,
    overallCategory: verdict.category,
  };
}
