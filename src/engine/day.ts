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
import { azToBin, classifyLit, svf, validateHorizonMask } from './mask';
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

export type PreparedSiteMask = {
  spot: Spot;
  elevM: number;
  mask: HorizonMask;
  siteCache: SiteTrigCache;
  siteSvf: number;
};

export function prepareSiteMask(spot: Spot, mask: HorizonMask): PreparedSiteMask {
  const elevM = spot.elevM ?? 0;
  validateSiteCoords(spot.lat, spot.lon, elevM);
  validateHorizonMask(mask);
  return {
    spot,
    elevM,
    mask,
    siteCache: createSiteTrigCache(spot.lat, elevM),
    siteSvf: svf(mask),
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
  const { spot, elevM, mask, siteCache, siteSvf } = prepared;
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
        const litFactor =
          lit === true
            ? 1
            : lit === false
              ? 0
              : elDegApparent > 0.5 * (loDeg + hiDeg)
                ? 1
                : 0;
        const cosZ = Math.cos((90 - elDegApparent) * DEG2RAD);
        wM2 = litFactor * irr.dni * cosZ + irr.dhi * siteSvf;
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
export function evaluateDay(date: string, spot: Spot, mask: HorizonMask): DayResult {
  const prepared = prepareSiteMask(spot, mask);
  return evaluateDayPrepared(date, prepared, false);
}
