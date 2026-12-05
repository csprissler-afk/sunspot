import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type LeafState,
  type OccluderKind,
} from '../../contracts/types';

const DEG2RAD = Math.PI / 180;

export const DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE = 0.40;
export const DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE = 0.50;

export type EffectiveSvfOptions = {
  leafOffDiffuseTransmittance?: number;
};

/**
 * Resolves and validates a unit-interval parameter (`[0, 1]`), falling back to `defaultValue`
 * when `value === undefined`.
 */
export function resolveUnitFraction(
  name: string,
  value: number | undefined,
  defaultValue: number,
): number {
  const resolved = value === undefined ? defaultValue : value;
  if (
    typeof resolved !== 'number' ||
    !Number.isFinite(resolved) ||
    resolved < 0 ||
    resolved > 1
  ) {
    throw new Error(
      `Invalid ${name}=${String(resolved)}; expected finite number in [0, 1].`,
    );
  }
  return resolved;
}

function isValidOccluderKind(value: unknown): value is OccluderKind {
  return (
    value === 'terrain' ||
    value === 'vegetation' ||
    value === 'bare_all_year' ||
    value === 'structure' ||
    value === 'unknown'
  );
}

/**
 * Validates that a `HorizonMask` has 360 valid `[lo, hi]` elevation bins in degrees,
 * plus optional 360-element `occluder` and `terrainElDeg` arrays when present.
 */
export function validateHorizonMask(mask: HorizonMask): void {
  if (mask.binDeg !== 1) {
    throw new Error(`Unsupported horizon mask binDeg=${String(mask.binDeg)}; expected 1.`);
  }
  if (mask.lo.length !== HORIZON_MASK_BINS || mask.hi.length !== HORIZON_MASK_BINS) {
    throw new Error(
      `HorizonMask must have ${HORIZON_MASK_BINS} bins; got lo=${mask.lo.length}, hi=${mask.hi.length}.`,
    );
  }
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    const lo = mask.lo[i];
    const hi = mask.hi[i];
    if (
      lo === undefined ||
      hi === undefined ||
      !Number.isFinite(lo) ||
      !Number.isFinite(hi) ||
      lo < -90 ||
      hi > 90 ||
      lo > hi
    ) {
      throw new Error(
        `Invalid HorizonMask bin ${i}: [${String(lo)}, ${String(hi)}] (expected finite -90 <= lo <= hi <= 90).`,
      );
    }
  }

  if (mask.occluder !== undefined) {
    if (!Array.isArray(mask.occluder) || mask.occluder.length !== HORIZON_MASK_BINS) {
      throw new Error(
        `HorizonMask.occluder must have ${HORIZON_MASK_BINS} bins; got ${Array.isArray(mask.occluder) ? mask.occluder.length : typeof mask.occluder}.`,
      );
    }
    for (let i = 0; i < HORIZON_MASK_BINS; i++) {
      const occluder = mask.occluder[i];
      if (!isValidOccluderKind(occluder)) {
        throw new Error(
          `Invalid HorizonMask.occluder[${i}]=${String(occluder)}; expected 'terrain' | 'vegetation' | 'bare_all_year' | 'structure' | 'unknown'.`,
        );
      }
    }
  }

  if (mask.terrainElDeg !== undefined) {
    if (!Array.isArray(mask.terrainElDeg) || mask.terrainElDeg.length !== HORIZON_MASK_BINS) {
      throw new Error(
        `HorizonMask.terrainElDeg must have ${HORIZON_MASK_BINS} bins; got ${Array.isArray(mask.terrainElDeg) ? mask.terrainElDeg.length : typeof mask.terrainElDeg}.`,
      );
    }
    for (let i = 0; i < HORIZON_MASK_BINS; i++) {
      const terrainEl = mask.terrainElDeg[i];
      if (
        typeof terrainEl !== 'number' ||
        !Number.isFinite(terrainEl) ||
        terrainEl < -90 ||
        terrainEl > 90
      ) {
        throw new Error(
          `Invalid HorizonMask.terrainElDeg[${i}]=${String(terrainEl)}; expected finite number in [-90, 90].`,
        );
      }
    }
  }
}

/**
 * Returns `true` when an obstructed bin's occluder permits partial bare-branch
 * transmission under `leaf`:
 * - `'bare_all_year'` (standing dead trees) transmits in both `'on'` and `'off'`
 * - `'vegetation'` transmits in `'off'` only
 * - `'terrain'`, `'structure'`, `'unknown'`, or `undefined` remain strictly opaque (`τ = 0`).
 */
export function isTransmittingOccluder(
  occluder: OccluderKind | undefined,
  leaf: LeafState,
): boolean {
  if (occluder === 'bare_all_year') return true;
  if (occluder === 'vegetation') return leaf === 'off';
  return false;
}

/**
 * Returns `true` if `mask.occluder` is present and at least one azimuth bin
 * transmits under `mask.leaf` (`'bare_all_year'` year-round, or `'vegetation'` when `'off'`).
 */
export function hasTransmittingOccluder(mask: HorizonMask): boolean {
  const occluder = mask.occluder;
  if (!occluder) return false;
  for (let i = 0; i < occluder.length; i++) {
    if (isTransmittingOccluder(occluder[i], mask.leaf)) return true;
  }
  return false;
}

/**
 * Returns `true` if `mask.occluder` is present and marks at least one azimuth bin as `'vegetation'`.
 */
export function hasVegetationOccluder(mask: HorizonMask): boolean {
  const occluder = mask.occluder;
  if (!occluder) return false;
  for (let i = 0; i < occluder.length; i++) {
    if (occluder[i] === 'vegetation') return true;
  }
  return false;
}

/**
 * Maps an azimuth in degrees (0 = north, clockwise) to the nearest 1° mask bin [0, 359].
 * Wraps values near 360° (e.g. 359.7° or 360.0°) cleanly into bin 0.
 */
export function azToBin(azDeg: number): number {
  const rounded = Math.round(azDeg);
  const bin = ((rounded % HORIZON_MASK_BINS) + HORIZON_MASK_BINS) % HORIZON_MASK_BINS;
  return bin === 0 ? 0 : bin;
}

/**
 * Tri-state direct-sun classification at a single azimuth bin:
 * - `false` if sun is at/below mathematical horizon (`el <= 0`) or `el <= lo`
 * - `true`  if `el > hi` (and `el > 0`)
 * - `null`  if `lo < el <= hi` (uncertain mask interval)
 */
export function classifyLit(
  elDegApparent: number,
  loDeg: number,
  hiDeg: number,
): boolean | null {
  if (elDegApparent <= 0 || elDegApparent <= loDeg) {
    return false;
  }
  if (elDegApparent > hiDeg) {
    return true;
  }
  return null;
}

function computeOpaqueSvf(mask: HorizonMask): number {
  let sum = 0;
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    const lo = mask.lo[i]!;
    const hi = mask.hi[i]!;
    const midDeg = Math.max(0, 0.5 * (lo + hi));
    const c = Math.cos(midDeg * DEG2RAD);
    sum += c * c;
  }
  return sum / HORIZON_MASK_BINS;
}

/**
 * Isotropic sky-view factor: `(1 / 360) * Σ cos²(maskDeg)` over bins 0..359.
 *
 * When a bin carries an uncertain interval `[lo, hi]`, evaluates at the midpoint
 * elevation `0.5 * (lo + hi)` (clamped ≥ 0° since the sky hemisphere starts at 0°).
 * Exact match to `(1 / 360) * Σ cos²(maskDeg)` whenever `lo === hi`.
 */
export function svf(mask: HorizonMask): number {
  validateHorizonMask(mask);
  return computeOpaqueSvf(mask);
}

/**
 * Effective isotropic sky-view factor accounting for partial diffuse sky transmission
 * through bare-branch canopies above `terrainElDeg`:
 * - `'vegetation'` when `mask.leaf === 'off'`
 * - `'bare_all_year'` in both `mask.leaf === 'on'` and `mask.leaf === 'off'`
 *
 * Non-transmitting occluders (`'terrain'`, `'structure'`, `'unknown'`, and `'vegetation'`
 * when `mask.leaf === 'on'`) remain strictly opaque. Identical to `svf(mask)` when no
 * transmitting bins are active or `leafOffDiffuseTransmittance === 0`.
 */
export function effectiveSvf(
  mask: HorizonMask,
  options?: EffectiveSvfOptions,
): number {
  validateHorizonMask(mask);
  const tauDiffuse = resolveUnitFraction(
    'leafOffDiffuseTransmittance',
    options?.leafOffDiffuseTransmittance,
    DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  );

  const occluder = mask.occluder;
  if (!occluder || tauDiffuse === 0 || !hasTransmittingOccluder(mask)) {
    return computeOpaqueSvf(mask);
  }

  const terrainElArr = mask.terrainElDeg;
  let sum = 0;
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    const lo = mask.lo[i]!;
    const hi = mask.hi[i]!;
    const midMask = Math.max(0, 0.5 * (lo + hi));
    const cosMask = Math.cos(midMask * DEG2RAD);
    const cosMask2 = cosMask * cosMask;
    if (isTransmittingOccluder(occluder[i], mask.leaf)) {
      const terrainEl = Math.max(0, Math.min(midMask, terrainElArr?.[i] ?? 0));
      const cosTerrain = Math.cos(terrainEl * DEG2RAD);
      const cosTerrain2 = cosTerrain * cosTerrain;
      sum += cosMask2 + tauDiffuse * (cosTerrain2 - cosMask2);
    } else {
      sum += cosMask2;
    }
  }
  return sum / HORIZON_MASK_BINS;
}
