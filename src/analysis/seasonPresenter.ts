import type {
  DayResult,
  HorizonMask,
  Spot,
  SunCategory,
} from '@contracts/types';
import { evaluateDay, seasonSummary, svf } from '@src/engine';
import { evaluateSeasonMaskCoverage } from './maskUpdater';
import type { HorizonCoverageReport, SeasonViewModel } from './types';

export const DEFAULT_GROWING_SEASON_START_MMDD = '05-01';
export const DEFAULT_GROWING_SEASON_END_MMDD = '09-30';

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
  if (!forceRange && hi - lo < 0.15) {
    return `${((lo + hi) * 0.5).toFixed(1)} h`;
  }
  return `${lo.toFixed(1)} – ${hi.toFixed(1)} h`;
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

function classifyHours(hours: number): Exclude<SunCategory, 'uncertain'> {
  if (hours >= 6) return 'full sun';
  if (hours >= 3) return 'part sun';
  return 'shade';
}

function deriveSeasonPlantVerdict(
  directSunH: [number, number],
  coverage: HorizonCoverageReport,
): {
  category: SunCategory;
  title: string;
  detail: string;
} {
  const [minH, maxH] = directSunH;
  const cMin = classifyHours(minH);
  const cMax = classifyHours(maxH);

  if (!coverage.hasEnoughPhotos && cMin !== cMax) {
    return {
      category: 'uncertain',
      title: 'Maybe — Need a few more photos to be sure',
      detail: `Right now this spot could get anywhere from ${minH.toFixed(1)} to ${maxH.toFixed(1)} hours of direct sun per day across May–Sep. Full-sun plants need at least 6 hours most days.`,
    };
  }

  if (cMin === 'full sun' && cMax === 'full sun') {
    return {
      category: 'full sun',
      title: 'Yes — Full sun (6+ hours)',
      detail: `Gets ${formatHoursRange(directSunH, !coverage.hasEnoughPhotos)} of direct sun across the May–Sep growing season — plenty for tomatoes, peppers, and sun-loving flowers.`,
    };
  }

  if (cMin === 'shade' && cMax === 'shade') {
    return {
      category: 'shade',
      title: 'No — Shade (under 3 hours)',
      detail: `Gets ${formatHoursRange(directSunH, !coverage.hasEnoughPhotos)} of direct sun across May–Sep. Best for shade plants like hostas, ferns, or leafy greens.`,
    };
  }

  if (cMin === 'part sun' && cMax === 'part sun') {
    return {
      category: 'part sun',
      title: 'Part sun (3–6 hours)',
      detail: `Gets ${formatHoursRange(directSunH, !coverage.hasEnoughPhotos)} of direct sun across May–Sep — a bit light for fruiting full-sun crops, great for herbs, lettuce, and part-sun perennials.`,
    };
  }

  // Known mask (enough photos) with a genuine seasonal swing between spring/summer/fall
  return {
    category: 'uncertain',
    title: maxH >= 6 ? 'Part-season sun (varies by month)' : 'Borderline part sun / shade',
    detail: `Sun changes across the growing season from ${minH.toFixed(1)} h to ${maxH.toFixed(1)} h per day. Check the monthly dates below before planting heat-loving crops.`,
  };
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
 * outputs (`seasonSummary`, `evaluateDay`, `svf`) and `evaluateSeasonMaskCoverage`.
 */
export function buildSeasonViewModel(
  spot: Spot,
  leafOnMask: HorizonMask,
  leafOffMask: HorizonMask,
  options: {
    year?: number;
    seasonFromDate?: string;
    seasonToDate?: string;
    representativeDate?: string;
    forceLeaf?: 'on' | 'off';
    clearnessRatioOverride?: number;
  } = {},
): SeasonViewModel {
  const year = options.year ?? new Date().getUTCFullYear();
  const seasonFromDate = options.seasonFromDate ?? `${year}-${DEFAULT_GROWING_SEASON_START_MMDD}`;
  const seasonToDate = options.seasonToDate ?? `${year}-${DEFAULT_GROWING_SEASON_END_MMDD}`;
  const representativeDate = options.representativeDate ?? `${year}-06-21`;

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
  const rawDay: DayResult = evaluateDay(representativeDate, spot, dayMask);
  const coverage = evaluateSeasonMaskCoverage(spot, seasonMask, {
    fromDate: seasonFromDate,
    toDate: seasonToDate,
  });

  const dayClearnessKt =
    options.clearnessRatioOverride ?? getMonthlyClearnessRatio(representativeDate);
  const dayTypicalEnergyKWhM2 = Number(
    (rawDay.energyKWhM2.clear * dayClearnessKt).toFixed(2),
  );
  const dayTypicalDliMol = Number(
    ((rawDay.dliMol ?? 0) * dayClearnessKt).toFixed(1),
  );

  const day: DayResult = {
    ...rawDay,
    energyKWhM2: {
      clear: rawDay.energyKWhM2.clear,
      typical: dayTypicalEnergyKWhM2,
    },
  };

  const svfValue = svf(dayMask);
  const skyVisiblePct = Math.round(svfValue * 100);
  const seasonHasUncertainty =
    !coverage.hasEnoughPhotos || season.directSunH[1] - season.directSunH[0] >= 0.15;
  const dayHasUncertainty =
    day.directSunH[1] - day.directSunH[0] >= 0.15 ||
    day.series.some((s) => s.lit === null);

  const verdict = deriveSeasonPlantVerdict(season.directSunH, coverage);

  return {
    spot,
    season,
    representativeDate,
    day,
    dayTypicalEnergyKWhM2,
    dayClearnessKt,
    dayTypicalDliMol,
    skyVisiblePct,
    svfValue,
    seasonHasUncertainty,
    dayHasUncertainty,
    coverage,
    plantAnswerTitle: verdict.title,
    plantAnswerDetail: verdict.detail,
    overallCategory: verdict.category,
  };
}
