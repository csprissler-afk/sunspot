import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Observation,
  type Spot,
} from '@contracts/types';
import { azToBin, sunPosition } from '@src/engine';
import type {
  AppliedMasksResult,
  ApplyObservationsOptions,
  HorizonCoverageReport,
  MaskConflict,
  UnnarrowedBinInfo,
} from './types';

export const DEFAULT_MIN_OBSERVATION_CONFIDENCE = 0.5;
export const DEFAULT_MAX_BIN_WIDTH_DEG = 5;

/** Creates an uninitialized `[0, 90]` 360-bin `HorizonMask` for `leaf`. */
export function createEmptyHorizonMask(
  spotId: string,
  leaf: 'on' | 'off',
): HorizonMask {
  return {
    spotId,
    leaf,
    binDeg: 1,
    lo: new Array<number>(HORIZON_MASK_BINS).fill(0),
    hi: new Array<number>(HORIZON_MASK_BINS).fill(90),
  };
}

type BinTracker = {
  bestLitConf: number[];
  bestShadedConf: number[];
  lastLitEl: number[];
  lastShadedEl: number[];
};

function createBinTracker(): BinTracker {
  return {
    bestLitConf: new Array<number>(HORIZON_MASK_BINS).fill(-1),
    bestShadedConf: new Array<number>(HORIZON_MASK_BINS).fill(-1),
    lastLitEl: new Array<number>(HORIZON_MASK_BINS).fill(90),
    lastShadedEl: new Array<number>(HORIZON_MASK_BINS).fill(0),
  };
}

function clampEl(elDeg: number): number {
  return Math.max(0, Math.min(90, elDeg));
}

function applySinglePointToBin(
  mask: HorizonMask,
  tracker: BinTracker,
  bin: number,
  kind: 'lit' | 'shaded',
  elDeg: number,
  confidence: number,
  conflicts: MaskConflict[],
): void {
  const el = clampEl(elDeg);
  if (kind === 'lit') {
    const nextHi = Math.min(mask.hi[bin]!, el);
    if (nextHi < mask.lo[bin]!) {
      const prevConf = tracker.bestShadedConf[bin]!;
      if (confidence > prevConf + 0.05) {
        conflicts.push({
          binDeg: bin,
          existingKind: 'shaded',
          incomingKind: 'lit',
          sunElDeg: el,
          resolution: 'kept-higher-confidence',
        });
        mask.hi[bin] = el;
        mask.lo[bin] = Math.min(mask.lo[bin]!, el);
        tracker.bestLitConf[bin] = confidence;
        tracker.lastLitEl[bin] = el;
      } else {
        conflicts.push({
          binDeg: bin,
          existingKind: 'shaded',
          incomingKind: 'lit',
          sunElDeg: el,
          resolution: 'widened',
        });
        const loBound = Math.min(mask.lo[bin]!, el);
        const hiBound = Math.max(mask.hi[bin]!, tracker.lastShadedEl[bin]!);
        mask.lo[bin] = loBound;
        mask.hi[bin] = Math.max(loBound, hiBound);
      }
      return;
    }
    mask.hi[bin] = nextHi;
    if (confidence >= tracker.bestLitConf[bin]!) {
      tracker.bestLitConf[bin] = confidence;
      tracker.lastLitEl[bin] = el;
    }
    return;
  }

  // kind === 'shaded'
  const nextLo = Math.max(mask.lo[bin]!, el);
  if (nextLo > mask.hi[bin]!) {
    const prevConf = tracker.bestLitConf[bin]!;
    if (confidence > prevConf + 0.05) {
      conflicts.push({
        binDeg: bin,
        existingKind: 'lit',
        incomingKind: 'shaded',
        sunElDeg: el,
        resolution: 'kept-higher-confidence',
      });
      mask.lo[bin] = el;
      mask.hi[bin] = Math.max(mask.hi[bin]!, el);
      tracker.bestShadedConf[bin] = confidence;
      tracker.lastShadedEl[bin] = el;
    } else {
      conflicts.push({
        binDeg: bin,
        existingKind: 'lit',
        incomingKind: 'shaded',
        sunElDeg: el,
        resolution: 'widened',
      });
      const loBound = Math.min(mask.lo[bin]!, tracker.lastLitEl[bin]!);
      const hiBound = Math.max(mask.hi[bin]!, el);
      mask.lo[bin] = Math.min(loBound, hiBound);
      mask.hi[bin] = hiBound;
    }
    return;
  }
  mask.lo[bin] = nextLo;
  if (confidence >= tracker.bestShadedConf[bin]!) {
    tracker.bestShadedConf[bin] = confidence;
    tracker.lastShadedEl[bin] = el;
  }
}

function expandAzBins(centerAzDeg: number, azRangeDeg?: [number, number], spreadDeg = 0): number[] {
  if (azRangeDeg) {
    const start = Math.round(azRangeDeg[0]);
    const end = Math.round(azRangeDeg[1]);
    const span = ((end - start) % 360 + 360) % 360;
    const bins: number[] = [];
    for (let d = 0; d <= Math.min(359, span); d++) {
      bins.push(azToBin(start + d));
    }
    return bins;
  }
  const centerBin = azToBin(centerAzDeg);
  const spread = Math.max(0, Math.round(spreadDeg));
  if (spread === 0) return [centerBin];
  const bins: number[] = [];
  for (let d = -spread; d <= spread; d++) {
    bins.push(azToBin(centerBin + d));
  }
  return bins;
}

/**
 * Merges `Observation[]` into separate `leaf: 'on'` and `leaf: 'off'` horizon masks.
 * Ignores low-confidence (`< 0.5`, e.g., dappled light) and nighttime (`sunElDeg <= 0`) observations,
 * and safely prevents `lo > hi` invariants on conflicting bins.
 */
export function applyObservationsToMask(
  spotId: string,
  observations: readonly Observation[],
  options: ApplyObservationsOptions = {},
): AppliedMasksResult {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_OBSERVATION_CONFIDENCE;
  const azSpreadDeg = options.azSpreadDeg ?? 0;
  const unknownPolicy = options.unknownLeafPolicy ?? 'ignore';

  const leafOnMask = createEmptyHorizonMask(spotId, 'on');
  const leafOffMask = createEmptyHorizonMask(spotId, 'off');
  const trackerOn = createBinTracker();
  const trackerOff = createBinTracker();
  const conflicts: MaskConflict[] = [];

  let appliedCount = 0;
  let ignoredLowConfidenceCount = 0;
  let ignoredNightCount = 0;
  let ignoredUnknownLeafCount = 0;

  for (const obs of observations) {
    if (!Number.isFinite(obs.confidence) || obs.confidence < minConfidence) {
      ignoredLowConfidenceCount++;
      continue;
    }

    if (
      (obs.kind === 'lit' || obs.kind === 'shaded') &&
      (!Number.isFinite(obs.sunElDeg) || obs.sunElDeg <= 0)
    ) {
      ignoredNightCount++;
      continue;
    }

    const targets: Array<{ mask: HorizonMask; tracker: BinTracker }> = [];
    if (obs.leaf === 'on') {
      targets.push({ mask: leafOnMask, tracker: trackerOn });
    } else if (obs.leaf === 'off') {
      targets.push({ mask: leafOffMask, tracker: trackerOff });
    } else if (unknownPolicy === 'on') {
      targets.push({ mask: leafOnMask, tracker: trackerOn });
    } else if (unknownPolicy === 'both') {
      targets.push({ mask: leafOnMask, tracker: trackerOn });
      targets.push({ mask: leafOffMask, tracker: trackerOff });
    } else {
      ignoredUnknownLeafCount++;
      continue;
    }

    const bins = expandAzBins(obs.sunAzDeg, obs.azRangeDeg, azSpreadDeg);

    if (obs.kind === 'lit' || obs.kind === 'shaded') {
      for (const target of targets) {
        for (const bin of bins) {
          applySinglePointToBin(
            target.mask,
            target.tracker,
            bin,
            obs.kind,
            obs.sunElDeg,
            obs.confidence,
            conflicts,
          );
        }
      }
      appliedCount++;
    } else if (obs.maskElDeg !== undefined && Number.isFinite(obs.maskElDeg)) {
      // Forward compatibility for Tier B edgeSample / Tier C skyScan / Phase 3 geodata
      const margin = Math.max(0.5, (1 - Math.min(1, obs.confidence)) * 10);
      const loCand = clampEl(obs.maskElDeg - margin);
      const hiCand = clampEl(obs.maskElDeg + margin);
      for (const target of targets) {
        for (const bin of bins) {
          const nextLo = Math.max(target.mask.lo[bin]!, loCand);
          const nextHi = Math.min(target.mask.hi[bin]!, hiCand);
          if (nextLo <= nextHi) {
            target.mask.lo[bin] = nextLo;
            target.mask.hi[bin] = nextHi;
          }
        }
      }
      appliedCount++;
    }
  }

  return {
    leafOnMask,
    leafOffMask,
    appliedCount,
    ignoredLowConfidenceCount,
    ignoredNightCount,
    ignoredUnknownLeafCount,
    conflicts,
  };
}

function getLocalHourInTz(epochMs: number, tz: string): number {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    hour: '2-digit',
    hourCycle: 'h23',
  });
  const val = Number(fmt.format(epochMs)) % 24;
  return Number.isFinite(val) ? val : 12;
}

function formatHourBucketPlain(hour: number): string {
  if (hour < 9) return 'Early morning (before 9 AM)';
  if (hour < 11) return 'Mid-morning (9–11 AM)';
  if (hour < 14) return 'Midday (11 AM–2 PM)';
  if (hour < 17) return 'Afternoon (2–5 PM)';
  return 'Late afternoon (after 5 PM)';
}

/**
 * Checks SPEC §2 "Enough photos" rule: every horizon mask bin crossed by the sun
 * during the growing season (`fromDate`..`toDate`, default May 1–Sep 30) must be narrowed to `<= 5°`.
 * Uses `/src/engine` `sunPosition` strictly (never re-implementing solar math).
 */
export function evaluateSeasonMaskCoverage(
  spot: Spot,
  mask: HorizonMask,
  options: {
    fromDate?: string;
    toDate?: string;
    maxBinWidthDeg?: number;
    stepMin?: number;
  } = {},
): HorizonCoverageReport {
  const year = new Date().getUTCFullYear();
  const fromDate = options.fromDate ?? `${year}-05-01`;
  const toDate = options.toDate ?? `${year}-09-30`;
  const maxWidth = options.maxBinWidthDeg ?? DEFAULT_MAX_BIN_WIDTH_DEG;
  const stepMin = options.stepMin ?? 15;

  const startMs = Date.parse(`${fromDate}T00:00:00Z`);
  const endMs = Date.parse(`${toDate}T23:59:59Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid coverage date range: ${fromDate} .. ${toDate}`);
  }

  const crossedBins = new Set<number>();
  const binHours = new Map<number, number[]>();

  // Sample every 7th day across the season at 15-min steps (sun path sweeps smoothly).
  const stepMs = stepMin * 60_000;
  const dayStrideMs = 7 * 86_400_000;
  for (let dayMs = startMs; dayMs <= endMs; dayMs += dayStrideMs) {
    for (let t = dayMs; t < dayMs + 86_400_000; t += stepMs) {
      const iso = new Date(t).toISOString();
      const pos = sunPosition(iso, spot.lat, spot.lon, spot.elevM ?? 0);
      if (pos.elDegApparent > 0) {
        const bin = azToBin(pos.azDeg);
        crossedBins.add(bin);
        const list = binHours.get(bin);
        const hr = getLocalHourInTz(t, spot.tz);
        if (list) list.push(hr);
        else binHours.set(bin, [hr]);
      }
    }
  }

  const unnarrowedBins: UnnarrowedBinInfo[] = [];
  const widths: number[] = [];
  const windowCounts = new Map<string, number>();

  for (const bin of Array.from(crossedBins).sort((a, b) => a - b)) {
    const loDeg = mask.lo[bin]!;
    const hiDeg = mask.hi[bin]!;
    const widthDeg = hiDeg - loDeg;
    widths.push(widthDeg);
    if (widthDeg > maxWidth) {
      unnarrowedBins.push({ azDeg: bin, loDeg, hiDeg, widthDeg });
      const hrs = binHours.get(bin) ?? [];
      for (const h of hrs) {
        const label = formatHourBucketPlain(h);
        windowCounts.set(label, (windowCounts.get(label) ?? 0) + 1);
      }
    }
  }

  widths.sort((a, b) => a - b);
  const crossedBinsCount = crossedBins.size;
  const narrowedBinsCount = crossedBinsCount - unnarrowedBins.length;
  const coverageFraction =
    crossedBinsCount > 0 ? narrowedBinsCount / crossedBinsCount : 1;
  const medianWidthDeg =
    widths.length > 0 ? widths[Math.floor(widths.length / 2)]! : 0;
  const worstWidthDeg = widths.length > 0 ? widths[widths.length - 1]! : 0;

  const orderedBuckets = [
    'Early morning (before 9 AM)',
    'Mid-morning (9–11 AM)',
    'Midday (11 AM–2 PM)',
    'Afternoon (2–5 PM)',
    'Late afternoon (after 5 PM)',
  ];
  const suggestedWindowsPlain = orderedBuckets.filter(
    (b) => (windowCounts.get(b) ?? 0) > 0,
  );

  return {
    hasEnoughPhotos: unnarrowedBins.length === 0,
    maxAllowedWidthDeg: maxWidth,
    crossedBinsCount,
    narrowedBinsCount,
    coverageFraction,
    medianWidthDeg,
    worstWidthDeg,
    unnarrowedBins,
    suggestedWindowsPlain,
  };
}
