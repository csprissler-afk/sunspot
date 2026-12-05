import {
  HORIZON_MASK_BINS,
  type LeafState,
  type Observation,
  type OccluderKind,
} from '@contracts/types';
import { sunPosition } from '@src/engine';

export const DEFAULT_PEC_MAGNETIC_DECLINATION_DEG = -12.0;
export const DEFAULT_SKY_SCAN_HALF_WIDTH_DEG = 2.0;
export const DEFAULT_SCAN_MAX_GAP_INTERP_DEG = 10;
export const GROWING_SEASON_SUN_ARC_DEG: readonly [number, number] = [55, 305];

const DEFAULT_LEAF_ON_START_MMDD = '05-20';
const DEFAULT_LEAF_ON_END_MMDD = '10-20';
const GAUSSIAN_WEIGHTS = [0.1, 0.2, 0.4, 0.2, 0.1] as const;

export type SkyScanSample = {
  headingDeg: number;
  pitchDeg: number;
  timestampMs: number;
};

export type SkyScanPoint = {
  azDeg: number;
  elDeg: number;
  timestampMs?: number;
  occluder?: OccluderKind;
};

export type SkyScanSpanTag = {
  startAzDeg: number;
  endAzDeg: number;
  occluder: OccluderKind;
};

export type SunLockCalibration = {
  observedSunHeadingDeg: number;
  tapUtc: string;
  lat: number;
  lon: number;
  elevM?: number;
};

export type SkyScanBin = {
  azDeg: number;
  rawElDeg: number | null;
  elDeg: number | null;
  interpolated: boolean;
  occluder: OccluderKind;
};

export type ProcessSkyScanInput = {
  spotId: string;
  captureUtc: string;
  tz?: string;
  samples?: readonly SkyScanSample[];
  manualPoints?: readonly SkyScanPoint[];
  declinationDeg?: number;
  sunLock?: SunLockCalibration;
  headingNudgeDeg?: number;
  spanTags?: readonly SkyScanSpanTag[];
  halfWidthDeg?: number;
  maxGapInterpDeg?: number;
};

export type SkyScanResult = {
  observations: Observation[];
  bins: SkyScanBin[];
  scanMethod: 'sweep' | 'manual-points';
  compassMethod: 'sun-lock' | 'magnetic' | 'manual';
  effectiveOffsetDeg: number;
  sunArcCoverageRatio: number;
  totalMeasuredBins: number;
  leaf: Exclude<LeafState, 'unknown'>;
};

export function wrap360(deg: number): number {
  const res = ((deg % 360) + 360) % 360;
  return res >= 360 || Object.is(res, -0) ? 0 : res;
}

export function wrapSigned180(deg: number): number {
  const res = wrap360(deg);
  return res > 180 ? res - 360 : res;
}

function clampEl(deg: number): number {
  return Math.max(0, Math.min(90, deg));
}

function clampNudge(deg: number): number {
  return Math.max(-30, Math.min(30, deg));
}

function azToBinIndex(azDeg: number): number {
  return Math.round(wrap360(azDeg)) % HORIZON_MASK_BINS;
}

/** Circular inclusive check: whether `azDeg` lies on the clockwise arc from `startAzDeg` to `endAzDeg`. */
export function isAzInSpan(
  azDeg: number,
  startAzDeg: number,
  endAzDeg: number,
): boolean {
  const az = azToBinIndex(azDeg);
  const start = azToBinIndex(startAzDeg);
  const end = azToBinIndex(endAzDeg);
  const span = wrap360(end - start);
  const dist = wrap360(az - start);
  return dist <= span;
}

/**
 * Compute the signed heading correction (`trueSunAz - observedSunHeadingDeg`)
 * using `sunPosition(utc, lat, lon, elevM)` from `@src/engine`.
 */
export function computeSunLockOffsetDeg(cal: SunLockCalibration): {
  offsetDeg: number;
  trueSunAzDeg: number;
  trueSunElDeg: number;
} {
  const sun = sunPosition(cal.tapUtc, cal.lat, cal.lon, cal.elevM ?? 0);
  const offsetDeg = Number(wrapSigned180(sun.azDeg - cal.observedSunHeadingDeg).toFixed(2));
  return {
    offsetDeg,
    trueSunAzDeg: Number(sun.azDeg.toFixed(2)),
    trueSunElDeg: Number(sun.elDegApparent.toFixed(2)),
  };
}

/** Resolve PEC default deciduous leaf state (`'on'` May 20–Oct 20, `'off'` otherwise) from UTC + tz. */
export function resolveLeafStateFromUtc(
  utc: string,
  tz = 'America/Toronto',
): Exclude<LeafState, 'unknown'> {
  const ms = Date.parse(utc);
  if (!Number.isFinite(ms)) {
    return 'on';
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(ms);
    let month = '';
    let day = '';
    for (const p of parts) {
      if (p.type === 'month') month = p.value;
      else if (p.type === 'day') day = p.value;
    }
    if (!month || !day) return 'on';
    const mmdd = `${month}-${day}`;
    return mmdd >= DEFAULT_LEAF_ON_START_MMDD && mmdd <= DEFAULT_LEAF_ON_END_MMDD
      ? 'on'
      : 'off';
  } catch {
    return 'on';
  }
}

function median(values: readonly number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function smoothCircularBins(raw: readonly (number | null)[]): (number | null)[] {
  // Pass 1: 5-bin circular median filter over populated bins
  const med = new Array<number | null>(HORIZON_MASK_BINS).fill(null);
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    if (raw[i] === null) continue;
    const neighborhood: number[] = [];
    for (let d = -2; d <= 2; d++) {
      const idx = (i + d + HORIZON_MASK_BINS) % HORIZON_MASK_BINS;
      const val = raw[idx];
      if (val !== null && val !== undefined) neighborhood.push(val);
    }
    med[i] = median(neighborhood);
  }

  // Pass 2: normalized circular Gaussian smoothing over populated neighbors
  const smoothed = new Array<number | null>(HORIZON_MASK_BINS).fill(null);
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    if (med[i] === null) continue;
    let weightedSum = 0;
    let weightTotal = 0;
    for (let k = 0; k < GAUSSIAN_WEIGHTS.length; k++) {
      const d = k - 2;
      const idx = (i + d + HORIZON_MASK_BINS) % HORIZON_MASK_BINS;
      const val = med[idx];
      if (val !== null && val !== undefined) {
        const w = GAUSSIAN_WEIGHTS[k]!;
        weightedSum += val * w;
        weightTotal += w;
      }
    }
    smoothed[i] = weightTotal > 0 ? weightedSum / weightTotal : med[i]!;
  }
  return smoothed;
}

function interpolateSmallCircularGaps(
  bins: (number | null)[],
  maxGapInterpDeg: number,
): boolean[] {
  const interpolatedFlags = new Array<boolean>(HORIZON_MASK_BINS).fill(false);
  const populatedIndices: number[] = [];
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    if (bins[i] !== null) populatedIndices.push(i);
  }
  if (populatedIndices.length < 2 || maxGapInterpDeg <= 0) {
    return interpolatedFlags;
  }

  for (let idx = 0; idx < populatedIndices.length; idx++) {
    const startIdx = populatedIndices[idx]!;
    const rawNextIdx = populatedIndices[(idx + 1) % populatedIndices.length]!;
    const wrappedNextIdx = rawNextIdx <= startIdx ? rawNextIdx + HORIZON_MASK_BINS : rawNextIdx;
    const gapWidth = wrappedNextIdx - startIdx - 1;

    if (gapWidth >= 1 && gapWidth <= maxGapInterpDeg) {
      const startEl = bins[startIdx]!;
      const endEl = bins[rawNextIdx]!;
      for (let step = 1; step <= gapWidth; step++) {
        const targetIdx = (startIdx + step) % HORIZON_MASK_BINS;
        const frac = step / (gapWidth + 1);
        bins[targetIdx] = startEl + (endEl - startEl) * frac;
        interpolatedFlags[targetIdx] = true;
      }
    }
  }

  return interpolatedFlags;
}

/**
 * Process continuous sweep samples and/or discrete manual skyline points into
 * smoothed 360° horizon bins and `kind: 'skyScan'` `Observation[]`.
 */
export function processSkyScan(input: ProcessSkyScanInput): SkyScanResult {
  const samples = input.samples ?? [];
  const manualPoints = input.manualPoints ?? [];
  const scanMethod: 'sweep' | 'manual-points' =
    samples.length > 0 ? 'sweep' : 'manual-points';

  const nudgeDeg = clampNudge(input.headingNudgeDeg ?? 0);
  const declinationDeg =
    input.declinationDeg ?? DEFAULT_PEC_MAGNETIC_DECLINATION_DEG;
  const halfWidthDeg =
    input.halfWidthDeg ?? DEFAULT_SKY_SCAN_HALF_WIDTH_DEG;
  const maxGapInterpDeg =
    input.maxGapInterpDeg ?? DEFAULT_SCAN_MAX_GAP_INTERP_DEG;

  let baseOffsetDeg = 0;
  let compassMethod: 'sun-lock' | 'magnetic' | 'manual' = 'magnetic';

  if (input.sunLock) {
    baseOffsetDeg = computeSunLockOffsetDeg(input.sunLock).offsetDeg;
    compassMethod = 'sun-lock';
  } else if (scanMethod === 'manual-points') {
    baseOffsetDeg = 0;
    compassMethod = 'manual';
  } else {
    baseOffsetDeg = declinationDeg;
    compassMethod = nudgeDeg !== 0 ? 'manual' : 'magnetic';
  }

  const effectiveSweepShift = baseOffsetDeg + nudgeDeg;
  const effectiveManualShift =
    (samples.length === 0 && input.sunLock ? baseOffsetDeg : 0) + nudgeDeg;

  const bucketedEls: number[][] = Array.from({ length: HORIZON_MASK_BINS }, () => []);
  const pointOccluders: (OccluderKind | undefined)[] = new Array(
    HORIZON_MASK_BINS,
  ).fill(undefined);

  for (const s of samples) {
    if (!Number.isFinite(s.headingDeg) || !Number.isFinite(s.pitchDeg)) continue;
    const bin = azToBinIndex(s.headingDeg + effectiveSweepShift);
    bucketedEls[bin]!.push(clampEl(s.pitchDeg));
  }

  for (const p of manualPoints) {
    if (!Number.isFinite(p.azDeg) || !Number.isFinite(p.elDeg)) continue;
    const bin = azToBinIndex(p.azDeg + effectiveManualShift);
    bucketedEls[bin]!.push(clampEl(p.elDeg));
    if (p.occluder) {
      pointOccluders[bin] = p.occluder;
    }
  }

  const rawMedianBins: (number | null)[] = bucketedEls.map((vals) =>
    vals.length > 0 ? median(vals) : null,
  );

  const smoothed = smoothCircularBins(rawMedianBins);
  const interpolatedFlags = interpolateSmallCircularGaps(smoothed, maxGapInterpDeg);

  const spanTags = input.spanTags ?? [];
  const bins: SkyScanBin[] = new Array<SkyScanBin>(HORIZON_MASK_BINS);

  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    const rawVal = rawMedianBins[az];
    const smoothVal = smoothed[az];
    const isInterp = interpolatedFlags[az] ?? false;

    let occluder: OccluderKind = pointOccluders[az] ?? 'unknown';
    if (isInterp && occluder === 'unknown') {
      for (let d = 1; d <= maxGapInterpDeg; d++) {
        const left = pointOccluders[(az - d + HORIZON_MASK_BINS) % HORIZON_MASK_BINS];
        if (left) {
          occluder = left;
          break;
        }
      }
    }
    for (const tag of spanTags) {
      if (isAzInSpan(az, tag.startAzDeg, tag.endAzDeg)) {
        occluder = tag.occluder;
      }
    }

    bins[az] = {
      azDeg: az,
      rawElDeg: rawVal !== null && rawVal !== undefined ? Number(clampEl(rawVal).toFixed(1)) : null,
      elDeg:
        smoothVal !== null && smoothVal !== undefined
          ? Number(clampEl(smoothVal).toFixed(1))
          : null,
      interpolated: isInterp,
      occluder,
    };
  }

  // Propagate nearest tagged occluder across interpolated bins inside tagged spans already handled above;
  // for manual-point occluders not using spanTags, leave 'unknown' unless tagged.
  const leaf = resolveLeafStateFromUtc(input.captureUtc, input.tz ?? 'America/Toronto');
  const confidence =
    compassMethod === 'sun-lock'
      ? 0.9
      : scanMethod === 'sweep'
        ? 0.85
        : 0.82;

  const observations = buildSkyScanObservations(bins, {
    spotId: input.spotId,
    utc: input.captureUtc,
    halfWidthDeg,
    confidence,
    leaf,
    scanMethod,
    compassMethod,
  });

  const [sunStart, sunEnd] = GROWING_SEASON_SUN_ARC_DEG;
  let sunArcTotal = 0;
  let sunArcCovered = 0;
  let totalMeasuredBins = 0;

  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    const measured = bins[az]!.elDeg !== null;
    if (measured) totalMeasuredBins++;
    if (az >= sunStart && az <= sunEnd) {
      sunArcTotal++;
      if (measured) sunArcCovered++;
    }
  }

  return {
    observations,
    bins,
    scanMethod,
    compassMethod,
    effectiveOffsetDeg: Number(
      (scanMethod === 'sweep' ? effectiveSweepShift : effectiveManualShift).toFixed(2),
    ),
    sunArcCoverageRatio: sunArcTotal > 0 ? sunArcCovered / sunArcTotal : 0,
    totalMeasuredBins,
    leaf,
  };
}

function buildSkyScanObservations(
  bins: readonly SkyScanBin[],
  meta: {
    spotId: string;
    utc: string;
    halfWidthDeg: number;
    confidence: number;
    leaf: Exclude<LeafState, 'unknown'>;
    scanMethod: 'sweep' | 'manual-points';
    compassMethod: 'sun-lock' | 'magnetic' | 'manual';
  },
): Observation[] {
  type Run = {
    startBin: number;
    endBin: number;
    elDeg: number;
    occluder: OccluderKind;
    binCount: number;
  };

  const runs: Run[] = [];
  let current: Run | null = null;

  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    const b = bins[az]!;
    if (b.elDeg === null) {
      if (current) {
        runs.push(current);
        current = null;
      }
      continue;
    }

    if (
      current &&
      current.elDeg === b.elDeg &&
      current.occluder === b.occluder
    ) {
      current.endBin = az;
      current.binCount++;
    } else {
      if (current) runs.push(current);
      current = {
        startBin: az,
        endBin: az,
        elDeg: b.elDeg,
        occluder: b.occluder,
        binCount: 1,
      };
    }
  }
  if (current) runs.push(current);

  // Merge wrap-around run (bin 359 -> bin 0) ONLY if there are multiple runs (never collapse 360° into [0, 0]!).
  if (runs.length > 1) {
    const first = runs[0]!;
    const last = runs[runs.length - 1]!;
    if (
      last.endBin === HORIZON_MASK_BINS - 1 &&
      first.startBin === 0 &&
      last.elDeg === first.elDeg &&
      last.occluder === first.occluder &&
      last.binCount + first.binCount < HORIZON_MASK_BINS
    ) {
      runs[0] = {
        startBin: last.startBin,
        endBin: first.endBin,
        elDeg: first.elDeg,
        occluder: first.occluder,
        binCount: last.binCount + first.binCount,
      };
      runs.pop();
    }
  }

  return runs.map((run) => {
    // span = ((end - start) % 360 + 360) % 360; for full 360° run [0, 359], span is 359 (not 0).
    const span = wrap360(run.endBin - run.startBin);
    const midAz = wrap360(run.startBin + span / 2);
    return {
      spotId: meta.spotId,
      utc: meta.utc,
      sunAzDeg: Number(midAz.toFixed(1)),
      sunElDeg: run.elDeg,
      kind: 'skyScan',
      maskElDeg: run.elDeg,
      maskElHalfWidthDeg: meta.halfWidthDeg,
      azRangeDeg: [run.startBin, run.endBin],
      confidence: meta.confidence,
      leaf: meta.leaf,
      occluder: run.occluder,
      source: {
        scanMethod: meta.scanMethod,
        compassMethod: meta.compassMethod,
      },
    };
  });
}
