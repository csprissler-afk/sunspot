import type { Spot } from '../../contracts/types';
import {
  computeGeocentricEphemeris,
  createSiteTrigCache,
  parseUtcIso,
  topocentricFromEphemeris,
  validateSiteCoords,
  type SiteTrigCache,
} from './spa';

const DEG2RAD = Math.PI / 180;
const SOLAR_CONSTANT_WM2 = 1366.1;

/**
 * Documented 12-month mid-latitude continental / Great Lakes rural Linke turbidity
 * climatology (T_L at AM=2, calibrated to Remund et al. 2003 / SoDa and verified
 * against pvlib defaults for Picton, ON). Centered at the 15th of each month.
 */
export const MONTHLY_LINKE_TURBIDITY: readonly number[] = [
  2.60, // Jan
  2.70, // Feb
  2.90, // Mar
  3.15, // Apr
  3.40, // May
  3.60, // Jun
  3.70, // Jul
  3.55, // Aug
  3.25, // Sep
  3.05, // Oct
  2.85, // Nov
  2.65, // Dec
];

export type ClearSkySite = Pick<Spot, 'lat' | 'lon' | 'elevM'> & {
  linkeTurbidity?: number;
};

export type ClearSkyIrradiance = {
  ghi: number;
  dni: number;
  dhi: number;
};

export type ClearSkyDayConstants = {
  extraWM2: number;
  tl: number;
  fh1: number;
  fh2: number;
  cg1: number;
  cg2: number;
  pressureRatio: number;
  bCoeff: number;
};

/** Computes 1-based UTC day-of-year (fractional) and Spencer (1971) extraterrestrial irradiance. */
export function extraterrestrialIrradiance(epochMs: number): number {
  const d = new Date(epochMs);
  const yearStartMs = Date.UTC(d.getUTCFullYear(), 0, 1, 0, 0, 0, 0);
  const doy = (epochMs - yearStartMs) / 86_400_000 + 1; // 1.0 on Jan 1 00:00Z
  const dayAngle = (2 * Math.PI * (doy - 1)) / 365;
  const eccFactor =
    1.00011 +
    0.034221 * Math.cos(dayAngle) +
    0.00128 * Math.sin(dayAngle) +
    0.000719 * Math.cos(2 * dayAngle) +
    0.000077 * Math.sin(2 * dayAngle);
  return SOLAR_CONSTANT_WM2 * eccFactor;
}

/**
 * Linearly interpolates monthly Linke turbidity between mid-month centers (15th of each month),
 * wrapping across year boundaries. Mirrors `pvlib.clearsky.lookup_linke_turbidity` interpolation.
 */
export function getMonthlyLinkeTurbidity(epochMs: number): number {
  const d = new Date(epochMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth(); // 0..11

  const midCurrent = Date.UTC(year, month, 15, 12, 0, 0, 0);
  let leftMs: number;
  let rightMs: number;
  let leftMonth: number;
  let rightMonth: number;

  if (epochMs >= midCurrent) {
    leftMs = midCurrent;
    leftMonth = month;
    if (month === 11) {
      rightMs = Date.UTC(year + 1, 0, 15, 12, 0, 0, 0);
      rightMonth = 0;
    } else {
      rightMs = Date.UTC(year, month + 1, 15, 12, 0, 0, 0);
      rightMonth = month + 1;
    }
  } else {
    rightMs = midCurrent;
    rightMonth = month;
    if (month === 0) {
      leftMs = Date.UTC(year - 1, 11, 15, 12, 0, 0, 0);
      leftMonth = 11;
    } else {
      leftMs = Date.UTC(year, month - 1, 15, 12, 0, 0, 0);
      leftMonth = month - 1;
    }
  }

  const frac = (epochMs - leftMs) / (rightMs - leftMs);
  const tlLeft = MONTHLY_LINKE_TURBIDITY[leftMonth]!;
  const tlRight = MONTHLY_LINKE_TURBIDITY[rightMonth]!;
  return tlLeft + frac * (tlRight - tlLeft);
}

/** Precomputes Ineichen site/day parameters to accelerate 1-minute evaluation loops. */
export function createClearSkyDayConstants(
  epochMs: number,
  elevM: number,
  linkeTurbidity?: number,
): ClearSkyDayConstants {
  const tl = linkeTurbidity ?? getMonthlyLinkeTurbidity(epochMs);
  if (!Number.isFinite(tl) || tl < 1 || tl > 20) {
    throw new Error(`Invalid Linke turbidity ${String(tl)}; expected [1, 20].`);
  }
  const extraWM2 = extraterrestrialIrradiance(epochMs);
  const fh1 = Math.exp(-elevM / 8000);
  const fh2 = Math.exp(-elevM / 1250);
  const cg1 = 5.09e-5 * elevM + 0.868;
  const cg2 = 3.92e-5 * elevM + 0.0387;
  const pressureRatio = Math.pow(Math.max(0.01, 1 - 2.25577e-5 * elevM), 5.25588);
  const bCoeff = 0.664 + 0.163 / fh1;
  return { extraWM2, tl, fh1, fh2, cg1, cg2, pressureRatio, bCoeff };
}

/** Evaluates Ineichen-Perez (2002) clear-sky irradiance from solar apparent elevation. */
export function ineichenFromElevation(
  elDegApparent: number,
  c: ClearSkyDayConstants,
): ClearSkyIrradiance {
  if (elDegApparent <= 0) {
    return { ghi: 0, dni: 0, dhi: 0 };
  }

  const zenithDeg = 90 - elDegApparent;
  const cosZ = Math.cos(zenithDeg * DEG2RAD);
  if (cosZ <= 0) {
    return { ghi: 0, dni: 0, dhi: 0 };
  }

  // Kasten & Young (1989) relative airmass on apparent zenith
  const amRel = 1 / (cosZ + 0.50572 * Math.pow(96.07995 - zenithDeg, -1.6364));
  const amAbs = amRel * c.pressureRatio;

  const ghi = Math.max(
    0,
    c.cg1 * c.extraWM2 * cosZ * Math.exp(-c.cg2 * amAbs * (c.fh1 + c.fh2 * (c.tl - 1))),
  );
  const dniRaw = Math.max(
    0,
    c.bCoeff * c.extraWM2 * Math.exp(-0.09 * amAbs * (c.tl - 1)),
  );
  const dni = Math.min(dniRaw, ghi / cosZ);
  const dhi = Math.max(0, ghi - dni * cosZ);

  return { ghi, dni, dhi };
}

/**
 * Computes Ineichen-Perez (2002) clear-sky irradiance (`ghi`, `dni`, `dhi` in W/m²)
 * at `utc` for `site`.
 */
export function clearSky(utc: string, site: ClearSkySite): ClearSkyIrradiance {
  const epochMs = parseUtcIso(utc);
  const elevM = site.elevM ?? 0;
  validateSiteCoords(site.lat, site.lon, elevM);

  const eph = computeGeocentricEphemeris(epochMs);
  const siteCache: SiteTrigCache = createSiteTrigCache(site.lat, elevM);
  const { elDegApparent } = topocentricFromEphemeris(eph, epochMs, site.lon, siteCache);
  const dayConstants = createClearSkyDayConstants(epochMs, elevM, site.linkeTurbidity);

  return ineichenFromElevation(elDegApparent, dayConstants);
}
