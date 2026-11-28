/**
 * Independent solar physics & brute-force day integration reference implementation.
 *
 * Completely separate from `/src/engine`:
 * - Standard NOAA Solar Calculator equations (EoT + true solar time + piecewise NOAA refraction)
 * - Independent Ineichen-Perez (2002) & Haurwitz (1945) clear-sky irradiance models
 * - Brute-force 1-minute local-day evaluator calling `Intl.DateTimeFormat` directly
 *   (no fixed-point schedule builders, no 15-minute ephemeris interpolation)
 */

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

export type NoaaSunPos = {
  azDeg: number;
  elDegApparent: number;
  elDegGeometric: number;
};

function mod360(x: number): number {
  const r = ((x % 360) + 360) % 360;
  return r >= 360 ? 0 : r;
}

function clampUnit(x: number): number {
  return x < -1 ? -1 : x > 1 ? 1 : x;
}

/**
 * Independent NOAA ESRL Solar Calculator position algorithm.
 */
export function noaaSunPosition(
  utcIso: string,
  latDeg: number,
  lonDeg: number,
  elevM = 0,
): NoaaSunPos {
  const ms = Date.parse(utcIso);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid UTC string: ${utcIso}`);
  }

  const jd = ms / DAY_MS + 2440587.5;
  const T = (jd - 2451545.0) / 36525.0;

  const geomMeanLongDeg = mod360(280.46646 + T * (36000.76983 + T * 0.0003032));
  const geomMeanAnomDeg = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const eccent = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);

  const mRad = geomMeanAnomDeg * D2R;
  const eqCtrDeg =
    Math.sin(mRad) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
    Math.sin(2 * mRad) * (0.019993 - 0.000101 * T) +
    Math.sin(3 * mRad) * 0.000289;

  const trueLongDeg = geomMeanLongDeg + eqCtrDeg;
  const omegaDeg = 125.04 - 1934.136 * T;
  const appLongDeg = trueLongDeg - 0.00569 - 0.00478 * Math.sin(omegaDeg * D2R);

  const meanObliqDeg =
    23 +
    (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
  const obliqCorrDeg = meanObliqDeg + 0.00256 * Math.cos(omegaDeg * D2R);

  const appLongRad = appLongDeg * D2R;
  const obliqRad = obliqCorrDeg * D2R;
  const declinRad = Math.asin(clampUnit(Math.sin(obliqRad) * Math.sin(appLongRad)));

  const varY = Math.tan(obliqRad / 2) ** 2;
  const l0Rad = geomMeanLongDeg * D2R;
  const eqOfTimeMin =
    4 *
    R2D *
    (varY * Math.sin(2 * l0Rad) -
      2 * eccent * Math.sin(mRad) +
      4 * eccent * varY * Math.sin(mRad) * Math.cos(2 * l0Rad) -
      0.5 * varY * varY * Math.sin(4 * l0Rad) -
      1.25 * eccent * eccent * Math.sin(2 * mRad));

  const utcMinOfDay = (((ms % DAY_MS) + DAY_MS) % DAY_MS) / MIN_MS;
  const trueSolarTimeMin = (((utcMinOfDay + eqOfTimeMin + 4 * lonDeg) % 1440) + 1440) % 1440;
  const hourAngleDeg =
    trueSolarTimeMin / 4 < 0 ? trueSolarTimeMin / 4 + 180 : trueSolarTimeMin / 4 - 180;
  const haRad = hourAngleDeg * D2R;

  const latRad = latDeg * D2R;
  const cosZenith = clampUnit(
    Math.sin(latRad) * Math.sin(declinRad) +
      Math.cos(latRad) * Math.cos(declinRad) * Math.cos(haRad),
  );
  const zenithRad = Math.acos(cosZenith);
  const zenithDeg = zenithRad * R2D;
  const elDegGeometric = 90 - zenithDeg;

  // NOAA piecewise atmospheric refraction (degrees), scaled by local barometric pressure
  let refractDeg = 0;
  if (elDegGeometric <= 85) {
    if (elDegGeometric > 5) {
      const tanEl = Math.tan(elDegGeometric * D2R);
      refractDeg =
        (58.1 / tanEl - 0.07 / tanEl ** 3 + 0.000086 / tanEl ** 5) / 3600;
    } else if (elDegGeometric > -0.575) {
      refractDeg =
        (1735 +
          elDegGeometric *
            (-518.2 +
              elDegGeometric *
                (103.4 + elDegGeometric * (-12.79 + elDegGeometric * 0.711)))) /
        3600;
    } else if (elDegGeometric > -1.0) {
      refractDeg = -20.772 / Math.tan(elDegGeometric * D2R) / 3600;
    }
  }
  const pressureScale = Math.pow(Math.max(0.01, 1 - 2.25577e-5 * elevM), 5.25588);
  refractDeg *= pressureScale;

  const sinZ = Math.sin(zenithRad);
  let azDeg = 180;
  if (sinZ > 1e-12 && Math.abs(Math.cos(latRad)) > 1e-12) {
    const cosAz = clampUnit(
      (Math.sin(latRad) * cosZenith - Math.sin(declinRad)) /
        (Math.cos(latRad) * sinZ),
    );
    const azBase = Math.acos(cosAz) * R2D;
    azDeg = hourAngleDeg > 0 ? mod360(azBase + 180) : mod360(540 - azBase);
  }

  return {
    azDeg,
    elDegGeometric,
    elDegApparent: elDegGeometric + refractDeg,
  };
}

// Monthly Linke turbidity climatology for Southern Ontario / Great Lakes (Remund 2003 / SoDa)
const INDEPENDENT_TL_MONTHLY = [2.6, 2.7, 2.9, 3.15, 3.4, 3.6, 3.7, 3.55, 3.25, 3.05, 2.85, 2.65];

function independentLinkeTurbidity(ms: number): number {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const midThis = Date.UTC(y, m, 15, 12, 0, 0);
  const [leftMs, leftM, rightMs, rightM] =
    ms >= midThis
      ? [
          midThis,
          m,
          m === 11 ? Date.UTC(y + 1, 0, 15, 12, 0, 0) : Date.UTC(y, m + 1, 15, 12, 0, 0),
          (m + 1) % 12,
        ]
      : [
          m === 0 ? Date.UTC(y - 1, 11, 15, 12, 0, 0) : Date.UTC(y, m - 1, 15, 12, 0, 0),
          (m + 11) % 12,
          midThis,
          m,
        ];
  const f = (ms - leftMs) / (rightMs - leftMs);
  return (
    INDEPENDENT_TL_MONTHLY[leftM]! +
    f * (INDEPENDENT_TL_MONTHLY[rightM]! - INDEPENDENT_TL_MONTHLY[leftM]!)
  );
}

/**
 * Independent Ineichen-Perez (2002) clear-sky calculation driven by NOAA sun position.
 */
export function independentIneichen(
  utcIso: string,
  latDeg: number,
  lonDeg: number,
  elevM = 0,
): { ghi: number; dni: number; dhi: number; haurwitzGhi: number } {
  const ms = Date.parse(utcIso);
  const pos = noaaSunPosition(utcIso, latDeg, lonDeg, elevM);
  if (pos.elDegApparent <= 0) {
    return { ghi: 0, dni: 0, dhi: 0, haurwitzGhi: 0 };
  }

  const d = new Date(ms);
  const jan1 = Date.UTC(d.getUTCFullYear(), 0, 1, 0, 0, 0);
  const doy = (ms - jan1) / DAY_MS + 1;
  const gamma = (2 * Math.PI * (doy - 1)) / 365;
  const i0 =
    1366.1 *
    (1.00011 +
      0.034221 * Math.cos(gamma) +
      0.00128 * Math.sin(gamma) +
      0.000719 * Math.cos(2 * gamma) +
      0.000077 * Math.sin(2 * gamma));

  const zDeg = 90 - pos.elDegApparent;
  const cosZ = Math.cos(zDeg * D2R);
  const haurwitzGhi = 1098 * cosZ * Math.exp(-0.057 / cosZ);

  const amRel = 1 / (cosZ + 0.50572 * Math.pow(96.07995 - zDeg, -1.6364));
  const pRatio = Math.pow(Math.max(0.01, 1 - 2.25577e-5 * elevM), 5.25588);
  const amAbs = amRel * pRatio;

  const tl = independentLinkeTurbidity(ms);
  const fh1 = Math.exp(-elevM / 8000);
  const fh2 = Math.exp(-elevM / 1250);
  const cg1 = 5.09e-5 * elevM + 0.868;
  const cg2 = 3.92e-5 * elevM + 0.0387;
  const b = 0.664 + 0.163 / fh1;

  const ghi = Math.max(0, cg1 * i0 * cosZ * Math.exp(-cg2 * amAbs * (fh1 + fh2 * (tl - 1))));
  const dniUncapped = Math.max(0, b * i0 * Math.exp(-0.09 * amAbs * (tl - 1)));
  const dni = Math.min(dniUncapped, ghi / cosZ);
  const dhi = Math.max(0, ghi - dni * cosZ);

  return { ghi, dni, dhi, haurwitzGhi };
}

/**
 * Independent SVF formula: (1/360) * Σ cos²(mask_deg)
 */
export function independentSvf(maskDeg: readonly number[]): number {
  let acc = 0;
  for (let a = 0; a < 360; a++) {
    const c = Math.cos(Math.max(0, maskDeg[a]!) * D2R);
    acc += c * c;
  }
  return acc / 360;
}

function getLocalFormattedParts(ms: number, tz: string): { date: string; hhmm: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(ms);
  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const y = byType.get('year')!;
  const m = byType.get('month')!;
  const d = byType.get('day')!;
  const hh = byType.get('hour') === '24' ? '00' : byType.get('hour')!;
  const mm = byType.get('minute')!;
  return { date: `${y}-${m}-${d}`, hhmm: `${hh}:${mm}` };
}

/**
 * Brute-force 1-minute local-day integrator using raw `Intl.DateTimeFormat`
 * and NOAA solar position (zero shared code with `/src/engine`).
 */
export function bruteForceEvaluateDay(
  date: string,
  latDeg: number,
  lonDeg: number,
  elevM: number,
  tz: string,
  maskDeg: readonly number[],
): {
  minuteCount: number;
  directSunH: number;
  sunrise?: string;
  sunset?: string;
  intervals: { start: string; end: string }[];
  clearEnergyKWhM2: number;
  peakWM2: number;
  peakAt: string;
  maxElDeg: number;
  svfVal: number;
} {
  const centerMs = Date.parse(`${date}T00:00:00Z`);
  const scanStart = centerMs - 36 * 3600_000;
  const scanEnd = centerMs + 36 * 3600_000;
  const svfVal = independentSvf(maskDeg);

  let minuteCount = 0;
  let litMinutes = 0;
  let sumWM2 = 0;
  let peakWM2 = 0;
  let peakAt = '00:00';
  let maxElDeg = -90;
  let sunrise: string | undefined;
  let sunset: string | undefined;
  let prevAboveHorizon = false;

  const intervals: { start: string; end: string }[] = [];
  let openStart: string | undefined;

  for (let tMs = scanStart; tMs < scanEnd; tMs += MIN_MS) {
    const local = getLocalFormattedParts(tMs, tz);
    if (local.date !== date) continue;

    minuteCount++;
    const iso = new Date(tMs).toISOString();
    const pos = noaaSunPosition(iso, latDeg, lonDeg, elevM);
    if (pos.elDegApparent > maxElDeg) {
      maxElDeg = pos.elDegApparent;
    }

    const aboveHorizon = pos.elDegApparent > 0;
    if (aboveHorizon && !prevAboveHorizon && sunrise === undefined) {
      sunrise = local.hhmm;
    }
    if (!aboveHorizon && prevAboveHorizon) {
      sunset = local.hhmm;
    }
    prevAboveHorizon = aboveHorizon;

    const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
    const isLit = aboveHorizon && pos.elDegApparent > maskDeg[bin]!;

    if (isLit) {
      litMinutes++;
      if (openStart === undefined) {
        openStart = local.hhmm;
      }
    } else if (openStart !== undefined) {
      intervals.push({ start: openStart, end: local.hhmm });
      openStart = undefined;
    }

    if (aboveHorizon) {
      const irr = independentIneichen(iso, latDeg, lonDeg, elevM);
      const cosZ = Math.cos((90 - pos.elDegApparent) * D2R);
      const g = (isLit ? 1 : 0) * irr.dni * cosZ + irr.dhi * svfVal;
      sumWM2 += g;
      if (g > peakWM2) {
        peakWM2 = g;
        peakAt = local.hhmm;
      }
    }
  }

  if (openStart !== undefined) {
    intervals.push({ start: openStart, end: '24:00' });
  }

  return {
    minuteCount,
    directSunH: litMinutes / 60,
    sunrise,
    sunset,
    intervals,
    clearEnergyKWhM2: sumWM2 / 60_000,
    peakWM2,
    peakAt,
    maxElDeg,
    svfVal,
  };
}
