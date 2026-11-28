/**
 * Solar position core implementing Meeus / NOAA astronomical ephemeris with
 * lunar-solar nutation, aberration, full topocentric parallax (using elevM),
 * and NREL SPA barometric atmospheric refraction.
 *
 * Units:
 * - `azDeg`: [0, 360), 0 = true north, increasing clockwise (90 = east, 180 = south, 270 = west)
 * - `elDegApparent`: degrees above mathematical horizon with refraction
 */

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MS_PER_DAY = 86_400_000;
const JD_UNIX_EPOCH = 2440587.5;
const JD_J2000 = 2451545.0;

/**
 * pvlib 0.16.1 SPA default ΔT (TT − UT1, seconds).
 * Actual 2026 IERS ΔT is ~69.2 s (~0.009° hour angle difference).
 */
const DEFAULT_DELTA_T_SEC = 67.0;

const ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i;

export type SunPosition = {
  azDeg: number;
  elDegApparent: number;
};

export type GeocentricEphemeris = {
  alphaDeg: number;
  deltaDeg: number;
  radiusAu: number;
  deltaPsiDeg: number;
  epsDeg: number;
};

function normalizeDeg360(deg: number): number {
  const res = ((deg % 360) + 360) % 360;
  return res >= 360 || res === 0 ? 0 : res;
}

export function normalizeSignedDeg(deg: number): number {
  const res = normalizeDeg360(deg);
  return res > 180 ? res - 360 : res;
}

/**
 * Parses a strict ISO 8601 timestamp with explicit UTC/offset designator (`Z` or `±HH:MM`)
 * into UTC epoch milliseconds. Rejects offsetless local timestamps to preserve determinism.
 */
export function parseUtcIso(utc: string): number {
  const match = ISO_UTC_RE.exec(utc);
  if (!match) {
    throw new Error(
      `Invalid UTC ISO 8601 timestamp "${utc}"; expected YYYY-MM-DDTHH:MM:SSZ or ±HH:MM.`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracStr = match[7];
  const tzDesignator = match[8]!;

  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Out-of-range date/time component in "${utc}".`);
  }

  const msPart = fracStr ? Math.round(Number(`0.${fracStr}`) * 1000) : 0;
  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  const check = new Date(wallUtcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Non-existent calendar date in "${utc}".`);
  }

  if (tzDesignator.toUpperCase() === 'Z') {
    return wallUtcMs;
  }

  const sign = tzDesignator[0] === '-' ? -1 : 1;
  const digits = tzDesignator.slice(1).replace(':', '');
  const offH = Number(digits.slice(0, 2));
  const offM = Number(digits.slice(2, 4));
  if (offH > 23 || offM > 59) {
    throw new Error(`Invalid timezone offset in "${utc}".`);
  }
  const offsetMs = sign * (offH * 60 + offM) * 60_000;
  return wallUtcMs - offsetMs;
}

export function validateSiteCoords(lat: number, lon: number, elevM: number): void {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw new Error(`Invalid latitude ${String(lat)}; expected [-90, 90].`);
  }
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error(`Invalid longitude ${String(lon)}; expected [-180, 180].`);
  }
  if (!Number.isFinite(elevM) || elevM < -500 || elevM > 15_000) {
    throw new Error(`Invalid elevation ${String(elevM)} m; expected [-500, 15000].`);
  }
}

/** Computes apparent geocentric solar ephemeris at `epochMs` (UTC). */
export function computeGeocentricEphemeris(epochMs: number): GeocentricEphemeris {
  const jd = epochMs / MS_PER_DAY + JD_UNIX_EPOCH;
  const jde = jd + DEFAULT_DELTA_T_SEC / 86_400;
  const t = (jde - JD_J2000) / 36_525;
  const t2 = t * t;
  const t3 = t2 * t;

  const l0 = normalizeDeg360(280.46646 + 36_000.76983 * t + 0.0003032 * t2);
  const mDeg = normalizeDeg360(357.52911 + 35_999.05029 * t - 0.0001537 * t2);
  const mRad = mDeg * DEG2RAD;

  const ecc = 0.016708634 - 0.000042037 * t - 0.0000001267 * t2;
  const centerDeg =
    (1.914602 - 0.004817 * t - 0.000014 * t2) * Math.sin(mRad) +
    (0.019993 - 0.000101 * t) * Math.sin(2 * mRad) +
    0.000289 * Math.sin(3 * mRad);

  const trueLonDeg = l0 + centerDeg;
  const trueAnomRad = (mDeg + centerDeg) * DEG2RAD;
  const radiusAu = (1.000001018 * (1 - ecc * ecc)) / (1 + ecc * Math.cos(trueAnomRad));

  // Principal lunar + solar nutation terms (Meeus Ch. 22)
  const omegaRad = (125.04452 - 1934.136261 * t) * DEG2RAD;
  const lMoonRad = (218.3165 + 481_267.8813 * t) * DEG2RAD;
  const twoL0Rad = 2 * l0 * DEG2RAD;

  const deltaPsiDeg =
    (-17.20 * Math.sin(omegaRad) -
      1.32 * Math.sin(twoL0Rad) -
      0.23 * Math.sin(2 * lMoonRad) +
      0.21 * Math.sin(2 * omegaRad)) /
    3600;
  const deltaEpsDeg =
    (9.20 * Math.cos(omegaRad) +
      0.57 * Math.cos(twoL0Rad) +
      0.10 * Math.cos(2 * lMoonRad) -
      0.09 * Math.cos(2 * omegaRad)) /
    3600;

  const aberrationDeg = -20.4898 / (3600 * radiusAu);
  const lambdaRad = (trueLonDeg + deltaPsiDeg + aberrationDeg) * DEG2RAD;

  const eps0Deg =
    23 +
    26 / 60 +
    21.448 / 3600 -
    (46.8150 * t + 0.00059 * t2 - 0.001813 * t3) / 3600;
  const epsDeg = eps0Deg + deltaEpsDeg;
  const epsRad = epsDeg * DEG2RAD;

  const sinLambda = Math.sin(lambdaRad);
  const cosLambda = Math.cos(lambdaRad);
  const sinEps = Math.sin(epsRad);
  const cosEps = Math.cos(epsRad);

  const alphaDeg = normalizeDeg360(Math.atan2(cosEps * sinLambda, cosLambda) * RAD2DEG);
  const deltaDeg = Math.asin(Math.max(-1, Math.min(1, sinEps * sinLambda))) * RAD2DEG;

  return { alphaDeg, deltaDeg, radiusAu, deltaPsiDeg, epsDeg };
}

/** Linearly interpolates geocentric ephemeris between two nearby knots (`frac ∈ [0, 1]`). */
export function interpolateEphemeris(
  a: GeocentricEphemeris,
  b: GeocentricEphemeris,
  frac: number,
): GeocentricEphemeris {
  const dAlpha = normalizeSignedDeg(b.alphaDeg - a.alphaDeg);
  return {
    alphaDeg: normalizeDeg360(a.alphaDeg + frac * dAlpha),
    deltaDeg: a.deltaDeg + frac * (b.deltaDeg - a.deltaDeg),
    radiusAu: a.radiusAu + frac * (b.radiusAu - a.radiusAu),
    deltaPsiDeg: a.deltaPsiDeg + frac * (b.deltaPsiDeg - a.deltaPsiDeg),
    epsDeg: a.epsDeg + frac * (b.epsDeg - a.epsDeg),
  };
}

/** Precomputes observer latitude/elevation terms shared across all steps for a site. */
export type SiteTrigCache = {
  latRad: number;
  sinLat: number;
  cosLat: number;
  xTerm: number;
  yTerm: number;
  pressureHpa: number;
};

export function createSiteTrigCache(lat: number, elevM: number): SiteTrigCache {
  const latRad = lat * DEG2RAD;
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const u = Math.atan(0.99664719 * Math.tan(latRad));
  const elevRatio = elevM / 6_378_140;
  const xTerm = Math.cos(u) + elevRatio * cosLat;
  const yTerm = 0.99664719 * Math.sin(u) + elevRatio * sinLat;
  const pressureHpa = 1013.25 * Math.pow(Math.max(0.01, 1 - 2.25577e-5 * elevM), 5.25588);
  return { latRad, sinLat, cosLat, xTerm, yTerm, pressureHpa };
}

/** Computes topocentric azimuth and apparent elevation from precomputed ephemeris & site cache. */
export function topocentricFromEphemeris(
  eph: GeocentricEphemeris,
  epochMs: number,
  lon: number,
  siteCache: SiteTrigCache,
): SunPosition {
  const jd = epochMs / MS_PER_DAY + JD_UNIX_EPOCH;
  const jc = (jd - JD_J2000) / 36_525;
  const gmstDeg = normalizeDeg360(
    280.46061837 +
      360.98564736629 * (jd - JD_J2000) +
      0.000387933 * jc * jc -
      (jc * jc * jc) / 38_710_000,
  );
  const gastDeg = gmstDeg + eph.deltaPsiDeg * Math.cos(eph.epsDeg * DEG2RAD);
  const hRad = normalizeSignedDeg(gastDeg + lon - eph.alphaDeg) * DEG2RAD;

  const deltaRad = eph.deltaDeg * DEG2RAD;
  const sinDelta = Math.sin(deltaRad);
  const cosDelta = Math.cos(deltaRad);

  const xiRad = (8.794 / (3600 * eph.radiusAu)) * DEG2RAD;
  const sinXi = Math.sin(xiRad);

  const sinH = Math.sin(hRad);
  const cosH = Math.cos(hRad);
  const denom = cosDelta - siteCache.xTerm * sinXi * cosH;

  const deltaAlphaRad = Math.atan2(-siteCache.xTerm * sinXi * sinH, denom);
  const deltaPrimeRad = Math.atan2(
    (sinDelta - siteCache.yTerm * sinXi) * Math.cos(deltaAlphaRad),
    denom,
  );
  const hPrimeRad = hRad - deltaAlphaRad;

  const sinDeltaP = Math.sin(deltaPrimeRad);
  const cosDeltaP = Math.cos(deltaPrimeRad);
  const cosHPrime = Math.cos(hPrimeRad);
  const sinHPrime = Math.sin(hPrimeRad);

  const sinE0 = Math.max(
    -1,
    Math.min(1, siteCache.sinLat * sinDeltaP + siteCache.cosLat * cosDeltaP * cosHPrime),
  );
  const e0Deg = Math.asin(sinE0) * RAD2DEG;

  const gammaRad = Math.atan2(
    sinHPrime,
    cosHPrime * siteCache.sinLat - (sinDeltaP / cosDeltaP) * siteCache.cosLat,
  );
  const azDeg = normalizeDeg360(gammaRad * RAD2DEG + 180);

  // NREL SPA atmospheric refraction (applied when center is >= -0.83337° geometric elevation)
  let refractDeg = 0;
  if (e0Deg >= -0.83337) {
    const argRad = (e0Deg + 10.3 / (e0Deg + 5.11)) * DEG2RAD;
    refractDeg =
      ((siteCache.pressureHpa / 1010) * (283 / 285) * 1.02) / (60 * Math.tan(argRad));
  }

  return {
    azDeg,
    elDegApparent: e0Deg + refractDeg,
  };
}

/** Fast internal entry point taking UTC epoch ms directly. */
export function sunPositionAtMs(
  epochMs: number,
  lat: number,
  lon: number,
  elevM = 0,
): SunPosition {
  validateSiteCoords(lat, lon, elevM);
  const eph = computeGeocentricEphemeris(epochMs);
  const siteCache = createSiteTrigCache(lat, elevM);
  return topocentricFromEphemeris(eph, epochMs, lon, siteCache);
}

/**
 * Computes apparent solar azimuth and refraction-corrected elevation at `utc`.
 */
export function sunPosition(
  utc: string,
  lat: number,
  lon: number,
  elevM = 0,
): SunPosition {
  const epochMs = parseUtcIso(utc);
  return sunPositionAtMs(epochMs, lat, lon, elevM);
}
