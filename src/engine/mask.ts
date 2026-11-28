import { HORIZON_MASK_BINS, type HorizonMask } from '../../contracts/types';

const DEG2RAD = Math.PI / 180;

/**
 * Validates that a `HorizonMask` has 360 valid `[lo, hi]` elevation bins in degrees.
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

/**
 * Isotropic sky-view factor: `(1 / 360) * Σ cos²(maskDeg)` over bins 0..359.
 *
 * When a bin carries an uncertain interval `[lo, hi]`, evaluates at the midpoint
 * elevation `0.5 * (lo + hi)` (clamped ≥ 0° since the sky hemisphere starts at 0°).
 * Exact match to `(1 / 360) * Σ cos²(maskDeg)` whenever `lo === hi`.
 */
export function svf(mask: HorizonMask): number {
  validateHorizonMask(mask);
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
