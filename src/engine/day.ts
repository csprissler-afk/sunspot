import type {
  DayResult,
  HorizonMask,
  Spot,
  SunCategory,
} from '../../contracts/types';
import {
  createClearSkyDayConstants,
  ineichenFromElevation,
} from './clearsky';
import {
  azToBin,
  classifyLit,
  DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
  DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  effectiveSvf,
  isTransmittingOccluder,
  resolveUnitFraction,
  svf,
  validateHorizonMask,
} from './mask';
import {
  computeGeocentricEphemeris,
  createSiteTrigCache,
  interpolateEphemeris,
  topocentricFromEphemeris,
  validateSiteCoords,
  type GeocentricEphemeris,
  type SiteTrigCache,
} from './spa';
import { buildLocalDaySchedule, formatScheduleTime } from './tz';

const DEG2RAD = Math.PI / 180;
const MS_PER_MIN = 60_000;
const KNOT_MIN = 15;
const NIGHT_SKIP_EL_DEG = -2;
const DLI_MOL_PER_KWH = 7.2; // 2.0 µmol/s PAR per W/m² * 3.6e6 J/kWh * 1e-6 mol/µmol

export const DEFAULT_GROUND_ALBEDO = 0;

export type EvaluateDayOptions = {
  leafOffBeamTransmittance?: number;
  leafOffDiffuseTransmittance?: number;
  groundAlbedo?: number;
};

function classifySingleDayHours(hours: number): Exclude<SunCategory, 'uncertain'> {
  if (hours >= 6) return 'full sun';
  if (hours >= 3) return 'part sun';
  return 'shade';
}

export function classifySunRange(directSunH: [number, number]): SunCategory {
  const minCat = classifySingleDayHours(directSunH[0]);
  const maxCat = classifySingleDayHours(directSunH[1]);
  return minCat === maxCat ? minCat : 'uncertain';
}

/**
 * Computes direct-beam cosine of incidence angle `max(0, cos(theta_i))` on a tilted
 * plane with slope `slopeDeg` ∈ [0, 90] and downhill normal azimuth `aspectDeg`
 * (0 = N, 90 = E, 180 = S, 270 = W). Returns `0` when `sunElDeg <= 0`.
 */
export function tiltedBeamCosIncidence(
  sunElDeg: number,
  sunAzDeg: number,
  slopeDeg: number,
  aspectDeg: number,
): number {
  if (!Number.isFinite(slopeDeg) || slopeDeg < 0 || slopeDeg > 90) {
    throw new Error(
      `Invalid slopeDeg=${String(slopeDeg)}; expected finite number in [0, 90].`,
    );
  }
  if (!Number.isFinite(aspectDeg)) {
    throw new Error(
      `Invalid aspectDeg=${String(aspectDeg)}; expected finite number.`,
    );
  }
  if (!Number.isFinite(sunElDeg) || !Number.isFinite(sunAzDeg)) {
    throw new Error('Invalid sunElDeg or sunAzDeg; expected finite numbers.');
  }
  if (sunElDeg <= 0) {
    return 0;
  }
  const el = sunElDeg * DEG2RAD;
  if (slopeDeg === 0) {
    return Math.max(0, Math.sin(el));
  }
  const beta = slopeDeg * DEG2RAD;
  const az = sunAzDeg * DEG2RAD;
  const aspect = aspectDeg * DEG2RAD;
  const cosThetaI =
    Math.sin(el) * Math.cos(beta) +
    Math.cos(el) * Math.sin(beta) * Math.cos(az - aspect);
  return Math.max(0, cosThetaI);
}

function resolveSiteTilt(spot: Spot): {
  effectiveSlopeDeg: number;
  effectiveAspectDeg: number;
} {
  const rawSlope = spot.slopeDeg;
  const rawAspect = spot.aspectDeg;
  const hasFiniteAspect = typeof rawAspect === 'number' && Number.isFinite(rawAspect);
  if (!hasFiniteAspect || rawSlope === undefined) {
    // Missing/non-finite aspectDeg MUST treat the spot as flat (never default to 0° north-facing).
    return { effectiveSlopeDeg: 0, effectiveAspectDeg: 0 };
  }
  if (
    typeof rawSlope !== 'number' ||
    !Number.isFinite(rawSlope) ||
    rawSlope < 0 ||
    rawSlope > 90
  ) {
    throw new Error(
      `Invalid spot.slopeDeg=${String(rawSlope)}; expected finite number in [0, 90].`,
    );
  }
  return {
    effectiveSlopeDeg: rawSlope,
    effectiveAspectDeg: rawAspect,
  };
}

export type PreparedSiteMask = {
  spot: Spot;
  elevM: number;
  mask: HorizonMask;
  siteCache: SiteTrigCache;
  siteSvf: number;
  effectiveSiteSvf: number;
  effectiveSlopeDeg: number;
  effectiveAspectDeg: number;
  skyDiffuseTiltFactor: number;
  groundReflectedTiltFactor: number;
  leafOffBeamTransmittance: number;
  leafOffDiffuseTransmittance: number;
  groundAlbedo: number;
};

export function prepareSiteMask(
  spot: Spot,
  mask: HorizonMask,
  options?: EvaluateDayOptions,
): PreparedSiteMask {
  const elevM = spot.elevM ?? 0;
  validateSiteCoords(spot.lat, spot.lon, elevM);
  validateHorizonMask(mask);

  const leafOffBeamTransmittance = resolveUnitFraction(
    'leafOffBeamTransmittance',
    options?.leafOffBeamTransmittance,
    DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
  );
  const leafOffDiffuseTransmittance = resolveUnitFraction(
    'leafOffDiffuseTransmittance',
    options?.leafOffDiffuseTransmittance,
    DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  );
  const groundAlbedo = resolveUnitFraction(
    'groundAlbedo',
    options?.groundAlbedo,
    DEFAULT_GROUND_ALBEDO,
  );

  const { effectiveSlopeDeg, effectiveAspectDeg } = resolveSiteTilt(spot);
  const cosBeta = effectiveSlopeDeg > 0 ? Math.cos(effectiveSlopeDeg * DEG2RAD) : 1;

  return {
    spot,
    elevM,
    mask,
    siteCache: createSiteTrigCache(spot.lat, elevM),
    siteSvf: svf(mask),
    effectiveSiteSvf: effectiveSvf(mask, { leafOffDiffuseTransmittance }),
    effectiveSlopeDeg,
    effectiveAspectDeg,
    skyDiffuseTiltFactor: 0.5 * (1 + cosBeta),
    groundReflectedTiltFactor: 0.5 * (1 - cosBeta),
    leafOffBeamTransmittance,
    leafOffDiffuseTransmittance,
    groundAlbedo,
  };
}

/**
 * Internal fast-path evaluation sharing precomputed site trig cache & SVF across
 * multi-day season runs.
 */
export function evaluateDayPrepared(
  date: string,
  prepared: PreparedSiteMask,
  directSunOnly = false,
): DayResult {
  const {
    spot,
    elevM,
    mask,
    siteCache,
    effectiveSiteSvf,
    effectiveSlopeDeg,
    effectiveAspectDeg,
    skyDiffuseTiltFactor,
    groundReflectedTiltFactor,
    leafOffBeamTransmittance,
    groundAlbedo,
  } = prepared;
  const schedule = buildLocalDaySchedule(date, spot.tz);
  const { startMs, minuteCount } = schedule;

  const middayMs = startMs + Math.floor(minuteCount / 2) * MS_PER_MIN;
  const dayConstants = directSunOnly ? null : createClearSkyDayConstants(middayMs, elevM);

  // Precompute geocentric ephemeris at 15-min knots across the local day.
  const numIntervals = Math.ceil(minuteCount / KNOT_MIN);
  const knotSteps: number[] = new Array(numIntervals + 1);
  const knotEph: GeocentricEphemeris[] = new Array(numIntervals + 1);
  const knotEl: number[] = new Array(numIntervals + 1);

  for (let j = 0; j <= numIntervals; j++) {
    const step = Math.min(j * KNOT_MIN, minuteCount);
    const tMs = startMs + step * MS_PER_MIN;
    const eph = computeGeocentricEphemeris(tMs);
    const pos = topocentricFromEphemeris(eph, tMs, spot.lon, siteCache);
    knotSteps[j] = step;
    knotEph[j] = eph;
    knotEl[j] = pos.elDegApparent;
  }

  let litTrueCount = 0;
  let litPossibleCount = 0;
  let sumWM2 = 0;
  let peakWM2 = 0;
  let peakStep = 0;
  let activeStartStep: number | null = null;

  const intervals: { start: string; end: string }[] = [];
  const series: { t: string; wM2: number; lit: boolean | null }[] = [];

  for (let j = 0; j < numIntervals; j++) {
    const kStart = knotSteps[j]!;
    const kEnd = knotSteps[j + 1]!;
    const span = kEnd - kStart;
    if (span <= 0) continue;

    // Fast skip when sun stays strictly below -2° across the entire 15-min segment.
    if (knotEl[j]! < NIGHT_SKIP_EL_DEG && knotEl[j + 1]! < NIGHT_SKIP_EL_DEG) {
      if (activeStartStep !== null) {
        intervals.push({
          start: formatScheduleTime(schedule, activeStartStep),
          end: formatScheduleTime(schedule, kStart),
        });
        activeStartStep = null;
      }
      if (!directSunOnly) {
        for (let k = kStart; k < kEnd; k++) {
          if (k % 5 === 0) {
            series.push({
              t: formatScheduleTime(schedule, k),
              wM2: 0,
              lit: false,
            });
          }
        }
      }
      continue;
    }

    const eph0 = knotEph[j]!;
    const eph1 = knotEph[j + 1]!;

    for (let k = kStart; k < kEnd; k++) {
      const frac = (k - kStart) / span;
      const eph = frac === 0 ? eph0 : interpolateEphemeris(eph0, eph1, frac);
      const tMs = startMs + k * MS_PER_MIN;
      const { azDeg, elDegApparent } = topocentricFromEphemeris(
        eph,
        tMs,
        spot.lon,
        siteCache,
      );

      const bin = azToBin(azDeg);
      const loDeg = mask.lo[bin]!;
      const hiDeg = mask.hi[bin]!;
      const lit = classifyLit(elDegApparent, loDeg, hiDeg);

      if (lit === true) {
        litTrueCount++;
        litPossibleCount++;
        if (activeStartStep === null) {
          activeStartStep = k;
        }
      } else {
        if (lit === null) {
          litPossibleCount++;
        }
        if (activeStartStep !== null) {
          intervals.push({
            start: formatScheduleTime(schedule, activeStartStep),
            end: formatScheduleTime(schedule, k),
          });
          activeStartStep = null;
        }
      }

      let wM2 = 0;
      if (!directSunOnly && dayConstants !== null && elDegApparent > 0) {
        const irr = ineichenFromElevation(elDegApparent, dayConstants);
        const unobstructed =
          lit === true || (lit === null && elDegApparent > 0.5 * (loDeg + hiDeg));
        let beamTrans: number;
        if (unobstructed) {
          beamTrans = 1;
        } else if (
          isTransmittingOccluder(mask.occluder?.[bin], mask.leaf) &&
          elDegApparent > Math.max(0, mask.terrainElDeg?.[bin] ?? 0)
        ) {
          beamTrans = leafOffBeamTransmittance;
        } else {
          beamTrans = 0;
        }

        const cosZ = Math.cos((90 - elDegApparent) * DEG2RAD);
        if (effectiveSlopeDeg === 0) {
          wM2 = beamTrans * irr.dni * cosZ + irr.dhi * effectiveSiteSvf;
        } else {
          const cosThetaI = tiltedBeamCosIncidence(
            elDegApparent,
            azDeg,
            effectiveSlopeDeg,
            effectiveAspectDeg,
          );
          const skyDiffuse = irr.dhi * effectiveSiteSvf * skyDiffuseTiltFactor;
          const groundReflected =
            groundAlbedo > 0
              ? groundAlbedo *
                (beamTrans * irr.dni * cosZ + irr.dhi * effectiveSiteSvf) *
                groundReflectedTiltFactor
              : 0;
          wM2 = beamTrans * irr.dni * cosThetaI + skyDiffuse + groundReflected;
        }
        sumWM2 += wM2;
        if (wM2 > peakWM2) {
          peakWM2 = wM2;
          peakStep = k;
        }
      }

      if (!directSunOnly && k % 5 === 0) {
        series.push({
          t: formatScheduleTime(schedule, k),
          wM2,
          lit,
        });
      }
    }
  }

  if (activeStartStep !== null) {
    intervals.push({
      start: formatScheduleTime(schedule, activeStartStep),
      end: formatScheduleTime(schedule, minuteCount),
    });
  }

  const directSunH: [number, number] = [litTrueCount / 60, litPossibleCount / 60];
  const clearEnergy = sumWM2 / 60_000;

  return {
    date,
    directSunH,
    intervals,
    energyKWhM2: { clear: clearEnergy },
    peakWM2,
    peakAt: peakWM2 > 0 ? formatScheduleTime(schedule, peakStep) : '00:00',
    dliMol: clearEnergy * DLI_MOL_PER_KWH,
    series,
    category: classifySunRange(directSunH),
  };
}

/**
 * Evaluates solar illumination, irradiance, energy, DLI, intervals, and 5-minute
 * series across a full local calendar day (`YYYY-MM-DD` in `spot.tz`) at 1-minute
 * internal resolution.
 */
export function evaluateDay(
  date: string,
  spot: Spot,
  mask: HorizonMask,
  options?: EvaluateDayOptions,
): DayResult {
  const prepared = prepareSiteMask(spot, mask, options);
  return evaluateDayPrepared(date, prepared, false);
}
