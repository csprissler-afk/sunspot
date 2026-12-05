/**
 * Pure-TypeScript coordinate transforms for NRCan HRDEM (`EPSG:3979`, GRS80)
 * and true-north local East-North-Up (ENU) metre grids. Zero dependencies.
 */

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** GRS 1980 ellipsoid parameters used by NAD83(CSRS) / EPSG:3979. */
const GRS80_A = 6_378_137.0;
const GRS80_INV_F = 298.257222101;
const GRS80_F = 1 / GRS80_INV_F;
const GRS80_E2 = 2 * GRS80_F - GRS80_F * GRS80_F;
const GRS80_E = Math.sqrt(GRS80_E2);

/** EPSG:3979 (NAD83(CSRS) / Canada Atlas Lambert) defining parameters. */
const LCC_LAT1_RAD = 49 * DEG2RAD;
const LCC_LAT2_RAD = 77 * DEG2RAD;
const LCC_LAT0_RAD = 49 * DEG2RAD;
const LCC_LON0_RAD = -95 * DEG2RAD;
const LCC_FE_M = 0;
const LCC_FN_M = 0;

function lccM(latRad: number): number {
  const s = Math.sin(latRad);
  return Math.cos(latRad) / Math.sqrt(1 - GRS80_E2 * s * s);
}

function lccT(latRad: number): number {
  const es = GRS80_E * Math.sin(latRad);
  return (
    Math.tan(Math.PI / 4 - latRad / 2) /
    Math.pow((1 - es) / (1 + es), GRS80_E / 2)
  );
}

const M1 = lccM(LCC_LAT1_RAD);
const M2 = lccM(LCC_LAT2_RAD);
const T1 = lccT(LCC_LAT1_RAD);
const T2 = lccT(LCC_LAT2_RAD);
const T0 = lccT(LCC_LAT0_RAD);

/** Lambert cone constant for EPSG:3979 (`n ≈ 0.90079`). */
export const EPSG3979_CONE_N =
  (Math.log(M1) - Math.log(M2)) / (Math.log(T1) - Math.log(T2));
const LCC_F = M1 / (EPSG3979_CONE_N * Math.pow(T1, EPSG3979_CONE_N));
const LCC_RHO0 = GRS80_A * LCC_F * Math.pow(T0, EPSG3979_CONE_N);

function wrapLonDeg(lonDeg: number): number {
  return ((((lonDeg + 180) % 360) + 360) % 360) - 180;
}

/** Projects WGS84/NAD83(CSRS) `(latDeg, lonDeg)` into `EPSG:3979` `(xM, yM)`. */
export function latLonToEpsg3979(
  latDeg: number,
  lonDeg: number,
): { xM: number; yM: number } {
  const latRad = latDeg * DEG2RAD;
  const lonRad = wrapLonDeg(lonDeg) * DEG2RAD;
  const rho = GRS80_A * LCC_F * Math.pow(lccT(latRad), EPSG3979_CONE_N);
  const theta = EPSG3979_CONE_N * (lonRad - LCC_LON0_RAD);
  return {
    xM: LCC_FE_M + rho * Math.sin(theta),
    yM: LCC_FN_M + LCC_RHO0 - rho * Math.cos(theta),
  };
}

/** Inverse-projects `EPSG:3979` `(xM, yM)` into `(latDeg, lonDeg)` on GRS80. */
export function epsg3979ToLatLon(
  xM: number,
  yM: number,
): { latDeg: number; lonDeg: number } {
  const dx = xM - LCC_FE_M;
  const dy = LCC_RHO0 - (yM - LCC_FN_M);
  const signN = EPSG3979_CONE_N >= 0 ? 1 : -1;
  const rho = signN * Math.hypot(dx, dy);
  if (Math.abs(rho) < 1e-12) {
    return { latDeg: signN > 0 ? 90 : -90, lonDeg: LCC_LON0_RAD * RAD2DEG };
  }
  const t = Math.pow(rho / (GRS80_A * LCC_F), 1 / EPSG3979_CONE_N);
  const theta = Math.atan2(signN * dx, signN * dy);
  const lonRad = LCC_LON0_RAD + theta / EPSG3979_CONE_N;

  let latRad = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 8; i++) {
    const es = GRS80_E * Math.sin(latRad);
    const nextLat =
      Math.PI / 2 -
      2 * Math.atan(t * Math.pow((1 - es) / (1 + es), GRS80_E / 2));
    if (Math.abs(nextLat - latRad) < 1e-13) {
      latRad = nextLat;
      break;
    }
    latRad = nextLat;
  }

  return {
    latDeg: latRad * RAD2DEG,
    lonDeg: wrapLonDeg(lonRad * RAD2DEG),
  };
}

/**
 * Grid convergence angle `γ` in degrees at `lonDeg` for `EPSG:3979` (`γ = n * (λ - λ0)`).
 * Positive East of `-95°` (`~+16.14°` in PEC), meaning `+Y` grid north points clockwise
 * of true geographic north by `γ`.
 */
export function epsg3979ConvergenceDeg(lonDeg: number): number {
  return EPSG3979_CONE_N * (wrapLonDeg(lonDeg) - LCC_LON0_RAD * RAD2DEG);
}

/** Point map scale factor `k` at `latDeg` in `EPSG:3979` (`~1.022` at 44°N). */
export function epsg3979ScaleFactor(latDeg: number): number {
  const latRad = latDeg * DEG2RAD;
  const rho = GRS80_A * LCC_F * Math.pow(lccT(latRad), EPSG3979_CONE_N);
  return (rho * EPSG3979_CONE_N) / (GRS80_A * lccM(latRad));
}

function latLonToEcef(
  latDeg: number,
  lonDeg: number,
): [number, number, number] {
  const lat = latDeg * DEG2RAD;
  const lon = lonDeg * DEG2RAD;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const primeN = GRS80_A / Math.sqrt(1 - GRS80_E2 * sinLat * sinLat);
  return [
    primeN * cosLat * Math.cos(lon),
    primeN * cosLat * Math.sin(lon),
    primeN * (1 - GRS80_E2) * sinLat,
  ];
}

function ecefToLatLon(
  x: number,
  y: number,
  z: number,
): { latDeg: number; lonDeg: number } {
  const lonRad = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  let latRad = Math.atan2(z, p * (1 - GRS80_E2));
  for (let i = 0; i < 6; i++) {
    const sinLat = Math.sin(latRad);
    const primeN = GRS80_A / Math.sqrt(1 - GRS80_E2 * sinLat * sinLat);
    const nextLat = Math.atan2(z + GRS80_E2 * primeN * sinLat, p);
    if (Math.abs(nextLat - latRad) < 1e-13) {
      latRad = nextLat;
      break;
    }
    latRad = nextLat;
  }
  return { latDeg: latRad * RAD2DEG, lonDeg: wrapLonDeg(lonRad * RAD2DEG) };
}

/**
 * Converts `(latDeg, lonDeg)` into true-north local East-North-Up `(eastM, northM)`
 * tangent-plane metres relative to `(anchorLat, anchorLon)` on the GRS80 ellipsoid.
 */
export function latLonToEnu(
  latDeg: number,
  lonDeg: number,
  anchorLat: number,
  anchorLon: number,
): { eastM: number; northM: number } {
  const [x, y, z] = latLonToEcef(latDeg, lonDeg);
  const [x0, y0, z0] = latLonToEcef(anchorLat, anchorLon);
  const dx = x - x0;
  const dy = y - y0;
  const dz = z - z0;

  const lat0 = anchorLat * DEG2RAD;
  const lon0 = anchorLon * DEG2RAD;
  const sinLat = Math.sin(lat0);
  const cosLat = Math.cos(lat0);
  const sinLon = Math.sin(lon0);
  const cosLon = Math.cos(lon0);

  return {
    eastM: -sinLon * dx + cosLon * dy,
    northM: -sinLat * cosLon * dx - sinLat * sinLon * dy + cosLat * dz,
  };
}

/**
 * Converts true-north local `(eastM, northM)` tangent-plane offsets relative to
 * `(anchorLat, anchorLon)` back into geodetic `(latDeg, lonDeg)`.
 */
export function enuToLatLon(
  eastM: number,
  northM: number,
  anchorLat: number,
  anchorLon: number,
): { latDeg: number; lonDeg: number } {
  const [x0, y0, z0] = latLonToEcef(anchorLat, anchorLon);
  const lat0 = anchorLat * DEG2RAD;
  const lon0 = anchorLon * DEG2RAD;
  const sinLat = Math.sin(lat0);
  const cosLat = Math.cos(lat0);
  const sinLon = Math.sin(lon0);
  const cosLon = Math.cos(lon0);

  const dx = -sinLon * eastM - sinLat * cosLon * northM;
  const dy = cosLon * eastM - sinLat * sinLon * northM;
  const dz = cosLat * northM;

  return ecefToLatLon(x0 + dx, y0 + dy, z0 + dz);
}

/** Maps local true-north ENU `(eastM, northM)` directly to `EPSG:3979` `(xM, yM)`. */
export function enuToEpsg3979(
  eastM: number,
  northM: number,
  anchorLat: number,
  anchorLon: number,
): { xM: number; yM: number } {
  const { latDeg, lonDeg } = enuToLatLon(eastM, northM, anchorLat, anchorLon);
  return latLonToEpsg3979(latDeg, lonDeg);
}

/** Maps `EPSG:3979` `(xM, yM)` directly to local true-north ENU `(eastM, northM)`. */
export function epsg3979ToEnu(
  xM: number,
  yM: number,
  anchorLat: number,
  anchorLon: number,
): { eastM: number; northM: number } {
  const { latDeg, lonDeg } = epsg3979ToLatLon(xM, yM);
  return latLonToEnu(latDeg, lonDeg, anchorLat, anchorLon);
}

export type KnownPointOffsetInput =
  | { mode: 'cartesian'; eastM: number; northM: number }
  | { mode: 'polar'; distanceM: number; bearingDeg: number };

/**
 * Computes a target spot `(lat, lon)` and true-north ENU offset `(eastM, northM)`
 * from a known geographic anchor point using either Cartesian `(eastM, northM)` metres
 * or Polar `(distanceM, bearingDeg)` clockwise from true north.
 */
export function computePointFromKnownOffset(
  anchorLat: number,
  anchorLon: number,
  offset: KnownPointOffsetInput,
): { lat: number; lon: number; eastM: number; northM: number } {
  if (!Number.isFinite(anchorLat) || anchorLat < -90 || anchorLat > 90) {
    throw new Error(`Invalid anchorLat=${String(anchorLat)}; expected finite latitude in [-90, 90].`);
  }
  if (!Number.isFinite(anchorLon) || anchorLon < -180 || anchorLon > 180) {
    throw new Error(`Invalid anchorLon=${String(anchorLon)}; expected finite longitude in [-180, 180].`);
  }

  let eastM: number;
  let northM: number;
  if (offset.mode === 'cartesian') {
    if (!Number.isFinite(offset.eastM) || !Number.isFinite(offset.northM)) {
      throw new Error('Cartesian offset requires finite eastM and northM values.');
    }
    eastM = offset.eastM;
    northM = offset.northM;
  } else {
    if (!Number.isFinite(offset.distanceM) || offset.distanceM < 0) {
      throw new Error(`Invalid polar distanceM=${String(offset.distanceM)}; expected finite number >= 0.`);
    }
    if (!Number.isFinite(offset.bearingDeg)) {
      throw new Error(`Invalid polar bearingDeg=${String(offset.bearingDeg)}; expected finite degrees.`);
    }
    const rad = offset.bearingDeg * DEG2RAD;
    eastM = offset.distanceM * Math.sin(rad);
    northM = offset.distanceM * Math.cos(rad);
  }

  const { latDeg, lonDeg } = enuToLatLon(eastM, northM, anchorLat, anchorLon);
  return {
    lat: latDeg,
    lon: lonDeg,
    eastM: Number(eastM.toFixed(4)),
    northM: Number(northM.toFixed(4)),
  };
}

const COMPASS_16 = [
  'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
] as const;

function bearingToCompass16(bearingDeg: number): string {
  const norm = ((bearingDeg % 360) + 360) % 360;
  return COMPASS_16[Math.round(norm / 22.5) % 16]!;
}

export type TrilaterationCandidate = {
  side: 'left' | 'right';
  compassLabel: string; // e.g. 'NNE side', 'SSW side' (direction from A->B chord midpoint)
  lat: number;
  lon: number;
  eastM: number; // relative to Anchor A
  northM: number; // relative to Anchor A
  residualM: number; // max(|dist(P,A) - distAM|, |dist(P,B) - distBM|)
};

export type TrilaterationResult =
  | {
      ok: true;
      baselineM: number;
      tangent: boolean;
      candidates: [TrilaterationCandidate, TrilaterationCandidate];
    }
  | { ok: false; baselineM: number; reason: string };

/**
 * Solves two-distance horizontal trilateration in local true-north ENU anchored at A
 * and converts both circle-circle intersection candidates (`left` and `right` of A->B)
 * back to WGS84 coordinates with forward-projected distance residuals.
 */
export function solveTwoDistanceTrilateration(
  anchorALat: number,
  anchorALon: number,
  distAM: number,
  anchorBLat: number,
  anchorBLon: number,
  distBM: number,
): TrilaterationResult {
  if (
    !Number.isFinite(anchorALat) ||
    anchorALat < -90 ||
    anchorALat > 90 ||
    !Number.isFinite(anchorALon) ||
    anchorALon < -180 ||
    anchorALon > 180 ||
    !Number.isFinite(anchorBLat) ||
    anchorBLat < -90 ||
    anchorBLat > 90 ||
    !Number.isFinite(anchorBLon) ||
    anchorBLon < -180 ||
    anchorBLon > 180
  ) {
    return {
      ok: false,
      baselineM: 0,
      reason: 'Invalid anchor coordinates; expected finite WGS84 latitude and longitude.',
    };
  }

  const bEnu = latLonToEnu(anchorBLat, anchorBLon, anchorALat, anchorALon);
  const bx = bEnu.eastM;
  const by = bEnu.northM;
  const baselineM = Math.hypot(bx, by);

  if (!Number.isFinite(distAM) || distAM <= 0 || !Number.isFinite(distBM) || distBM <= 0) {
    return {
      ok: false,
      baselineM,
      reason: 'Both measured distances (distAM and distBM) must be finite positive numbers.',
    };
  }

  if (baselineM <= 1e-6) {
    return {
      ok: false,
      baselineM,
      reason: 'Anchor A and Anchor B are coincident or too close together (baseline <= 1e-6 m).',
    };
  }

  if (baselineM > distAM + distBM + 1e-3) {
    return {
      ok: false,
      baselineM,
      reason: `Circles do not intersect: Anchor A–B separation (${baselineM.toFixed(2)} m) exceeds distA + distB (${(distAM + distBM).toFixed(2)} m).`,
    };
  }

  if (baselineM < Math.abs(distAM - distBM) - 1e-3) {
    return {
      ok: false,
      baselineM,
      reason: `Circles do not intersect: one circle encloses the other (|distA - distB| = ${Math.abs(distAM - distBM).toFixed(2)} m > baseline ${baselineM.toFixed(2)} m).`,
    };
  }

  const a = (distAM * distAM - distBM * distBM + baselineM * baselineM) / (2 * baselineM);
  const h = Math.sqrt(Math.max(0, distAM * distAM - a * a));
  const tangent = h <= 1e-3;
  const ux = bx / baselineM;
  const uy = by / baselineM;

  const makeCandidate = (
    side: 'left' | 'right',
    px: number,
    py: number,
    sideSign: 1 | -1,
  ): TrilaterationCandidate => {
    const ll = enuToLatLon(px, py, anchorALat, anchorALon);
    const pFromA = latLonToEnu(ll.latDeg, ll.lonDeg, anchorALat, anchorALon);
    const pFromB = latLonToEnu(ll.latDeg, ll.lonDeg, anchorBLat, anchorBLon);
    const errA = Math.abs(Math.hypot(pFromA.eastM, pFromA.northM) - distAM);
    const errB = Math.abs(Math.hypot(pFromB.eastM, pFromB.northM) - distBM);
    const dirE = h > 1e-6 ? px - a * ux : -sideSign * uy;
    const dirN = h > 1e-6 ? py - a * uy : sideSign * ux;
    const compassBearingDeg = Math.atan2(dirE, dirN) * RAD2DEG;
    return {
      side,
      compassLabel: `${bearingToCompass16(compassBearingDeg)} side`,
      lat: ll.latDeg,
      lon: ll.lonDeg,
      eastM: Number(px.toFixed(4)),
      northM: Number(py.toFixed(4)),
      residualM: Number(Math.max(errA, errB).toFixed(6)),
    };
  };

  const left = makeCandidate('left', a * ux - h * uy, a * uy + h * ux, 1);
  const right = makeCandidate('right', a * ux + h * uy, a * uy - h * ux, -1);
  return {
    ok: true,
    baselineM,
    tangent,
    candidates: [left, right],
  };
}
