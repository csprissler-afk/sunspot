import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type OccluderKind,
  type Spot,
} from '@contracts/types';
import { validateHorizonMask } from '@src/engine';
import type { LidarPriorInput, ParsedLidarPrior } from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickFiniteNumber(...candidates: unknown[]): number | undefined {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

function pickNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function cloneAndValidateMask(
  rawMask: unknown,
  label: string,
  expectedLeaf?: 'on' | 'off',
  fallbackSpotId = 'lidar-spot',
): HorizonMask {
  if (!isRecord(rawMask)) {
    throw new Error(`Invalid ${label}: expected a HorizonMask object.`);
  }
  const rawLeaf = rawMask.leaf;
  let leaf: 'on' | 'off';
  if (rawLeaf === 'on' || rawLeaf === 'off') {
    if (expectedLeaf && rawLeaf !== expectedLeaf) {
      throw new Error(
        `Invalid ${label}.leaf="${rawLeaf}"; expected "${expectedLeaf}".`,
      );
    }
    leaf = rawLeaf;
  } else if (rawLeaf === undefined && !expectedLeaf) {
    leaf = 'on';
  } else if (rawLeaf === undefined && expectedLeaf) {
    leaf = expectedLeaf;
  } else {
    throw new Error(
      `Invalid ${label}.leaf=${String(rawLeaf)}; expected "on" or "off".`,
    );
  }

  if (rawMask.binDeg !== 1) {
    throw new Error(
      `Invalid ${label}.binDeg=${String(rawMask.binDeg)}; expected 1.`,
    );
  }
  if (!Array.isArray(rawMask.lo) || !Array.isArray(rawMask.hi)) {
    throw new Error(`Invalid ${label}: lo and hi must be 360-element arrays.`);
  }
  if (
    rawMask.lo.length !== HORIZON_MASK_BINS ||
    rawMask.hi.length !== HORIZON_MASK_BINS
  ) {
    throw new Error(
      `Invalid ${label}: expected ${HORIZON_MASK_BINS} bins, got lo=${rawMask.lo.length}, hi=${rawMask.hi.length}.`,
    );
  }

  const spotId =
    typeof rawMask.spotId === 'string' && rawMask.spotId.trim().length > 0
      ? rawMask.spotId
      : fallbackSpotId;

  const mask: HorizonMask = {
    spotId,
    leaf,
    binDeg: 1,
    lo: rawMask.lo.map((v) => Number(v)),
    hi: rawMask.hi.map((v) => Number(v)),
  };

  if (rawMask.occluder !== undefined) {
    if (!Array.isArray(rawMask.occluder)) {
      throw new Error(`Invalid ${label}.occluder: expected an array.`);
    }
    mask.occluder = rawMask.occluder.map((v) => v as OccluderKind);
  }

  if (rawMask.terrainElDeg !== undefined) {
    if (!Array.isArray(rawMask.terrainElDeg)) {
      throw new Error(`Invalid ${label}.terrainElDeg: expected an array.`);
    }
    mask.terrainElDeg = rawMask.terrainElDeg.map((v) =>
      typeof v === 'number' ? v : Number.NaN,
    );
  }

  validateHorizonMask(mask);
  return mask;
}

/**
 * Validates and parses a precomputed snapped-spot lidar JSON prior
 * (supporting `geodata`'s `StoredSpotMaskReport`, `SurfaceAnalysisResult`, or compact mask priors).
 * Never auto-fetches from raw phone GPS; intended strictly for explicit user import.
 */
export function parseLidarPriorJson(raw: unknown): ParsedLidarPrior {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Invalid lidar prior JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!isRecord(parsed)) {
    throw new Error('Invalid lidar prior: expected a JSON object.');
  }

  const spotId = pickNonEmptyString(parsed.spotId);
  const spotLabel = pickNonEmptyString(parsed.spotLabel);
  const tz = pickNonEmptyString(parsed.tz);

  const fallbackId = spotId ?? 'lidar-spot';

  const leafOnMask =
    parsed.leafOnMask !== undefined
      ? cloneAndValidateMask(parsed.leafOnMask, 'leafOnMask', 'on', fallbackId)
      : undefined;
  const leafOffMask =
    parsed.leafOffMask !== undefined
      ? cloneAndValidateMask(parsed.leafOffMask, 'leafOffMask', 'off', fallbackId)
      : undefined;
  const combinedMask =
    parsed.combinedMask !== undefined
      ? cloneAndValidateMask(
          parsed.combinedMask,
          'combinedMask',
          undefined,
          fallbackId,
        )
      : undefined;

  if (!leafOnMask && !leafOffMask && !combinedMask) {
    throw new Error(
      'Invalid lidar prior: must include at least one of leafOnMask, leafOffMask, or combinedMask.',
    );
  }

  const elevM = pickFiniteNumber(
    parsed.spotElevM,
    parsed.spotGroundElevM,
    parsed.elevM,
  );

  const tiltSource = isRecord(parsed.localTilt) ? parsed.localTilt : parsed;
  const rawSlope = tiltSource.slopeDeg;
  let slopeDeg: number | undefined;
  if (rawSlope !== undefined && rawSlope !== null) {
    if (typeof rawSlope !== 'number' || !Number.isFinite(rawSlope)) {
      slopeDeg = undefined;
    } else if (rawSlope < 0 || rawSlope > 90) {
      throw new Error(
        `Invalid lidar prior slopeDeg=${String(rawSlope)}; expected finite number in [0, 90].`,
      );
    } else {
      slopeDeg = rawSlope;
    }
  }

  // Condition (4): omit aspectDeg if missing or non-finite (never default to 0° north-facing).
  const rawAspect = tiltSource.aspectDeg;
  const aspectDeg =
    typeof rawAspect === 'number' && Number.isFinite(rawAspect)
      ? rawAspect
      : undefined;

  const firstObsDataset =
    Array.isArray(parsed.observations) && isRecord(parsed.observations[0]) && isRecord(parsed.observations[0].source)
      ? parsed.observations[0].source.dataset
      : undefined;
  const assumptionsDataset = isRecord(parsed.assumptions)
    ? parsed.assumptions.datasetId
    : undefined;

  const datasetLabel =
    pickNonEmptyString(
      parsed.dataset,
      parsed.datasetLabel,
      assumptionsDataset,
      firstObsDataset,
      spotLabel,
    ) ?? 'Precomputed lidar prior';

  const result: ParsedLidarPrior = {
    datasetLabel,
    ...(spotId !== undefined ? { spotId } : {}),
    ...(spotLabel !== undefined ? { spotLabel } : {}),
    ...(tz !== undefined ? { tz } : {}),
    ...(elevM !== undefined ? { elevM } : {}),
    ...(slopeDeg !== undefined ? { slopeDeg } : {}),
    ...(aspectDeg !== undefined ? { aspectDeg } : {}),
    ...(leafOnMask !== undefined ? { leafOnMask } : {}),
    ...(leafOffMask !== undefined ? { leafOffMask } : {}),
    ...(combinedMask !== undefined ? { combinedMask } : {}),
  };

  return result;
}

/** Converts a `ParsedLidarPrior` into `ApplyObservationsOptions['lidarPrior']`. */
export function toLidarPriorInput(prior: ParsedLidarPrior): LidarPriorInput {
  return {
    leafOnMask: prior.leafOnMask,
    leafOffMask: prior.leafOffMask,
    combinedMask: prior.combinedMask,
    datasetLabel: prior.datasetLabel,
  };
}

/**
 * Propagates `elevM`, `slopeDeg`, and `aspectDeg` from a validated lidar prior onto `Spot`.
 * Strictly omits `aspectDeg` if non-finite (Condition 4).
 */
export function applyLidarPriorToSpot(
  spot: Spot,
  prior?: ParsedLidarPrior,
): Spot {
  if (!prior) return spot;

  const next: Spot = {
    id: spot.id,
    lat: spot.lat,
    lon: spot.lon,
    tz: spot.tz,
    heightAboveGroundM: spot.heightAboveGroundM,
  };

  const elevM =
    prior.elevM !== undefined && Number.isFinite(prior.elevM)
      ? prior.elevM
      : spot.elevM;
  if (elevM !== undefined && Number.isFinite(elevM)) {
    next.elevM = elevM;
  }

  if (prior.slopeDeg !== undefined && Number.isFinite(prior.slopeDeg)) {
    next.slopeDeg = prior.slopeDeg;
  }

  // Strictly omit aspectDeg if non-finite or absent on the prior
  if (prior.aspectDeg !== undefined && Number.isFinite(prior.aspectDeg)) {
    next.aspectDeg = prior.aspectDeg;
  }

  return next;
}
