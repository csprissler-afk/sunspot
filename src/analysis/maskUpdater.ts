import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Observation,
  type OccluderKind,
  type Spot,
} from '@contracts/types';
import { azToBin, sunPosition } from '@src/engine';
import type {
  AppliedMasksResult,
  ApplyObservationsOptions,
  BinSource,
  HorizonCoverageReport,
  LeafMaskProvenanceCounts,
  MaskConflict,
  MaskProvenance,
  SeasonalAdviceCluster,
  SeasonalPhotoAdvice,
  StructureAlignmentCheck,
  UnnarrowedBinInfo,
} from './types';

export const DEFAULT_MIN_OBSERVATION_CONFIDENCE = 0.5;
export const DEFAULT_MAX_BIN_WIDTH_DEG = 5;
export const MAX_AZ_CLUSTER_HOLE_DEG = 6;
export const DEFAULT_SKY_SCAN_HALF_WIDTH_DEG = 2.0;
export const DEFAULT_STRUCTURE_DISCREPANCY_DEG = 5.0;

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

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

function clampMaskEl(elDeg: number): number {
  return Math.max(-90, Math.min(90, elDeg));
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

function expandAzBins(
  centerAzDeg: number,
  azRangeDeg?: [number, number],
  spreadDeg = 0,
): number[] {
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

type LeafLidarWorkspace = {
  hasLidar: boolean[];
  lo: number[];
  hi: number[];
  occluder?: OccluderKind[];
  terrainElDeg?: number[];
};

function createLidarWorkspace(seed?: HorizonMask): LeafLidarWorkspace {
  if (!seed) {
    return {
      hasLidar: new Array<boolean>(HORIZON_MASK_BINS).fill(false),
      lo: new Array<number>(HORIZON_MASK_BINS).fill(0),
      hi: new Array<number>(HORIZON_MASK_BINS).fill(90),
    };
  }
  if (
    seed.binDeg !== 1 ||
    seed.lo.length !== HORIZON_MASK_BINS ||
    seed.hi.length !== HORIZON_MASK_BINS
  ) {
    throw new Error(
      `Invalid lidar prior HorizonMask: expected binDeg=1 and ${HORIZON_MASK_BINS} bins.`,
    );
  }
  const lo = new Array<number>(HORIZON_MASK_BINS);
  const hi = new Array<number>(HORIZON_MASK_BINS);
  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const l = clampMaskEl(seed.lo[b]!);
    const h = clampMaskEl(seed.hi[b]!);
    if (!Number.isFinite(l) || !Number.isFinite(h) || l > h) {
      throw new Error(
        `Invalid lidar prior HorizonMask bin ${b}: [${String(seed.lo[b])}, ${String(seed.hi[b])}].`,
      );
    }
    lo[b] = l;
    hi[b] = h;
  }
  return {
    hasLidar: new Array<boolean>(HORIZON_MASK_BINS).fill(true),
    lo,
    hi,
    occluder: seed.occluder ? [...seed.occluder] : undefined,
    terrainElDeg: seed.terrainElDeg ? [...seed.terrainElDeg] : undefined,
  };
}

type PhotoWorkspace = {
  mask: HorizonMask;
  tracker: BinTracker;
  hasPhoto: boolean[];
  lastKind: Array<'lit' | 'shaded' | 'edgeSample' | 'skyScan' | undefined>;
  lastEl: number[];
};

function createPhotoWorkspace(spotId: string, leaf: 'on' | 'off'): PhotoWorkspace {
  return {
    mask: createEmptyHorizonMask(spotId, leaf),
    tracker: createBinTracker(),
    hasPhoto: new Array<boolean>(HORIZON_MASK_BINS).fill(false),
    lastKind: new Array<'lit' | 'shaded' | 'edgeSample' | 'skyScan' | undefined>(
      HORIZON_MASK_BINS,
    ),
    lastEl: new Array<number>(HORIZON_MASK_BINS).fill(0),
  };
}

type SkyScanWorkspace = {
  hasScan: boolean[];
  lo: number[];
  hi: number[];
  el: number[];
  occluder: OccluderKind[];
  confidence: number[];
};

function createSkyScanWorkspace(): SkyScanWorkspace {
  return {
    hasScan: new Array<boolean>(HORIZON_MASK_BINS).fill(false),
    lo: new Array<number>(HORIZON_MASK_BINS).fill(0),
    hi: new Array<number>(HORIZON_MASK_BINS).fill(90),
    el: new Array<number>(HORIZON_MASK_BINS).fill(0),
    occluder: new Array<OccluderKind>(HORIZON_MASK_BINS).fill('unknown'),
    confidence: new Array<number>(HORIZON_MASK_BINS).fill(-1),
  };
}

function countBinSources(sources: readonly BinSource[]): LeafMaskProvenanceCounts {
  let noneBins = 0;
  let lidarOnlyBins = 0;
  let photoOnlyBins = 0;
  let photoAndLidarBins = 0;
  let photoOverrideBins = 0;
  let skyScanBins = 0;

  for (const s of sources) {
    switch (s) {
      case 'none':
        noneBins++;
        break;
      case 'lidar':
        lidarOnlyBins++;
        break;
      case 'photo':
        photoOnlyBins++;
        break;
      case 'photo+lidar':
        photoAndLidarBins++;
        break;
      case 'photo-override':
        photoOverrideBins++;
        break;
      case 'skyscan':
        skyScanBins++;
        break;
    }
  }

  return {
    noneBins,
    lidarOnlyBins,
    photoOnlyBins,
    photoAndLidarBins,
    photoOverrideBins,
    skyScanBins,
  };
}

function fuseLeafWorkspace(
  spotId: string,
  leaf: 'on' | 'off',
  lidar: LeafLidarWorkspace,
  photo: PhotoWorkspace,
  skyScan: SkyScanWorkspace,
  conflicts: MaskConflict[],
): { mask: HorizonMask; binSources: BinSource[] } {
  const lo = new Array<number>(HORIZON_MASK_BINS);
  const hi = new Array<number>(HORIZON_MASK_BINS);
  const binSources = new Array<BinSource>(HORIZON_MASK_BINS);
  const hasAnySkyScan = skyScan.hasScan.some(Boolean);
  const occluder =
    lidar.occluder || hasAnySkyScan
      ? (lidar.occluder ? [...lidar.occluder] : new Array<OccluderKind>(HORIZON_MASK_BINS).fill('unknown'))
      : undefined;
  const hasSkyTerrain = skyScan.hasScan.some(
    (has, idx) => has && skyScan.occluder[idx] === 'terrain',
  );
  const terrainElDeg =
    lidar.terrainElDeg || hasSkyTerrain
      ? (lidar.terrainElDeg ? [...lidar.terrainElDeg] : new Array<number>(HORIZON_MASK_BINS).fill(0))
      : undefined;

  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const hasL = lidar.hasLidar[b]!;
    const hasP = photo.hasPhoto[b]!;
    const hasS = skyScan.hasScan[b]!;

    // Tier C skyScan unconditionally overrides lidar [lo, hi] and occluder (even when intervals overlap).
    if (hasS) {
      const skyLo = skyScan.lo[b]!;
      const skyHi = skyScan.hi[b]!;
      const skyEl = skyScan.el[b]!;
      const skyOcc = skyScan.occluder[b]!;

      if (hasP) {
        const interLo = Math.max(skyLo, photo.mask.lo[b]!);
        const interHi = Math.min(skyHi, photo.mask.hi[b]!);
        if (interLo <= interHi) {
          lo[b] = interLo;
          hi[b] = interHi;
        } else {
          lo[b] = skyLo;
          hi[b] = skyHi;
        }
      } else {
        lo[b] = skyLo;
        hi[b] = skyHi;
      }

      if (occluder) {
        occluder[b] = skyOcc;
      }
      if (terrainElDeg) {
        terrainElDeg[b] =
          skyOcc === 'terrain'
            ? clampMaskEl(skyEl)
            : Math.min(terrainElDeg[b]!, hi[b]!);
      }
      binSources[b] = 'skyscan';
      continue;
    }

    if (!hasL && !hasP) {
      lo[b] = 0;
      hi[b] = 90;
      binSources[b] = 'none';
      continue;
    }

    if (hasL && !hasP) {
      lo[b] = lidar.lo[b]!;
      hi[b] = lidar.hi[b]!;
      binSources[b] = 'lidar';
      continue;
    }

    const photoLo = photo.mask.lo[b]!;
    const photoHi = photo.mask.hi[b]!;

    if (!hasL && hasP) {
      lo[b] = photoLo;
      hi[b] = photoHi;
      binSources[b] = 'photo';
      continue;
    }

    // Both lidar and photo exist -> Condition (5) per-bin interval intersection
    const lidarLo = lidar.lo[b]!;
    const lidarHi = lidar.hi[b]!;
    const interLo = Math.max(lidarLo, photoLo);
    const interHi = Math.min(lidarHi, photoHi);

    if (interLo <= interHi) {
      lo[b] = interLo;
      hi[b] = interHi;
      binSources[b] = 'photo+lidar';
      // Preserve lidar occluder & terrainElDeg on compatible intersection
    } else {
      // Empty intersection -> photo wins!
      lo[b] = photoLo;
      hi[b] = photoHi;
      binSources[b] = 'photo-override';
      if (occluder && occluder[b] === 'vegetation') {
        occluder[b] = 'unknown';
      }
      if (terrainElDeg) {
        terrainElDeg[b] = Math.min(terrainElDeg[b]!, photoHi);
      }
      conflicts.push({
        binDeg: b,
        existingKind: 'lidar',
        incomingKind: photo.lastKind[b] ?? 'lit',
        sunElDeg: photo.lastEl[b] ?? photoLo,
        resolution: 'photo-override',
      });
    }
  }

  const mask: HorizonMask = {
    spotId,
    leaf,
    binDeg: 1,
    lo,
    hi,
    ...(occluder ? { occluder } : {}),
    ...(terrainElDeg ? { terrainElDeg } : {}),
  };

  return { mask, binSources };
}

function sourcePrecedence(src: BinSource): number {
  switch (src) {
    case 'skyscan':
      return 5;
    case 'photo-override':
      return 4;
    case 'photo+lidar':
      return 3;
    case 'photo':
      return 2;
    case 'lidar':
      return 1;
    default:
      return 0;
  }
}

function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

function computeStructureAlignmentCheck(
  lidarOn: LeafLidarWorkspace,
  lidarOff: LeafLidarWorkspace,
  skyScanOn: SkyScanWorkspace,
  skyScanOff: SkyScanWorkspace,
): StructureAlignmentCheck {
  const absDiffs: number[] = [];
  const signedDiffs: number[] = [];

  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const hasScan = skyScanOn.hasScan[b] || skyScanOff.hasScan[b];
    if (!hasScan) continue;

    let lidarEl: number | null = null;
    if (lidarOn.hasLidar[b] && lidarOn.occluder?.[b] === 'structure') {
      lidarEl = 0.5 * (lidarOn.lo[b]! + lidarOn.hi[b]!);
    } else if (lidarOff.hasLidar[b] && lidarOff.occluder?.[b] === 'structure') {
      lidarEl = 0.5 * (lidarOff.lo[b]! + lidarOff.hi[b]!);
    }
    if (lidarEl === null) continue;

    const skyEl = skyScanOn.hasScan[b] ? skyScanOn.el[b]! : skyScanOff.el[b]!;
    const signed = skyEl - lidarEl;
    signedDiffs.push(signed);
    absDiffs.push(Math.abs(signed));
  }

  if (absDiffs.length === 0) {
    return {
      comparedBins: 0,
      medianAbsDiffDeg: 0,
      maxAbsDiffDeg: 0,
      medianSignedDiffDeg: 0,
      discrepancyThresholdDeg: DEFAULT_STRUCTURE_DISCREPANCY_DEG,
      needsAlignmentCheck: false,
    };
  }

  const medianAbsDiffDeg = Number(medianOf(absDiffs).toFixed(2));
  const maxAbsDiffDeg = Number(Math.max(...absDiffs).toFixed(2));
  const medianSignedDiffDeg = Number(medianOf(signedDiffs).toFixed(2));
  const needsAlignmentCheck =
    medianAbsDiffDeg > DEFAULT_STRUCTURE_DISCREPANCY_DEG ||
    maxAbsDiffDeg > DEFAULT_STRUCTURE_DISCREPANCY_DEG;

  return {
    comparedBins: absDiffs.length,
    medianAbsDiffDeg,
    maxAbsDiffDeg,
    medianSignedDiffDeg,
    discrepancyThresholdDeg: DEFAULT_STRUCTURE_DISCREPANCY_DEG,
    needsAlignmentCheck,
  };
}

function buildProvenanceSummary(
  lidarOnlyBins: number,
  photoOnlyBins: number,
  photoAndLidarBins: number,
  photoOverrideBins: number,
  skyScanBins: number,
  datasetLabel?: string,
): string {
  const totalLidarBins = lidarOnlyBins + photoAndLidarBins + photoOverrideBins;
  const totalPhotoBins = photoOnlyBins + photoAndLidarBins + photoOverrideBins;
  const label = datasetLabel ?? 'lidar elevation data';

  if (skyScanBins > 0 && lidarOnlyBins > 0) {
    const parts = [`${skyScanBins}/360 from your skyline scan`, `${lidarOnlyBins}/360 from ${label}`];
    if (totalPhotoBins > 0) {
      parts.push(`${totalPhotoBins} informed by photos`);
    }
    return `Combined skyline scan and survey data (${parts.join(', ')}).`;
  }

  if (skyScanBins > 0) {
    return totalPhotoBins > 0
      ? `Based on your skyline scan (${skyScanBins}/360 directions) and photos (${totalPhotoBins} directions).`
      : `Based on your skyline scan (${skyScanBins}/360 directions measured).`;
  }

  if (totalLidarBins > 0 && totalPhotoBins > 0) {
    const parts = [
      `${lidarOnlyBins + photoAndLidarBins}/360 directions from ${label}`,
      `${photoAndLidarBins} confirmed with photos`,
    ];
    if (photoOverrideBins > 0) {
      parts.push(`${photoOverrideBins} updated by newer photos`);
    }
    if (photoOnlyBins > 0) {
      parts.push(`${photoOnlyBins} from photos only`);
    }
    return `Combined lidar and photo data (${parts.join(', ')}).`;
  }

  if (totalLidarBins > 0) {
    return `Based on ${label} (${totalLidarBins}/360 directions seeded from lidar).`;
  }

  if (totalPhotoBins > 0) {
    return `Based on your photos (${totalPhotoBins}/360 sun directions measured).`;
  }

  return 'No lidar prior, skyline scan, or accepted photos yet.';
}

/**
 * Merges `Observation[]` (and optional `options.lidarPrior`) into separate `leaf: 'on'` and `leaf: 'off'`
 * horizon masks:
 * - `geodata` / `lidarPrior` act as a low-confidence starting estimate.
 * - `skyScan` observations unconditionally override lidar `[lo, hi]` and `occluder` across BOTH seasons (`leafOn` and `leafOff`)
 *   for all occluders (`'terrain'`, `'structure'`, `'bare_all_year'`, `'vegetation'`, `'unknown'`), clearing stale 2022 lidar.
 * - Photo `lit`/`shaded` observations use per-bin interval intersection (`[max(lidarLo, photoLo), min(lidarHi, photoHi)]`),
 *   overriding lidar when disjoint (`photo-override`).
 * - Structure alignment check compares `skyScan` vs lidar strictly on `'structure'` bins (`> 5°` threshold).
 */
export function applyObservationsToMask(
  spotId: string,
  observations: readonly Observation[],
  options: ApplyObservationsOptions = {},
): AppliedMasksResult {
  const minConfidence = options.minConfidence ?? DEFAULT_MIN_OBSERVATION_CONFIDENCE;
  const azSpreadDeg = options.azSpreadDeg ?? 0;
  const unknownPolicy = options.unknownLeafPolicy ?? 'ignore';

  const priorOnSeed =
    options.lidarPrior?.leafOnMask ?? options.lidarPrior?.combinedMask;
  const priorOffSeed =
    options.lidarPrior?.leafOffMask ?? options.lidarPrior?.combinedMask;

  const lidarOn = createLidarWorkspace(priorOnSeed);
  const lidarOff = createLidarWorkspace(priorOffSeed);
  const photoOn = createPhotoWorkspace(spotId, 'on');
  const photoOff = createPhotoWorkspace(spotId, 'off');
  const skyScanOn = createSkyScanWorkspace();
  const skyScanOff = createSkyScanWorkspace();
  const conflicts: MaskConflict[] = [];

  let appliedCount = 0;
  let ignoredLowConfidenceCount = 0;
  let ignoredNightCount = 0;
  let ignoredUnknownLeafCount = 0;
  let datasetLabel = options.lidarPrior?.datasetLabel;

  // Stage 1: Seed lidar priors from `kind: 'geodata'` observations
  for (const obs of observations) {
    if (obs.kind !== 'geodata') continue;

    if (!Number.isFinite(obs.confidence) || obs.confidence < minConfidence) {
      ignoredLowConfidenceCount++;
      continue;
    }

    if (obs.maskElDeg === undefined || !Number.isFinite(obs.maskElDeg)) {
      continue;
    }

    const targets: LeafLidarWorkspace[] = [];
    if (obs.leaf === 'on') {
      targets.push(lidarOn);
    } else if (obs.leaf === 'off') {
      targets.push(lidarOff);
    } else {
      // Geodata `leaf: 'unknown'` ALWAYS seeds BOTH masks even when unknownLeafPolicy === 'ignore'.
      targets.push(lidarOn, lidarOff);
    }

    if (!datasetLabel && obs.source?.dataset) {
      datasetLabel = obs.source.dataset;
    }

    const margin = Math.max(0.5, (1 - Math.min(1, obs.confidence)) * 10);
    const loCand = clampEl(obs.maskElDeg - margin);
    const hiCand = clampEl(obs.maskElDeg + margin);
    const bins = expandAzBins(obs.sunAzDeg, obs.azRangeDeg, azSpreadDeg);

    for (const target of targets) {
      for (const bin of bins) {
        if (!target.hasLidar[bin]) {
          target.lo[bin] = loCand;
          target.hi[bin] = hiCand;
          target.hasLidar[bin] = true;
        } else {
          const interLo = Math.max(target.lo[bin]!, loCand);
          const interHi = Math.min(target.hi[bin]!, hiCand);
          if (interLo <= interHi) {
            target.lo[bin] = interLo;
            target.hi[bin] = interHi;
          }
        }

        if (obs.occluder !== undefined) {
          if (!target.occluder) {
            target.occluder = new Array<OccluderKind>(HORIZON_MASK_BINS).fill(
              'unknown',
            );
          }
          target.occluder[bin] = obs.occluder;
        }

        if (obs.terrainElDeg !== undefined && Number.isFinite(obs.terrainElDeg)) {
          if (!target.terrainElDeg) {
            target.terrainElDeg = new Array<number>(HORIZON_MASK_BINS).fill(0);
          }
          target.terrainElDeg[bin] = clampMaskEl(obs.terrainElDeg);
        }
      }
    }
    appliedCount++;
  }

  // Stage 2: Accumulate accepted skyScan (unconditional both-season lidar override) & photos / edgeSample
  for (const obs of observations) {
    if (obs.kind === 'geodata') continue;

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

    const bins = expandAzBins(obs.sunAzDeg, obs.azRangeDeg, azSpreadDeg);

    if (obs.kind === 'skyScan') {
      if (obs.maskElDeg === undefined || !Number.isFinite(obs.maskElDeg)) {
        continue;
      }
      const halfWidth =
        obs.maskElHalfWidthDeg !== undefined && Number.isFinite(obs.maskElHalfWidthDeg)
          ? Math.max(0, obs.maskElHalfWidthDeg)
          : DEFAULT_SKY_SCAN_HALF_WIDTH_DEG;
      const skyEl = clampEl(obs.maskElDeg);
      const loCand = clampEl(skyEl - halfWidth);
      const hiCand = clampEl(skyEl + halfWidth);
      const occ: OccluderKind = obs.occluder ?? 'unknown';

      // Seed both leafOn and leafOff workspaces across all occluders so stale 2022 lidar is overridden year-round.
      for (const target of [skyScanOn, skyScanOff]) {
        for (const bin of bins) {
          if (!target.hasScan[bin] || obs.confidence >= target.confidence[bin]!) {
            target.lo[bin] = loCand;
            target.hi[bin] = hiCand;
            target.el[bin] = skyEl;
            target.occluder[bin] = occ;
            target.confidence[bin] = obs.confidence;
            target.hasScan[bin] = true;
          }
        }
      }
      appliedCount++;
      continue;
    }

    const targets: PhotoWorkspace[] = [];
    if (obs.leaf === 'on') {
      targets.push(photoOn);
    } else if (obs.leaf === 'off') {
      targets.push(photoOff);
    } else if (unknownPolicy === 'on') {
      targets.push(photoOn);
    } else if (unknownPolicy === 'both') {
      targets.push(photoOn, photoOff);
    } else {
      ignoredUnknownLeafCount++;
      continue;
    }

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
          target.hasPhoto[bin] = true;
          target.lastKind[bin] = obs.kind;
          target.lastEl[bin] = clampEl(obs.sunElDeg);
        }
      }
      appliedCount++;
    } else if (obs.maskElDeg !== undefined && Number.isFinite(obs.maskElDeg)) {
      const margin = Math.max(0.5, (1 - Math.min(1, obs.confidence)) * 10);
      const loCand = clampEl(obs.maskElDeg - margin);
      const hiCand = clampEl(obs.maskElDeg + margin);
      for (const target of targets) {
        for (const bin of bins) {
          if (!target.hasPhoto[bin]) {
            target.mask.lo[bin] = loCand;
            target.mask.hi[bin] = hiCand;
            target.hasPhoto[bin] = true;
          } else {
            const nextLo = Math.max(target.mask.lo[bin]!, loCand);
            const nextHi = Math.min(target.mask.hi[bin]!, hiCand);
            if (nextLo <= nextHi) {
              target.mask.lo[bin] = nextLo;
              target.mask.hi[bin] = nextHi;
            }
          }
          target.lastKind[bin] = 'edgeSample';
          target.lastEl[bin] = clampEl(obs.maskElDeg);
        }
      }
      appliedCount++;
    }
  }

  // Stage 3: Per-bin fusion (skyScan override > lidar x photo intersection)
  const fusedOn = fuseLeafWorkspace(spotId, 'on', lidarOn, photoOn, skyScanOn, conflicts);
  const fusedOff = fuseLeafWorkspace(spotId, 'off', lidarOff, photoOff, skyScanOff, conflicts);

  const onCounts = countBinSources(fusedOn.binSources);
  const offCounts = countBinSources(fusedOff.binSources);

  const combinedSources = new Array<BinSource>(HORIZON_MASK_BINS);
  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const sOn = fusedOn.binSources[b]!;
    const sOff = fusedOff.binSources[b]!;
    combinedSources[b] =
      sourcePrecedence(sOn) >= sourcePrecedence(sOff) ? sOn : sOff;
  }
  const combinedCounts = countBinSources(combinedSources);

  const provenance: MaskProvenance = {
    on: fusedOn.binSources,
    off: fusedOff.binSources,
    onCounts,
    offCounts,
    lidarOnlyBins: combinedCounts.lidarOnlyBins,
    photoOnlyBins: combinedCounts.photoOnlyBins,
    photoAndLidarBins: combinedCounts.photoAndLidarBins,
    photoOverrideBins: combinedCounts.photoOverrideBins,
    skyScanBins: combinedCounts.skyScanBins,
    ...(datasetLabel ? { datasetLabel } : {}),
    summary: buildProvenanceSummary(
      combinedCounts.lidarOnlyBins,
      combinedCounts.photoOnlyBins,
      combinedCounts.photoAndLidarBins,
      combinedCounts.photoOverrideBins,
      combinedCounts.skyScanBins,
      datasetLabel,
    ),
  };

  const structureAlignmentCheck = computeStructureAlignmentCheck(
    lidarOn,
    lidarOff,
    skyScanOn,
    skyScanOff,
  );

  return {
    leafOnMask: fusedOn.mask,
    leafOffMask: fusedOff.mask,
    appliedCount,
    ignoredLowConfidenceCount,
    ignoredNightCount,
    ignoredUnknownLeafCount,
    conflicts,
    provenance,
    structureAlignmentCheck,
  };
}

const tzPartsFormatters = new Map<string, Intl.DateTimeFormat>();

function getTzPartsFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = tzPartsFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    tzPartsFormatters.set(tz, fmt);
  }
  return fmt;
}

function getLocalDateAndMinutes(
  epochMs: number,
  tz: string,
): { date: string; month: number; minuteOfDay: number; hour: number } {
  const parts = getTzPartsFormatter(tz).formatToParts(epochMs);
  let y = '1970';
  let m = '01';
  let d = '01';
  let hh = 0;
  let mm = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        y = part.value;
        break;
      case 'month':
        m = part.value;
        break;
      case 'day':
        d = part.value;
        break;
      case 'hour':
        hh = Number(part.value) % 24;
        break;
      case 'minute':
        mm = Number(part.value);
        break;
    }
  }
  const hour = Number.isFinite(hh) ? hh : 12;
  const minute = Number.isFinite(mm) ? mm : 0;
  return {
    date: `${y}-${m}-${d}`,
    month: Number(m) || 1,
    minuteOfDay: hour * 60 + minute,
    hour,
  };
}

/** Returns today's local civil `YYYY-MM-DD` calendar date in `tz`. */
export function getTodayCalendarDateInTz(tz: string, nowMs = Date.now()): string {
  try {
    return getLocalDateAndMinutes(nowMs, tz).date;
  } catch {
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

function formatHourBucketPlain(hour: number): string {
  if (hour < 9) return 'Early morning (before 9 AM)';
  if (hour < 11) return 'Mid-morning (9–11 AM)';
  if (hour < 14) return 'Midday (11 AM–2 PM)';
  if (hour < 17) return 'Afternoon (2–5 PM)';
  return 'Late afternoon (after 5 PM)';
}

function formatMinuteOfDay12Plain(minuteOfDay: number): string {
  const roundedHour = ((Math.round(minuteOfDay / 60) % 24) + 24) % 24;
  if (roundedHour === 0) return '12 am';
  if (roundedHour < 12) return `${roundedHour} am`;
  if (roundedHour === 12) return '12 pm';
  return `${roundedHour - 12} pm`;
}

function pickRepresentativeTimesFromMinutes(
  minutes: readonly number[],
  maxCount = 2,
): string[] {
  if (minutes.length === 0) return [];
  const sorted = Array.from(new Set(minutes)).sort((a, b) => a - b);
  const clusters: number[][] = [];
  let cur: number[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const m = sorted[i]!;
    if (m - cur[cur.length - 1]! <= 60) {
      cur.push(m);
    } else {
      clusters.push(cur);
      cur = [m];
    }
  }
  clusters.push(cur);

  const picked: string[] = [];
  const pushMin = (m: number) => {
    const label = formatMinuteOfDay12Plain(m);
    if (!picked.includes(label)) picked.push(label);
  };

  if (clusters.length === 1) {
    const only = clusters[0]!;
    const span = only[only.length - 1]! - only[0]!;
    if (span >= 180 && maxCount >= 2 && only.length >= 4) {
      pushMin(only[Math.floor(only.length * 0.3)]!);
      pushMin(only[Math.floor(only.length * 0.7)]!);
    } else {
      pushMin(only[Math.floor(only.length * 0.5)]!);
    }
    return picked.slice(0, maxCount);
  }

  const ranked = clusters
    .map((c, idx) => ({
      idx,
      span: c[c.length - 1]! - c[0]! + c.length,
      mid: c[Math.floor(c.length / 2)]!,
    }))
    .sort((a, b) => b.span - a.span)
    .slice(0, maxCount)
    .sort((a, b) => a.idx - b.idx);

  for (const r of ranked) {
    pushMin(r.mid);
  }
  return picked.slice(0, maxCount);
}

function formatTimeListPlain(times: readonly string[]): string {
  if (times.length === 0) return 'midday';
  if (times.length === 1) return times[0]!;
  if (times.length === 2) return `${times[0]!} or ${times[1]!}`;
  return `${times.slice(0, -1).join(', ')}, or ${times[times.length - 1]!}`;
}

function formatMonthsPlain(
  months: readonly number[],
  firstMonth: number | null,
): string {
  if (months.length === 0) return 'sunnier months';
  const unique = Array.from(new Set(months)).filter((m) => m >= 1 && m <= 12);
  if (unique.length === 1) return MONTH_NAMES[unique[0]! - 1]!;

  // Order starting chronologically from firstMonth (if given) so winter spans like Nov-Feb stay contiguous
  const anchor = firstMonth ?? unique[0]!;
  const ordered = [...unique].sort(
    (a, b) => ((a - anchor + 12) % 12) - ((b - anchor + 12) % 12),
  );

  const runs: number[][] = [];
  let cur: number[] = [ordered[0]!];
  for (let i = 1; i < ordered.length; i++) {
    const prev = cur[cur.length - 1]!;
    const next = ordered[i]!;
    if ((prev % 12) + 1 === next) {
      cur.push(next);
    } else {
      runs.push(cur);
      cur = [next];
    }
  }
  runs.push(cur);

  const labels = runs.map((run) => {
    if (run.length === 1) return MONTH_NAMES[run[0]! - 1]!;
    return `${MONTH_NAMES[run[0]! - 1]!}–${MONTH_NAMES[run[run.length - 1]! - 1]!}`;
  });
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]!} or ${labels[1]!}`;
  return labels.join(', ');
}

export function findLocalDayStartMs(dateStr: string, tz: string): number {
  const approxMidnight = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(approxMidnight)) {
    throw new Error(`Invalid date "${dateStr}"; expected YYYY-MM-DD.`);
  }
  // Scan +/-15h at 30-min steps to find first sample with local date === dateStr, then walk back to 00:00
  let firstInDay: number | null = null;
  for (let t = approxMidnight - 15 * 3600_000; t <= approxMidnight + 39 * 3600_000; t += 1800_000) {
    if (getLocalDateAndMinutes(t, tz).date === dateStr) {
      firstInDay = t;
      break;
    }
  }
  if (firstInDay === null) return approxMidnight;
  while (getLocalDateAndMinutes(firstInDay - 60_000, tz).date === dateStr) {
    firstInDay -= 60_000;
  }
  return firstInDay;
}

type DayGapHits = {
  hitBins: Set<number>;
  hitMinutes: number[];
};

function collectDayGapHits(
  spot: Spot,
  dateStr: string,
  uncertainMap: ReadonlyMap<number, UnnarrowedBinInfo>,
  stepMin: number,
): DayGapHits {
  const hitBins = new Set<number>();
  const hitMinutes: number[] = [];
  if (uncertainMap.size === 0) return { hitBins, hitMinutes };

  const startMs = findLocalDayStartMs(dateStr, spot.tz);
  const elevM = spot.elevM ?? 0;

  let prevAz: number | null = null;
  let prevEl: number | null = null;

  for (let offsetMin = 0; offsetMin <= 25 * 60; offsetMin += stepMin) {
    const tMs = startMs + offsetMin * 60_000;
    const local = getLocalDateAndMinutes(tMs, spot.tz);
    if (local.date !== dateStr) {
      if (offsetMin > 0) break;
      continue;
    }

    const pos = sunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, elevM);
    if (pos.elDegApparent > 0) {
      const bin = azToBin(pos.azDeg);
      const directGap = uncertainMap.get(bin);
      if (
        directGap &&
        pos.elDegApparent > directGap.loDeg &&
        pos.elDegApparent <= directGap.hiDeg
      ) {
        hitBins.add(bin);
        hitMinutes.push(local.minuteOfDay);
      }

      // Bridge intermediate 1° bins if azimuth stepped > 1° between consecutive engine samples
      if (prevAz !== null && prevEl !== null && prevEl > 0) {
        const prevBin = azToBin(prevAz);
        const rawDiff = ((bin - prevBin) % 360 + 360) % 360;
        if (rawDiff > 1 && rawDiff <= 12) {
          for (let d = 1; d < rawDiff; d++) {
            const midBin = (prevBin + d) % 360;
            const frac = d / rawDiff;
            const interpEl = prevEl + frac * (pos.elDegApparent - prevEl);
            const midGap = uncertainMap.get(midBin);
            if (midGap && interpEl > midGap.loDeg && interpEl <= midGap.hiDeg) {
              hitBins.add(midBin);
              hitMinutes.push(local.minuteOfDay);
            }
          }
        }
      }
    }

    prevAz = pos.azDeg;
    prevEl = pos.elDegApparent;
  }

  return { hitBins, hitMinutes };
}

function buildOrderedSampleDatesAfter(currentDate: string): string[] {
  const year = Number(currentDate.slice(0, 4)) || 2026;
  const curMonth = Number(currentDate.slice(5, 7)) || 1;
  const curDay = Number(currentDate.slice(8, 10)) || 1;

  const dates: string[] = [];
  const sampleDays = [1, 11, 21];

  for (let mOffset = 0; mOffset < 12; mOffset++) {
    const absMonth = curMonth - 1 + mOffset;
    const y = year + Math.floor(absMonth / 12);
    const m = (absMonth % 12) + 1;
    const mm = String(m).padStart(2, '0');
    for (const d of sampleDays) {
      if (mOffset === 0 && d <= curDay) continue;
      dates.push(`${String(y).padStart(4, '0')}-${mm}-${String(d).padStart(2, '0')}`);
    }
  }
  // Also check earlier days of current month next year so full 365-day window is covered
  const nextY = String(year + 1).padStart(4, '0');
  const curMm = String(curMonth).padStart(2, '0');
  for (const d of sampleDays) {
    if (d <= curDay) {
      dates.push(`${nextY}-${curMm}-${String(d).padStart(2, '0')}`);
    }
  }

  return dates;
}

type SunTrajectorySample = {
  month: number;
  minuteOfDay: number;
  bin: number;
  elDegApparent: number;
};

type ClusterSlotBucket = {
  minuteOfDay: number;
  label: string;
  bins: Set<number>;
  hits: number;
};

function circularMinuteDiff(aMin: number, bMin: number): number {
  const d = Math.abs(((aMin - bMin) % 1440 + 1440) % 1440);
  return Math.min(d, 1440 - d);
}

/**
 * Clusters gap bins circularly on `[0, 359]` (wrapping 359 -> 0), merging across small
 * azimuth holes `<= MAX_AZ_CLUSTER_HOLE_DEG` (6°) and splitting at real breaks.
 */
export function clusterGapBinsByAzimuth(
  gaps: readonly UnnarrowedBinInfo[],
  maxHoleDeg = MAX_AZ_CLUSTER_HOLE_DEG,
): UnnarrowedBinInfo[][] {
  if (gaps.length === 0) return [];
  const sorted = [...gaps].sort((a, b) => a.azDeg - b.azDeg);
  const n = sorted.length;
  if (n === 1) return [sorted];

  let bestIdx = 0;
  let bestHole = -1;
  for (let i = 0; i < n; i++) {
    const nextIdx = (i + 1) % n;
    const delta =
      nextIdx === 0
        ? sorted[0]!.azDeg + 360 - sorted[i]!.azDeg
        : sorted[nextIdx]!.azDeg - sorted[i]!.azDeg;
    const hole = delta - 1;
    if (hole > bestHole) {
      bestHole = hole;
      bestIdx = i;
    }
  }

  if (bestHole <= maxHoleDeg) {
    return [sorted];
  }

  const clusters: UnnarrowedBinInfo[][] = [];
  const start = (bestIdx + 1) % n;
  let cur: UnnarrowedBinInfo[] = [sorted[start]!];
  for (let offset = 1; offset < n; offset++) {
    const prev = sorted[(start + offset - 1) % n]!;
    const next = sorted[(start + offset) % n]!;
    const delta = (next.azDeg - prev.azDeg + 360) % 360;
    const hole = delta - 1;
    if (hole <= maxHoleDeg) {
      cur.push(next);
    } else {
      clusters.push(cur);
      cur = [next];
    }
  }
  clusters.push(cur);
  return clusters;
}

function collectSampleTrajectory(
  spot: Spot,
  sampleDates: readonly string[],
  stepMin: number,
): SunTrajectorySample[] {
  const samples: SunTrajectorySample[] = [];
  const elevM = spot.elevM ?? 0;
  for (const dateStr of sampleDates) {
    const month = Number(dateStr.slice(5, 7));
    const startMs = findLocalDayStartMs(dateStr, spot.tz);
    for (let offsetMin = 0; offsetMin <= 25 * 60; offsetMin += stepMin) {
      const tMs = startMs + offsetMin * 60_000;
      const local = getLocalDateAndMinutes(tMs, spot.tz);
      if (local.date !== dateStr) {
        if (offsetMin > 0) break;
        continue;
      }
      const pos = sunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, elevM);
      if (pos.elDegApparent > 0) {
        samples.push({
          month,
          minuteOfDay: local.minuteOfDay,
          bin: azToBin(pos.azDeg),
          elDegApparent: pos.elDegApparent,
        });
      }
    }
  }
  return samples;
}

function splitContiguousMonthRuns(monthsInChronoOrder: readonly number[]): number[][] {
  if (monthsInChronoOrder.length === 0) return [];
  const runs: number[][] = [];
  let cur: number[] = [monthsInChronoOrder[0]!];
  for (let i = 1; i < monthsInChronoOrder.length; i++) {
    const prev = cur[cur.length - 1]!;
    const next = monthsInChronoOrder[i]!;
    if ((prev % 12) + 1 === next) {
      cur.push(next);
    } else {
      runs.push(cur);
      cur = [next];
    }
  }
  runs.push(cur);
  return runs;
}

function buildCanonicalYearDatesForMonths(
  months: readonly number[],
  year: number,
): string[] {
  const dates: string[] = [];
  for (const m of months) {
    const mm = String(m).padStart(2, '0');
    for (const d of [1, 11, 21]) {
      dates.push(`${String(year).padStart(4, '0')}-${mm}-${String(d).padStart(2, '0')}`);
    }
  }
  return dates;
}

function buildAdviceForCluster(
  clusterBins: readonly UnnarrowedBinInfo[],
  trajectory: readonly SunTrajectorySample[],
  sampleDates: readonly string[],
  spot: Spot,
  currentYear: number,
): {
  cluster: SeasonalAdviceCluster;
  totalHits: number;
  earliestSampleIdx: number;
} | null {
  const clusterMap = new Map<number, UnnarrowedBinInfo>();
  for (const b of clusterBins) {
    clusterMap.set(b.azDeg, b);
  }

  let clusterHits = trajectory.filter((s) => {
    const gap = clusterMap.get(s.bin);
    return gap !== undefined && s.elDegApparent > gap.loDeg && s.elDegApparent <= gap.hiDeg;
  });

  // Fallback to 1-min resolution only if a tiny bin was missed at 5-min steps
  if (clusterHits.length === 0) {
    const fineTrajectory = collectSampleTrajectory(spot, sampleDates, 1);
    clusterHits = fineTrajectory.filter((s) => {
      const gap = clusterMap.get(s.bin);
      return gap !== undefined && s.elDegApparent > gap.loDeg && s.elDegApparent <= gap.hiDeg;
    });
  }

  if (clusterHits.length === 0) {
    return null;
  }

  const monthOrder: number[] = [];
  const hitsByMonth = new Map<number, SunTrajectorySample[]>();
  for (const h of clusterHits) {
    if (!hitsByMonth.has(h.month)) {
      monthOrder.push(h.month);
      hitsByMonth.set(h.month, [h]);
    } else {
      hitsByMonth.get(h.month)!.push(h);
    }
  }

  // Intersect with currentYear samples for DST-boundary months (Mar/Nov) so advertised times hold across years
  const dstMonthsToCheck = monthOrder.filter(
    (m) =>
      (m === 3 || m === 11) &&
      sampleDates.some((d) => Number(d.slice(5, 7)) === m && Number(d.slice(0, 4)) !== currentYear),
  );
  const currentYearHitsByMonth = new Map<number, SunTrajectorySample[]>();
  if (dstMonthsToCheck.length > 0) {
    const cyDates = buildCanonicalYearDatesForMonths(dstMonthsToCheck, currentYear);
    const cyTraj = collectSampleTrajectory(spot, cyDates, 5);
    for (const s of cyTraj) {
      const gap = clusterMap.get(s.bin);
      if (gap !== undefined && s.elDegApparent > gap.loDeg && s.elDegApparent <= gap.hiDeg) {
        const list = currentYearHitsByMonth.get(s.month);
        if (list) list.push(s);
        else currentYearHitsByMonth.set(s.month, [s]);
      }
    }
  }

  const slotsByMonth = new Map<number, Map<number, ClusterSlotBucket>>();
  const allSlotMinutesSet = new Set<number>();

  const collectWholeHourSlots = (
    mHits: readonly SunTrajectorySample[],
    cyHits: readonly SunTrajectorySample[] | undefined,
    requireCy: boolean,
    marginMin: number,
    out: Map<number, ClusterSlotBucket>,
  ) => {
    for (let hr = 0; hr < 24; hr++) {
      const slotMin = hr * 60;
      const matched = mHits.filter((h) => circularMinuteDiff(h.minuteOfDay, slotMin) <= marginMin);
      const cyOk =
        !requireCy ||
        (cyHits !== undefined &&
          cyHits.some((h) => circularMinuteDiff(h.minuteOfDay, slotMin) <= marginMin));
      if (matched.length > 0 && cyOk) {
        out.set(slotMin, {
          minuteOfDay: slotMin,
          label: formatMinuteOfDay12Plain(slotMin),
          bins: new Set<number>(matched.map((h) => h.bin)),
          hits: matched.length,
        });
        allSlotMinutesSet.add(slotMin);
      }
    }
  };

  for (const month of monthOrder) {
    const mHits = hitsByMonth.get(month)!;
    const cyHits = currentYearHitsByMonth.get(month);
    const requireCy = dstMonthsToCheck.includes(month);
    const monthSlots = new Map<number, ClusterSlotBucket>();

    // Prefer <= 12 min margin (within +/-15 min verification window) for robust hour selection
    collectWholeHourSlots(mHits, cyHits, requireCy, 12, monthSlots);
    if (monthSlots.size === 0) {
      collectWholeHourSlots(mHits, cyHits, requireCy, 15, monthSlots);
    }

    // Fallback if a narrow bin is only hit strictly between whole hours (e.g. :20..:40)
    if (monthSlots.size === 0) {
      const sortedMins = mHits.map((h) => h.minuteOfDay).sort((a, b) => a - b);
      const medianMin = sortedMins[Math.floor(sortedMins.length / 2)]!;
      const matched = mHits.filter((h) => circularMinuteDiff(h.minuteOfDay, medianMin) <= 15);
      const bins = new Set<number>(matched.map((h) => h.bin));
      monthSlots.set(medianMin, {
        minuteOfDay: medianMin,
        label: formatMinuteOfDay12Plain(medianMin),
        bins,
        hits: matched.length,
      });
      allSlotMinutesSet.add(medianMin);
    }

    slotsByMonth.set(month, monthSlots);
  }

  const allSlots = Array.from(allSlotMinutesSet).sort((a, b) => a - b);
  const earliestMonth = monthOrder[0]!;

  type CandidateSelection = {
    months: number[];
    slots: number[];
    distinctBinMonths: number;
    totalHits: number;
    score: number;
  };

  const evaluateCandidate = (run: number[], slots: number[]): CandidateSelection => {
    let distinctBinMonths = 0;
    let totalHits = 0;
    for (const m of run) {
      const mSlots = slotsByMonth.get(m)!;
      const unionBins = new Set<number>();
      for (const s of slots) {
        const bucket = mSlots.get(s)!;
        totalHits += bucket.hits;
        for (const b of bucket.bins) unionBins.add(b);
      }
      distinctBinMonths += unionBins.size;
    }
    const coversEarliest = run[0] === earliestMonth;
    const earliestBonus = coversEarliest && run.length >= 2 ? 150 : coversEarliest ? 25 : 0;
    const score = distinctBinMonths * 100 + run.length * 20 + earliestBonus + totalHits;
    return {
      months: run,
      slots,
      distinctBinMonths,
      totalHits,
      score,
    };
  };

  let bestSingle: CandidateSelection | null = null;
  for (const s of allSlots) {
    const validMonths = monthOrder.filter((m) => slotsByMonth.get(m)!.has(s));
    for (const run of splitContiguousMonthRuns(validMonths)) {
      const cand = evaluateCandidate(run, [s]);
      if (!bestSingle || cand.score > bestSingle.score) {
        bestSingle = cand;
      }
    }
  }

  let bestOverall = bestSingle;
  if (bestSingle && allSlots.length >= 2) {
    for (let i = 0; i < allSlots.length; i++) {
      for (let j = i + 1; j < allSlots.length; j++) {
        const s1 = allSlots[i]!;
        const s2 = allSlots[j]!;
        if (circularMinuteDiff(s1, s2) < 120) continue;
        const jointMonths = monthOrder.filter(
          (m) => slotsByMonth.get(m)!.has(s1) && slotsByMonth.get(m)!.has(s2),
        );
        for (const run of splitContiguousMonthRuns(jointMonths)) {
          const cand = evaluateCandidate(run, [s1, s2]);
          const addsSubstantialBins =
            cand.distinctBinMonths >= Math.ceil(bestSingle.distinctBinMonths * 1.25) &&
            cand.distinctBinMonths >= bestSingle.distinctBinMonths + 2;
          if (addsSubstantialBins && cand.score > (bestOverall?.score ?? -1)) {
            bestOverall = cand;
          }
        }
      }
    }
  }

  if (!bestOverall || bestOverall.months.length === 0 || bestOverall.slots.length === 0) {
    return null;
  }

  const chosenSlots = [...bestOverall.slots].sort((a, b) => a - b);
  const chosenMonths = bestOverall.months;
  const firstMonth = chosenMonths[0]!;
  const firstMonthName = MONTH_NAMES[firstMonth - 1] ?? null;
  const earliestSampleIdx = sampleDates.findIndex(
    (d) => Number(d.slice(5, 7)) === firstMonth,
  );

  const advertisedPairs: Array<{ month: number; minuteOfDay: number; label: string }> = [];
  const times: string[] = [];
  for (const s of chosenSlots) {
    const label = formatMinuteOfDay12Plain(s);
    if (!times.includes(label)) times.push(label);
  }
  for (const m of chosenMonths) {
    for (const s of chosenSlots) {
      advertisedPairs.push({
        month: m,
        minuteOfDay: s,
        label: formatMinuteOfDay12Plain(s),
      });
    }
  }

  return {
    cluster: {
      azRangeDeg: [clusterBins[0]!.azDeg, clusterBins[clusterBins.length - 1]!.azDeg],
      bins: clusterBins.map((b) => b.azDeg),
      months: chosenMonths,
      times,
      firstMeasurableMonth: firstMonth,
      firstMeasurableMonthName: firstMonthName,
      advertisedPairs,
    },
    totalHits: clusterHits.length,
    earliestSampleIdx: earliestSampleIdx >= 0 ? earliestSampleIdx : 999,
  };
}

function formatClusterClausePlain(cluster: SeasonalAdviceCluster): string {
  const monthsStr = formatMonthsPlain(cluster.months, cluster.firstMeasurableMonth);
  const timesStr = formatTimeListPlain(cluster.times);
  return `around ${monthsStr}, about ${timesStr} (can be measured from ${cluster.firstMeasurableMonthName ?? 'a sunnier month'})`;
}

/**
 * Computes seasonally-possible photo advice strictly via `/src/engine` (`sunPosition`, `azToBin`).
 * Verifies whether `currentDate` can actually reach any `(bin, lo < el <= hi)` gap, clusters
 * today-unreachable gaps by azimuth, and computes joint `(month, time)` pairs per cluster so
 * no impossible month/time combination can ever be emitted.
 */
export function computeSeasonalPhotoAdvice(
  spot: Spot,
  uncertainBins: readonly UnnarrowedBinInfo[],
  currentDate?: string,
): SeasonalPhotoAdvice {
  const resolvedCurrentDate = currentDate ?? getTodayCalendarDateInTz(spot.tz);
  if (uncertainBins.length === 0) {
    return {
      currentDate: resolvedCurrentDate,
      hasGaps: false,
      canMeasureToday: false,
      todayTimes: [],
      hasUnreachableTodayGaps: false,
      unreachableMonths: [],
      unreachableTimes: [],
      firstMeasurableMonth: null,
      firstMeasurableMonthName: null,
      clusters: [],
      adviceText: '',
    };
  }

  const allGapMap = new Map<number, UnnarrowedBinInfo>();
  for (const b of uncertainBins) {
    allGapMap.set(b.azDeg, b);
  }

  const todayHits = collectDayGapHits(spot, resolvedCurrentDate, allGapMap, 4);
  const canMeasureToday = todayHits.hitBins.size > 0;
  const todayTimes = canMeasureToday
    ? pickRepresentativeTimesFromMinutes(todayHits.hitMinutes, 2)
    : [];

  const unreachableGaps: UnnarrowedBinInfo[] = [];
  for (const b of uncertainBins) {
    if (!todayHits.hitBins.has(b.azDeg)) {
      unreachableGaps.push(b);
    }
  }
  const hasUnreachableTodayGaps = unreachableGaps.length > 0;

  let clusters: SeasonalAdviceCluster[] = [];

  if (hasUnreachableTodayGaps) {
    const sampleDates = buildOrderedSampleDatesAfter(resolvedCurrentDate);
    const trajectory = collectSampleTrajectory(spot, sampleDates, 5);
    const azClusters = clusterGapBinsByAzimuth(unreachableGaps, MAX_AZ_CLUSTER_HOLE_DEG);

    const currentYear = Number(resolvedCurrentDate.slice(0, 4)) || 2026;
    const evaluated = azClusters
      .map((bins) => buildAdviceForCluster(bins, trajectory, sampleDates, spot, currentYear))
      .filter((x): x is NonNullable<typeof x> => x !== null);

    // Rank by uncertain sun-path hits then bin count, keep at most 2, then order deterministically
    const topTwo = [...evaluated]
      .sort(
        (a, b) =>
          b.totalHits - a.totalHits ||
          b.cluster.bins.length - a.cluster.bins.length ||
          a.earliestSampleIdx - b.earliestSampleIdx ||
          a.cluster.azRangeDeg[0] - b.cluster.azRangeDeg[0],
      )
      .slice(0, 2)
      .sort(
        (a, b) =>
          a.earliestSampleIdx - b.earliestSampleIdx ||
          a.cluster.azRangeDeg[0] - b.cluster.azRangeDeg[0],
      );

    clusters = topTwo.map((x) => x.cluster);
  }

  const primary = clusters[0];
  const unreachableMonths = primary?.months ?? [];
  const unreachableTimes = primary?.times ?? [];
  const firstMeasurableMonth = primary?.firstMeasurableMonth ?? null;
  const firstMeasurableMonthName = primary?.firstMeasurableMonthName ?? null;

  let adviceText: string;
  if (canMeasureToday) {
    const todayPhrase = `Add a photo taken around ${formatTimeListPlain(todayTimes)} today.`;
    if (hasUnreachableTodayGaps && clusters.length > 0) {
      const clauses = clusters.map((c) => formatClusterClausePlain(c));
      const unreachablePart =
        clauses.length === 1
          ? `For other sun directions, add a photo from your album taken ${clauses[0]!}.`
          : `For other sun directions, add a photo from your album taken ${clauses[0]!}, or one taken ${clauses[1]!}.`;
      adviceText = `${todayPhrase} ${unreachablePart}`;
    } else {
      adviceText = todayPhrase;
    }
  } else if (clusters.length > 0) {
    const clauses = clusters.map((c) => formatClusterClausePlain(c));
    adviceText =
      clauses.length === 1
        ? `Add a photo from your album taken ${clauses[0]!}.`
        : `Add a photo from your album taken ${clauses[0]!}, or one taken ${clauses[1]!}.`;
  } else {
    adviceText =
      'Add a photo from your album taken when the sun is higher in the sky.';
  }

  return {
    currentDate: resolvedCurrentDate,
    hasGaps: true,
    canMeasureToday,
    todayTimes,
    hasUnreachableTodayGaps,
    unreachableMonths,
    unreachableTimes,
    firstMeasurableMonth,
    firstMeasurableMonthName,
    clusters,
    adviceText,
  };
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
    currentDate?: string;
  } = {},
): HorizonCoverageReport {
  const year = new Date().getUTCFullYear();
  const fromDate = options.fromDate ?? `${year}-05-01`;
  const toDate = options.toDate ?? `${year}-09-30`;
  const maxWidth = options.maxBinWidthDeg ?? DEFAULT_MAX_BIN_WIDTH_DEG;
  const stepMin = options.stepMin ?? 15;
  const currentDate = options.currentDate ?? getTodayCalendarDateInTz(spot.tz);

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
        const hr = getLocalDateAndMinutes(t, spot.tz).hour;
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

  const seasonalAdvice = computeSeasonalPhotoAdvice(
    spot,
    unnarrowedBins,
    currentDate,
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
    crossedBins: Array.from(crossedBins).sort((a, b) => a - b),
    suggestedWindowsPlain,
    seasonalAdvice,
  };
}

/**
 * Identifies the uncertain azimuth intervals `(azDeg, loDeg, hiDeg)` that actually cause
 * `lo < el <= hi` uncertainty on a specific single calendar date (`representativeDate`).
 */
export function collectUncertainBinsForDate(
  spot: Spot,
  mask: HorizonMask,
  dateStr: string,
  minWidthDeg = 0.01,
): UnnarrowedBinInfo[] {
  const startMs = findLocalDayStartMs(dateStr, spot.tz);
  const elevM = spot.elevM ?? 0;
  const found = new Map<number, UnnarrowedBinInfo>();

  for (let offsetMin = 0; offsetMin <= 25 * 60; offsetMin += 5) {
    const tMs = startMs + offsetMin * 60_000;
    const local = getLocalDateAndMinutes(tMs, spot.tz);
    if (local.date !== dateStr) {
      if (offsetMin > 0) break;
      continue;
    }
    const pos = sunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, elevM);
    if (pos.elDegApparent <= 0) continue;
    const bin = azToBin(pos.azDeg);
    const loDeg = mask.lo[bin]!;
    const hiDeg = mask.hi[bin]!;
    const widthDeg = hiDeg - loDeg;
    if (
      widthDeg > minWidthDeg &&
      pos.elDegApparent > loDeg &&
      pos.elDegApparent <= hiDeg &&
      !found.has(bin)
    ) {
      found.set(bin, { azDeg: bin, loDeg, hiDeg, widthDeg });
    }
  }

  return Array.from(found.values()).sort((a, b) => a.azDeg - b.azDeg);
}
