import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type DayResult,
  type HorizonMask,
  type Observation,
  type Spot,
} from '../../contracts/types';
import { evaluateDay, sunPosition } from '../../src/engine';
import {
  CANOPY_MAP_BUCKETS,
  EPSG3979_CONE_N,
  ZERO_CLEAR_SUN_LABEL,
  analyzeSurface,
  buildSunPathSeries,
  compareGroundTruthEntry,
  computeCanopyHistogram,
  computeLocalTerrainTilt,
  computeSevenDayForecast,
  enuToEpsg3979,
  enuToLatLon,
  epsg3979ConvergenceDeg,
  epsg3979ScaleFactor,
  epsg3979ToEnu,
  epsg3979ToLatLon,
  evaluateGroundTruthSuite,
  findNearestLowCanopySpot,
  formatGroundTruthReport,
  latLonToEnu,
  latLonToEpsg3979,
  localDateTimeToUtcIso,
  maskFromSurface,
  renderCanopyHistogramSvg,
  renderCanopyMapSvg,
  renderHorizonMaskSvg,
  tiltedBeamIrradianceFactor,
  type AzimuthHorizonBin,
  type GroundTruthEntry,
  type LocalTerrainTilt,
  type LowCanopySnapResult,
  type SpotSevenDayRow,
  type SurfaceGrid,
} from '../../src/geodata';
import { noaaSunPosition } from './independentSolar';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const EARTH_CURV_EFFECTIVE_R_M = 7_430_000;

// Public Picton Town reference coordinate (from contracts/fixtures/picton_reference.json)
const PICTON_SPOT: Spot = {
  id: 'picton-ref',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

// ============================================================================
// Independent Reference Implementations (zero shared code with /src/geodata)
// ============================================================================

// GRS80 ellipsoid + EPSG:3979 Canada Atlas Lambert via Snyder (1987) isometric latitude psi
const IND_GRS80_A = 6_378_137.0;
const IND_GRS80_F = 1 / 298.257222101;
const IND_GRS80_E2 = IND_GRS80_F * (2 - IND_GRS80_F);
const IND_GRS80_E = Math.sqrt(IND_GRS80_E2);

function isometricLat(latRad: number): number {
  const es = IND_GRS80_E * Math.sin(latRad);
  return (
    Math.log(Math.tan(Math.PI / 4 + latRad / 2)) -
    0.5 * IND_GRS80_E * Math.log((1 + es) / (1 - es))
  );
}

function meridianM(latRad: number): number {
  const s = Math.sin(latRad);
  return Math.cos(latRad) / Math.sqrt(1 - IND_GRS80_E2 * s * s);
}

const IND_PHI1 = 49 * D2R;
const IND_PHI2 = 77 * D2R;
const IND_PHI0 = 49 * D2R;
const IND_LAM0 = -95 * D2R;
const IND_M1 = meridianM(IND_PHI1);
const IND_M2 = meridianM(IND_PHI2);
const IND_PSI1 = isometricLat(IND_PHI1);
const IND_PSI2 = isometricLat(IND_PHI2);
const IND_PSI0 = isometricLat(IND_PHI0);

// Algebraically distinct formulation using isometric latitude psi: t = exp(-psi)
const IND_N = (Math.log(IND_M1) - Math.log(IND_M2)) / (IND_PSI2 - IND_PSI1);
const IND_T1 = Math.exp(-IND_PSI1);
const IND_T0 = Math.exp(-IND_PSI0);
const IND_F = IND_M1 / (IND_N * Math.pow(IND_T1, IND_N));
const IND_RHO0 = IND_GRS80_A * IND_F * Math.pow(IND_T0, IND_N);

function indWrapLon(lonDeg: number): number {
  return ((((lonDeg + 180) % 360) + 360) % 360) - 180;
}

function indLatLonToEpsg3979(latDeg: number, lonDeg: number): { x: number; y: number } {
  const phi = latDeg * D2R;
  const lam = indWrapLon(lonDeg) * D2R;
  const t = Math.exp(-isometricLat(phi));
  const rho = IND_GRS80_A * IND_F * Math.pow(t, IND_N);
  const theta = IND_N * (lam - IND_LAM0);
  return {
    x: rho * Math.sin(theta),
    y: IND_RHO0 - rho * Math.cos(theta),
  };
}

function indEpsg3979ScaleFactor(latDeg: number): number {
  const phi = latDeg * D2R;
  const t = Math.exp(-isometricLat(phi));
  const rho = IND_GRS80_A * IND_F * Math.pow(t, IND_N);
  return (rho * IND_N) / (IND_GRS80_A * meridianM(phi));
}

function indEpsg3979ToLatLon(x: number, y: number): { latDeg: number; lonDeg: number } {
  const dy = IND_RHO0 - y;
  const rho = Math.hypot(x, dy);
  const theta = Math.atan2(x, dy);
  const lonRad = IND_LAM0 + theta / IND_N;
  const t = Math.pow(rho / (IND_GRS80_A * IND_F), 1 / IND_N);
  const targetPsi = -Math.log(t);
  // Newton-Raphson inversion of isometric latitude psi(phi)
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 10; i++) {
    const sinP = Math.sin(phi);
    const dPsiDPhi =
      (1 - IND_GRS80_E2) / (Math.cos(phi) * (1 - IND_GRS80_E2 * sinP * sinP));
    const err = isometricLat(phi) - targetPsi;
    phi -= err / dPsiDPhi;
    if (Math.abs(err) < 1e-14) break;
  }
  return { latDeg: phi * R2D, lonDeg: indWrapLon(lonRad * R2D) };
}

/** Independent Vincenty inverse geodesic distance + initial forward azimuth on GRS80. */
function indVincentyInverse(
  lat1Deg: number,
  lon1Deg: number,
  lat2Deg: number,
  lon2Deg: number,
): { distM: number; fwdAzDeg: number } {
  const b = IND_GRS80_A * (1 - IND_GRS80_F);
  const U1 = Math.atan((1 - IND_GRS80_F) * Math.tan(lat1Deg * D2R));
  const U2 = Math.atan((1 - IND_GRS80_F) * Math.tan(lat2Deg * D2R));
  const L = indWrapLon(lon2Deg - lon1Deg) * D2R;
  const sinU1 = Math.sin(U1);
  const cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2);
  const cosU2 = Math.cos(U2);

  let lam = L;
  let sinSigma = 0;
  let cosSigma = 0;
  let sigma = 0;
  let cosSqAlpha = 0;
  let cos2SigmaM = 0;
  let sinLam = 0;
  let cosLam = 0;

  for (let i = 0; i < 100; i++) {
    sinLam = Math.sin(lam);
    cosLam = Math.cos(lam);
    sinSigma = Math.hypot(
      cosU2 * sinLam,
      cosU1 * sinU2 - sinU1 * cosU2 * cosLam,
    );
    if (sinSigma === 0) return { distM: 0, fwdAzDeg: 0 };
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLam;
    sigma = Math.atan2(sinSigma, cosSigma);
    const sinAlpha = (cosU1 * cosU2 * sinLam) / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cosSqAlpha !== 0 ? cosSigma - (2 * sinU1 * sinU2) / cosSqAlpha : 0;
    const C =
      (IND_GRS80_F / 16) * cosSqAlpha * (4 + IND_GRS80_F * (4 - 3 * cosSqAlpha));
    const prevLam = lam;
    lam =
      L +
      (1 - C) *
        IND_GRS80_F *
        sinAlpha *
        (sigma +
          C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
    if (Math.abs(lam - prevLam) < 1e-13) break;
  }

  const uSq = (cosSqAlpha * (IND_GRS80_A * IND_GRS80_A - b * b)) / (b * b);
  const A =
    1 + (uSq / 16384) * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = (uSq / 1024) * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const dSigma =
    B *
    sinSigma *
    (cos2SigmaM +
      (B / 4) *
        (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) -
          (B / 6) *
            cos2SigmaM *
            (-3 + 4 * sinSigma * sinSigma) *
            (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  const distM = b * A * (sigma - dSigma);
  const fwdAzRad = Math.atan2(
    cosU2 * sinLam,
    cosU1 * sinU2 - sinU1 * cosU2 * cosLam,
  );
  return { distM, fwdAzDeg: ((fwdAzRad * R2D) % 360 + 360) % 360 };
}

function indLatLonToEnu(
  latDeg: number,
  lonDeg: number,
  anchorLatDeg: number,
  anchorLonDeg: number,
): { eastM: number; northM: number } {
  const toXyz = (la: number, lo: number): [number, number, number] => {
    const p = la * D2R;
    const l = lo * D2R;
    const s = Math.sin(p);
    const c = Math.cos(p);
    const N = IND_GRS80_A / Math.sqrt(1 - IND_GRS80_E2 * s * s);
    return [N * c * Math.cos(l), N * c * Math.sin(l), N * (1 - IND_GRS80_E2) * s];
  };
  const [x, y, z] = toXyz(latDeg, lonDeg);
  const [x0, y0, z0] = toXyz(anchorLatDeg, anchorLonDeg);
  const dx = x - x0;
  const dy = y - y0;
  const dz = z - z0;
  const p0 = anchorLatDeg * D2R;
  const l0 = anchorLonDeg * D2R;
  return {
    eastM: -Math.sin(l0) * dx + Math.cos(l0) * dy,
    northM:
      -Math.sin(p0) * Math.cos(l0) * dx -
      Math.sin(p0) * Math.sin(l0) * dy +
      Math.cos(p0) * dz,
  };
}

/** Independent 3D spherical dot-product multiplier for tilted ground plane. */
function indTiltedBeamFactor3D(
  sunAzDeg: number,
  sunElDeg: number,
  slopeDeg: number,
  aspectDeg: number,
): number {
  if (sunElDeg <= 0) return 0;
  const el = sunElDeg * D2R;
  const az = sunAzDeg * D2R;
  const b = slopeDeg * D2R;
  const a = aspectDeg * D2R;

  // Plane unit normal (tilted away from +Up toward downhill aspectDeg)
  const nx = Math.sin(b) * Math.sin(a);
  const ny = Math.sin(b) * Math.cos(a);
  const nz = Math.cos(b);

  // Sun unit vector in (East, North, Up)
  const sx = Math.cos(el) * Math.sin(az);
  const sy = Math.cos(el) * Math.cos(az);
  const sz = Math.sin(el);

  const cosThetaI = nx * sx + ny * sy + nz * sz;
  if (cosThetaI <= 0) return 0;
  return cosThetaI / Math.max(0.05, sz);
}

function makeEnuGrid(
  halfSpanM: number,
  cellSizeM: number,
  fillFn: (eastM: number, northM: number) => number,
  opts: {
    anchorLat?: number;
    anchorLon?: number;
    nodataValue?: number;
    datasetId?: string;
  } = {},
): SurfaceGrid {
  const width = Math.round((2 * halfSpanM) / cellSizeM) + 1;
  const height = width;
  const data = new Float32Array(width * height);
  const originXM = -halfSpanM;
  const originYM = halfSpanM;

  for (let r = 0; r < height; r++) {
    const northM = originYM - r * cellSizeM;
    for (let c = 0; c < width; c++) {
      const eastM = originXM + c * cellSizeM;
      data[r * width + c] = fillFn(eastM, northM);
    }
  }

  return {
    width,
    height,
    cellSizeM,
    originXM,
    originYM,
    anchorLat: opts.anchorLat ?? PICTON_SPOT.lat,
    anchorLon: opts.anchorLon ?? PICTON_SPOT.lon,
    crs: 'local-enu',
    data,
    nodataValue: opts.nodataValue,
    datasetId: opts.datasetId,
  };
}

function azDiffDeg(a: number, b: number): number {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

function getLocalWallClock(epochMs: number, tz: string): { date: string; hhmm: string } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const m = new Map(fmt.formatToParts(epochMs).map((p) => [p.type, p.value]));
  const hh = m.get('hour') === '24' ? '00' : m.get('hour')!;
  return {
    date: `${m.get('year')}-${m.get('month')}-${m.get('day')}`,
    hhmm: `${hh}:${m.get('minute')}`,
  };
}

// ============================================================================
// 1. CRS & Convergence (src/geodata/crs.ts)
// ============================================================================

describe('Independent Verification — Phase 3A Geodata', () => {
  it('3A.1 CRS: EPSG:3979 LCC cone constant, convergence, scale, round-trips, ENU sub-cm 2 km, and STAC corners', () => {
    // 1a. Independent isometric-latitude Lambert cone constant n ≈ 0.90079
    expect(Math.abs(EPSG3979_CONE_N - IND_N)).toBeLessThan(1e-12);
    expect(Math.abs(EPSG3979_CONE_N - 0.90079)).toBeLessThan(1e-4);

    // 1b. Grid convergence at -77.08° (+16.14° ± 0.05°), plus finite-difference true-north check
    const conv = epsg3979ConvergenceDeg(-77.08);
    const expectedConv = IND_N * (-77.08 - -95);
    expect(Math.abs(conv - 16.14)).toBeLessThan(0.05);
    expect(Math.abs(conv - expectedConv)).toBeLessThan(1e-9);

    const p0 = latLonToEpsg3979(44.0, -77.08);
    const pNorth = latLonToEpsg3979(44.01, -77.08);
    // +Y grid axis is rotated clockwise of true north by +gamma, so moving true north goes -gamma in grid
    const fdConvDeg = -Math.atan2(pNorth.xM - p0.xM, pNorth.yM - p0.yM) * R2D;
    expect(Math.abs(fdConvDeg - conv)).toBeLessThan(0.01);

    // 1c. Scale factor vs independent Snyder LCC formula and finite-difference Vincenty arc length
    const k44 = epsg3979ScaleFactor(44.0);
    const indK44 = indEpsg3979ScaleFactor(44.0);
    const pEast = latLonToEpsg3979(44.0, -77.07);
    const gridDist = Math.hypot(pEast.xM - p0.xM, pEast.yM - p0.yM);
    const geoDist = indVincentyInverse(44.0, -77.08, 44.0, -77.07).distM;
    const fdScale = gridDist / geoDist;
    expect(Math.abs(k44 - indK44)).toBeLessThan(1e-12);
    expect(Math.abs(k44 - fdScale)).toBeLessThan(1e-4);
    expect(Math.abs(epsg3979ScaleFactor(49.0) - 1.0)).toBeLessThan(1e-12); // standard parallel 49°N
    expect(epsg3979ScaleFactor(63.0)).toBeLessThan(1.0); // between 49°N and 77°N standard parallels

    // 1d. Forward/inverse round-trip (< 1e-6°) and cross-check vs independent Snyder LCC (< 1 mm)
    const testCoords = [
      { lat: 44.0084, lon: -77.1406 }, // Picton
      { lat: 45.4215, lon: -75.6972 }, // Ottawa
      { lat: 49.0, lon: -95.0 }, // LCC origin
      { lat: 77.0, lon: -135.0 }, // High Arctic standard parallel
      { lat: 47.5615, lon: -52.7126 }, // St. John's
      { lat: 49.2827, lon: -123.1207 }, // Vancouver
      { lat: 60.7212, lon: -135.0568 }, // Whitehorse
    ];
    let maxRtDeg = 0;
    let maxIndProjErrM = 0;
    for (const c of testCoords) {
      const fwd = latLonToEpsg3979(c.lat, c.lon);
      const indFwd = indLatLonToEpsg3979(c.lat, c.lon);
      const indDiff = Math.hypot(fwd.xM - indFwd.x, fwd.yM - indFwd.y);
      maxIndProjErrM = Math.max(maxIndProjErrM, indDiff);
      expect(indDiff).toBeLessThan(1e-3);

      const inv = epsg3979ToLatLon(fwd.xM, fwd.yM);
      const indInv = indEpsg3979ToLatLon(fwd.xM, fwd.yM);
      const rtErr = Math.max(
        Math.abs(inv.latDeg - c.lat),
        azDiffDeg(inv.lonDeg, c.lon),
      );
      maxRtDeg = Math.max(maxRtDeg, rtErr);
      expect(rtErr).toBeLessThan(1e-6);
      expect(Math.abs(inv.latDeg - indInv.latDeg)).toBeLessThan(1e-9);
    }

    // 1e. ENU round-trip sub-cm over 2 km in 8 directions + Vincenty geodesic check
    let maxEnuRtErrM = 0;
    let maxEnuTo3979RtErrM = 0;
    let maxVincentyAzErrDeg = 0;
    for (let k = 0; k < 8; k++) {
      const azDeg = k * 45;
      const eastIn = 2000 * Math.sin(azDeg * D2R);
      const northIn = 2000 * Math.cos(azDeg * D2R);

      const ll = enuToLatLon(eastIn, northIn, PICTON_SPOT.lat, PICTON_SPOT.lon);
      const enuBack = latLonToEnu(ll.latDeg, ll.lonDeg, PICTON_SPOT.lat, PICTON_SPOT.lon);
      const rtErrM = Math.hypot(enuBack.eastM - eastIn, enuBack.northM - northIn);
      maxEnuRtErrM = Math.max(maxEnuRtErrM, rtErrM);
      expect(rtErrM).toBeLessThan(0.01); // < 1 cm over 2 km

      const p3979 = enuToEpsg3979(eastIn, northIn, PICTON_SPOT.lat, PICTON_SPOT.lon);
      const enuFrom3979 = epsg3979ToEnu(
        p3979.xM,
        p3979.yM,
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
      );
      const err3979M = Math.hypot(enuFrom3979.eastM - eastIn, enuFrom3979.northM - northIn);
      maxEnuTo3979RtErrM = Math.max(maxEnuTo3979RtErrM, err3979M);
      expect(err3979M).toBeLessThan(0.01);

      const vin = indVincentyInverse(
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        ll.latDeg,
        ll.lonDeg,
      );
      expect(Math.abs(vin.distM - 2000)).toBeLessThan(0.05);
      const azErr = azDiffDeg(vin.fwdAzDeg, azDeg);
      maxVincentyAzErrDeg = Math.max(maxVincentyAzErrDeg, azErr);
      expect(azErr).toBeLessThan(0.02);
    }

    // 1f. NRCan STAC proj:geometry corner check (< 2 m, skipping gracefully if absent)
    const stacPath = resolve(process.cwd(), 'data/geodata/stac_probe.json');
    let maxStacCornerErrM = -1;
    let stacCornerCount = 0;
    if (existsSync(stacPath)) {
      type StacFeature = {
        id: string;
        geometry?: { coordinates?: number[][][] };
        properties?: {
          'proj:epsg'?: number;
          'proj:geometry'?: { coordinates?: number[][][] };
        };
      };
      const stac = JSON.parse(readFileSync(stacPath, 'utf8')) as {
        hrdemLidar?: { body?: { features?: StacFeature[] } };
        hrdemMosaic1m?: { body?: { features?: StacFeature[] } };
      };
      const features = [
        ...(stac.hrdemLidar?.body?.features ?? []),
        ...(stac.hrdemMosaic1m?.body?.features ?? []),
      ];
      expect(features.length).toBeGreaterThan(0);

      maxStacCornerErrM = 0;
      for (const feat of features) {
        const llRing = feat.geometry?.coordinates?.[0];
        const projRing = feat.properties?.['proj:geometry']?.coordinates?.[0];
        if (!llRing || !projRing || feat.properties?.['proj:epsg'] !== 3979) continue;

        for (const [lon, lat] of llRing.slice(0, 4)) {
          const got = latLonToEpsg3979(lat!, lon!);
          // Match nearest corner (8_2-mosaic-1m orders vertices differently than hrdemLidar)
          let bestDist = Infinity;
          for (const [px, py] of projRing.slice(0, 4)) {
            const d = Math.hypot(got.xM - px!, got.yM - py!);
            if (d < bestDist) bestDist = d;
          }
          maxStacCornerErrM = Math.max(maxStacCornerErrM, bestDist);
          stacCornerCount++;
          expect(bestDist, `STAC corner err on ${feat.id}`).toBeLessThan(2.0);
        }
      }
    }

    console.info(
      `[verify 3A.1 crs] n=${EPSG3979_CONE_N.toFixed(6)} conv(-77.08)=${conv.toFixed(3)}deg k44=${k44.toFixed(6)} maxRtDeg=${maxRtDeg.toExponential(2)} maxIndProjErr=${maxIndProjErrM.toExponential(2)}m maxEnuRt2km=${(maxEnuRtErrM * 1000).toFixed(3)}mm max3979EnuRt=${(maxEnuTo3979RtErrM * 1000).toFixed(3)}mm maxVinAzErr=${maxVincentyAzErrDeg.toFixed(4)}deg stacCorners=${stacCornerCount} maxStacErr=${maxStacCornerErrM >= 0 ? maxStacCornerErrM.toFixed(3) : 'skipped'}m`,
    );
  });

  // ============================================================================
  // 2. Two-Zone Ray-Marcher + Q2 Physics (src/geodata/raymarch.ts)
  // ============================================================================

  it('3A.2a Default hEyeM = 0.4 m (even with spot.heightAboveGroundM = 0) and 3x3 mean z_ground', () => {
    // DTM is 100 m everywhere except center pixel has +9 m spike (109 m) -> 3x3 mean = 101.0 m
    const dtmSpike = makeEnuGrid(60, 1, (e, n) =>
      Math.abs(e) < 0.5 && Math.abs(n) < 0.5 ? 109.0 : 100.0,
    );
    // Wall 20 m North with top at 111.4 m (canopy = 11.4 m >= 1.5 m)
    const dsmWall = makeEnuGrid(60, 1, (e, n) => {
      if (Math.abs(e) < 0.5 && Math.abs(n) < 0.5) return 109.0;
      if (Math.abs(e) <= 3.5 && Math.abs(n - 20) < 0.5) return 111.4;
      return 100.0;
    });

    // Spot explicitly sets heightAboveGroundM = 0; ray-marcher MUST still default hEyeM to 0.4 m
    const resDefault = analyzeSurface(PICTON_SPOT, dsmWall, dtmSpike, {
      radiusM: 50,
      terrainRadiusM: 50,
      spotErrorM: 0,
      includeEarthCurvature: false,
    });
    expect(resDefault.hEyeM).toBe(0.4);
    expect(resDefault.spotGroundSampleCount).toBe(9);
    expect(resDefault.spotGroundElevM).toBeCloseTo(101.0, 6);

    // Analytical expected: z_eye = 101.0 + 0.4 = 101.4 -> relH = 111.4 - 101.4 = 10.0 m at 20 m
    const expectedAngleDeg = Math.atan2(10.0, 20.0) * R2D; // 26.56505°
    expect(resDefault.bins[0]!.combinedElDeg).toBeCloseTo(expectedAngleDeg, 2);
    expect(resDefault.bins[0]!.dsmLocalElDeg).toBeCloseTo(expectedAngleDeg, 2);

    // Also test maskFromSurface spec signature with default hEyeM
    const obsDefault = maskFromSurface(PICTON_SPOT, dsmWall, dtmSpike, 50, undefined, {
      terrainRadiusM: 50,
    });
    expect(obsDefault).toHaveLength(360);
    expect(obsDefault[0]!.leaf).toBe('unknown');
    expect(obsDefault[0]!.kind).toBe('geodata');
    // Even with ±2 m stencil, North bin brackets ~26.5° (never 5.7° from center spike)
    expect(obsDefault[0]!.maskElDeg!).toBeGreaterThan(20);
    expect(obsDefault[0]!.maskElDeg!).toBeLessThan(33);

    // Explicit hEyeM = 1.5 m lowers angle to atan2(111.4 - 102.5, 20) = 23.988°
    const obsTall = maskFromSurface(PICTON_SPOT, dsmWall, dtmSpike, 50, 1.5, {
      terrainRadiusM: 50,
      spotErrorM: 0,
      includeEarthCurvature: false,
    });
    expect(obsTall[0]!.maskElDeg!).toBeCloseTo(Math.atan2(8.9, 20.0) * R2D, 1);

    // Single-pixel depression (-9 m -> 91 m -> 3x3 mean = 99 m) + nodata center (8 valid -> 100 m)
    const dtmDip = makeEnuGrid(20, 1, (e, n) =>
      Math.abs(e) < 0.5 && Math.abs(n) < 0.5 ? 91.0 : 100.0,
    );
    const resDip = analyzeSurface(PICTON_SPOT, dtmDip, dtmDip, {
      radiusM: 15,
      terrainRadiusM: 15,
      spotErrorM: 0,
    });
    expect(resDip.spotGroundElevM).toBeCloseTo(99.0, 6);
    expect(resDip.spotGroundSampleCount).toBe(9);

    const dtmNodataCenter = makeEnuGrid(
      20,
      1,
      (e, n) => (Math.abs(e) < 0.5 && Math.abs(n) < 0.5 ? -9999 : 100.0),
      { nodataValue: -9999 },
    );
    const resNodata = analyzeSurface(PICTON_SPOT, dtmNodataCenter, dtmNodataCenter, {
      radiusM: 15,
      terrainRadiusM: 15,
      spotErrorM: 0,
    });
    expect(resNodata.spotGroundElevM).toBeCloseTo(100.0, 6);
    expect(resNodata.spotGroundSampleCount).toBe(8);

    console.info(
      `[verify 3A.2a hEye+3x3] hEye=${resDefault.hEyeM}m spike3x3=${resDefault.spotGroundElevM.toFixed(2)}m angle0=${resDefault.bins[0]!.combinedElDeg.toFixed(2)}deg(exp ${expectedAngleDeg.toFixed(2)}) dip3x3=${resDip.spotGroundElevM.toFixed(2)}m nodataSamples=${resNodata.spotGroundSampleCount}`,
    );
  });

  it('3A.2b Terrain-only < 3 m skip, DSM < 3 m canopy >= 1.5 m filter, and Zone 2 DSM vs DTM separation', () => {
    // 1. Terrain-only < 3 m skip + 15 m distant bluff at 600 m South in farDtm
    const dtm1m = makeEnuGrid(110, 1, (e, n) => {
      // Steep 1.4 m bank at d = 2 m South (outside 3x3 spot box [-1..1])
      // Without minTerrainDistanceM=3.0, this would yield atan((1.4-0.4)/2) = 26.57°
      if (Math.abs(e) <= 2.5 && Math.abs(n + 2) < 0.5) return 1.4;
      return 0.0;
    });
    const dsm1m = makeEnuGrid(110, 1, (e, n) => {
      // Bare bank South (DSM - DTM = 0 < 1.5 m)
      if (Math.abs(e) <= 2.5 && Math.abs(n + 2) < 0.5) return 1.4;
      // East d = 2 m: 1.0 m low shrub/bump (DSM - DTM = 1.0 < 1.5 m) -> MUST be ignored
      if (Math.abs(e - 2) < 0.5 && Math.abs(n) < 0.5) return 1.0;
      // West d = 2 m: 4.0 m tree (DSM - DTM = 4.0 >= 1.5 m) -> MUST be counted
      if (Math.abs(e + 2) < 0.5 && Math.abs(n) < 0.5) return 4.0;
      return 0.0;
    });

    const farDtm = makeEnuGrid(700, 2, (e, n) => {
      // 15 m bluff at 600 m..640 m South
      if (Math.abs(e) <= 80 && n <= -600 && n >= -640) return 15.0;
      return 0.0;
    });
    const farDsm = makeEnuGrid(700, 2, (e, n) => {
      // Copy distant South bluff into farDsm too, PLUS add a 25 m canopy-only block at 150 m East
      if (Math.abs(e) <= 80 && n <= -600 && n >= -640) return 15.0;
      if (e >= 150 && e <= 160 && Math.abs(n) <= 12) return 25.0;
      return 0.0;
    });

    const res = analyzeSurface(PICTON_SPOT, dsm1m, dtm1m, {
      farDsm,
      farDtm,
      radiusM: 100,
      terrainRadiusM: 700,
    });

    expect(res.spotGroundElevM).toBeCloseTo(0, 6);
    expect(res.assumptions.minTerrainDistanceM).toBe(3.0);
    expect(res.assumptions.nearCanopyMinM).toBe(1.5);

    // South (180°): < 3 m bank (~26.6°) skipped; 15 m bluff at 600 m resolved accurately
    const curv600 = (600 * 600) / (2 * EARTH_CURV_EFFECTIVE_R_M);
    const expBluffDeg = Math.atan2(15.0 - 0.4 - curv600, 600) * R2D; // ~1.3916°
    expect(res.bins[180]!.terrainElDeg).toBeCloseTo(expBluffDeg, 1);
    expect(res.bins[180]!.terrainElDeg).toBeLessThan(3.0);
    expect(res.terrainMask.lo[180]!).toBeLessThanOrEqual(expBluffDeg + 0.05);
    expect(res.terrainMask.hi[180]!).toBeGreaterThanOrEqual(expBluffDeg - 0.05);
    expect(res.bins[180]!.combinedElDeg).toBeCloseTo(expBluffDeg, 1);

    // East (90°): < 3 m 1.0 m bump ignored; 25 m canopy at 150 m in farDsm captured (~9.3° on 2 m step d=151 m) while terrainMask stays 0°
    const curv150 = (150 * 150) / (2 * EARTH_CURV_EFFECTIVE_R_M);
    const expZone2East150Deg = Math.atan2(25.0 - 0.4 - curv150, 150) * R2D; // 9.313°
    const curv151 = (151 * 151) / (2 * EARTH_CURV_EFFECTIVE_R_M);
    const expZone2Step151Deg = Math.atan2(25.0 - 0.4 - curv151, 151) * R2D; // 9.252°
    expect(res.bins[90]!.dsmLocalElDeg).toBe(0);
    expect(res.bins[90]!.terrainElDeg).toBe(0);
    expect(res.terrainMask.hi[90]!).toBe(0);
    expect(Math.abs(res.bins[90]!.combinedElDeg - expZone2East150Deg)).toBeLessThan(0.1);
    expect(res.bins[90]!.combinedElDeg).toBeCloseTo(expZone2Step151Deg, 2);
    expect(res.bins[90]!.dominantZone).toBe('dsm-2km');

    // West (270°): 4.0 m tree at d = 2 m IS counted (~60.95°), while terrainMask remains 0°
    const expTreeWestDeg = Math.atan2(4.0 - 0.4, 2.0) * R2D; // 60.945°
    expect(res.bins[270]!.combinedElDeg).toBeCloseTo(expTreeWestDeg, 1);
    expect(res.bins[270]!.dsmLocalElDeg).toBeCloseTo(expTreeWestDeg, 1);
    expect(res.bins[270]!.terrainElDeg).toBe(0);

    // Exact boundary check on nearCanopyMinM (1.49 m ignored vs 1.50 m counted) with spotErrorM = 0
    const dtmFlat = makeEnuGrid(20, 1, () => 0);
    const dsmThreshold = makeEnuGrid(20, 1, (e, n) => {
      if (Math.abs(e) < 0.5 && Math.abs(n - 2) < 0.5) return 1.49; // North < 1.5
      if (Math.abs(e - 2) < 0.5 && Math.abs(n) < 0.5) return 1.5; // East == 1.5
      return 0;
    });
    const resThresh = analyzeSurface(PICTON_SPOT, dsmThreshold, dtmFlat, {
      radiusM: 15,
      terrainRadiusM: 15,
      spotErrorM: 0,
      includeEarthCurvature: false,
    });
    expect(resThresh.bins[0]!.combinedElDeg).toBe(0);
    expect(resThresh.bins[90]!.combinedElDeg).toBeCloseTo(Math.atan2(1.5 - 0.4, 2.0) * R2D, 1);

    console.info(
      `[verify 3A.2b zones+filters] southTerrain=${res.bins[180]!.terrainElDeg.toFixed(2)}deg(exp ${expBluffDeg.toFixed(2)}) eastLocal=${res.bins[90]!.dsmLocalElDeg.toFixed(2)} eastCombined=${res.bins[90]!.combinedElDeg.toFixed(2)}deg(step151 exp ${expZone2Step151Deg.toFixed(2)}) eastTerrain=${res.bins[90]!.terrainElDeg.toFixed(2)} westTree=${res.bins[270]!.combinedElDeg.toFixed(2)}deg(exp ${expTreeWestDeg.toFixed(2)})`,
    );
  });

  it('3A.2c EPSG:3979 grid convergence places TRUE NORTH obstacle at 0° (not 16°/344°) and wraps cleanly at 0°/360°', () => {
    const anchorProj = indLatLonToEpsg3979(PICTON_SPOT.lat, PICTON_SPOT.lon);
    const originXM = Math.round(anchorProj.x) - 80;
    const originYM = Math.round(anchorProj.y) + 80;
    const width = 161;
    const height = 161;

    // Independent true-north 40 m offset on GRS80 ellipsoid (constant longitude = PICTON_SPOT.lon)
    const latRad = PICTON_SPOT.lat * D2R;
    const sinLat = Math.sin(latRad);
    const mRadius =
      (IND_GRS80_A * (1 - IND_GRS80_E2)) / Math.pow(1 - IND_GRS80_E2 * sinLat * sinLat, 1.5);
    const obsLatDeg = PICTON_SPOT.lat + (40.0 / mRadius) * R2D;
    const obsTrueNorthProj = indLatLonToEpsg3979(obsLatDeg, PICTON_SPOT.lon);

    const dtm3979: SurfaceGrid = {
      width,
      height,
      cellSizeM: 1,
      originXM,
      originYM,
      anchorLat: PICTON_SPOT.lat,
      anchorLon: PICTON_SPOT.lon,
      crs: 'epsg3979',
      data: new Float32Array(width * height).fill(50.0),
    };
    const dsmTrueNorthData = new Float32Array(width * height).fill(50.0);
    const dsmGridNorthData = new Float32Array(width * height).fill(50.0);

    for (let r = 0; r < height; r++) {
      const y = originYM - r;
      for (let c = 0; c < width; c++) {
        const x = originXM + c;
        // 30 m tower at TRUE NORTH (x = obsTrueNorthProj.x, y = obsTrueNorthProj.y)
        if (Math.hypot(x - obsTrueNorthProj.x, y - obsTrueNorthProj.y) <= 1.2) {
          dsmTrueNorthData[r * width + c] = 80.0;
        }
        // Control tower aligned to EPSG:3979 +Y axis (not true north!) -> should sit near +16.1°
        if (Math.hypot(x - anchorProj.x, y - (anchorProj.y + 40)) <= 1.2) {
          dsmGridNorthData[r * width + c] = 80.0;
        }
      }
    }

    const resTrueNorth = analyzeSurface(
      PICTON_SPOT,
      { ...dtm3979, data: dsmTrueNorthData },
      dtm3979,
      { radiusM: 70, terrainRadiusM: 70, spotErrorM: 0, includeEarthCurvature: false },
    );
    const peakTrueNorthBin = resTrueNorth.bins.reduce((best, b) =>
      b.combinedElDeg > best.combinedElDeg ? b : best,
    );
    expect(azDiffDeg(peakTrueNorthBin.azDeg, 0)).toBeLessThanOrEqual(1);
    expect(resTrueNorth.bins[0]!.combinedElDeg).toBeGreaterThan(34);
    expect(resTrueNorth.bins[16]!.combinedElDeg).toBe(0);
    expect(resTrueNorth.bins[344]!.combinedElDeg).toBe(0);

    // Control: grid-+Y tower MUST appear near +16.1° (proving convergence sign is not inverted)
    const resGridNorth = analyzeSurface(
      PICTON_SPOT,
      { ...dtm3979, data: dsmGridNorthData },
      dtm3979,
      { radiusM: 70, terrainRadiusM: 70, spotErrorM: 0, includeEarthCurvature: false },
    );
    const peakGridNorthBin = resGridNorth.bins.reduce((best, b) =>
      b.combinedElDeg > best.combinedElDeg ? b : best,
    );
    expect(peakGridNorthBin.azDeg).toBeGreaterThanOrEqual(15);
    expect(peakGridNorthBin.azDeg).toBeLessThanOrEqual(17);
    expect(resGridNorth.bins[0]!.combinedElDeg).toBe(0);

    // Azimuth wrap continuity around 359° -> 0° -> 1° on an ENU wall spanning North
    const dtmWrap = makeEnuGrid(30, 1, () => 0);
    const dsmWrap = makeEnuGrid(30, 1, (e, n) =>
      Math.abs(n - 20) < 0.5 && Math.abs(e) <= 2.5 ? 10.4 : 0,
    );
    const resWrap = analyzeSurface(PICTON_SPOT, dsmWrap, dtmWrap, {
      radiusM: 25,
      terrainRadiusM: 25,
      spotErrorM: 0,
      includeEarthCurvature: false,
    });
    const expWall = Math.atan2(10.0, 20.0) * R2D;
    for (const az of [358, 359, 0, 1, 2]) {
      expect(resWrap.bins[az]!.combinedElDeg).toBeCloseTo(expWall, 0);
    }

    console.info(
      `[verify 3A.2c epsg3979+wrap] trueNorthPeakAz=${peakTrueNorthBin.azDeg}deg(${peakTrueNorthBin.combinedElDeg.toFixed(1)}deg) gridNorthControlPeakAz=${peakGridNorthBin.azDeg}deg wrap359/0/1=${resWrap.bins[359]!.combinedElDeg.toFixed(1)}/${resWrap.bins[0]!.combinedElDeg.toFixed(1)}/${resWrap.bins[1]!.combinedElDeg.toFixed(1)}`,
    );
  });

  it('3A.2d Local 5 m DTM tilt (ENU & EPSG:3979) and tiltedBeamIrradianceFactor vs 3D dot product', () => {
    // Plane A: exact 10.0° slope facing 180.0° South -> uphill North (+N)
    const dtmSouth10 = makeEnuGrid(20, 1, (_e, n) => 100 + Math.tan(10 * D2R) * n);
    const tiltA = computeLocalTerrainTilt(PICTON_SPOT, dtmSouth10, 5);
    expect(Math.abs(tiltA.slopeDeg - 10.0)).toBeLessThanOrEqual(0.1);
    expect(azDiffDeg(tiltA.aspectDeg, 180.0)).toBeLessThanOrEqual(0.1);

    // Plane B: exact 12.7° slope facing 18.0° NNE -> downhill along (sin 18°, cos 18°)
    const slopeB = 12.7;
    const aspectB = 18.0;
    const dtmNneEnu = makeEnuGrid(
      20,
      1,
      (e, n) =>
        100 -
        Math.tan(slopeB * D2R) *
          (e * Math.sin(aspectB * D2R) + n * Math.cos(aspectB * D2R)),
    );
    const tiltBEnu = computeLocalTerrainTilt(PICTON_SPOT, dtmNneEnu, 5);
    expect(Math.abs(tiltBEnu.slopeDeg - slopeB)).toBeLessThanOrEqual(0.1);
    expect(azDiffDeg(tiltBEnu.aspectDeg, aspectB)).toBeLessThanOrEqual(0.1);

    // Plane B in EPSG:3979 constructed solely with independent Snyder LCC + independent ECEF->ENU
    const anchorProj = indLatLonToEpsg3979(PICTON_SPOT.lat, PICTON_SPOT.lon);
    const originXM = Math.round(anchorProj.x) - 20;
    const originYM = Math.round(anchorProj.y) + 20;
    const size = 41;
    const plane3979Data = new Float32Array(size * size);
    for (let r = 0; r < size; r++) {
      const y = originYM - r;
      for (let c = 0; c < size; c++) {
        const x = originXM + c;
        const ll = indEpsg3979ToLatLon(x, y);
        const enu = indLatLonToEnu(ll.latDeg, ll.lonDeg, PICTON_SPOT.lat, PICTON_SPOT.lon);
        plane3979Data[r * size + c] =
          100 -
          Math.tan(slopeB * D2R) *
            (enu.eastM * Math.sin(aspectB * D2R) + enu.northM * Math.cos(aspectB * D2R));
      }
    }
    const tiltB3979 = computeLocalTerrainTilt(
      PICTON_SPOT,
      {
        width: size,
        height: size,
        cellSizeM: 1,
        originXM,
        originYM,
        anchorLat: PICTON_SPOT.lat,
        anchorLon: PICTON_SPOT.lon,
        crs: 'epsg3979',
        data: plane3979Data,
      },
      5,
    );
    expect(Math.abs(tiltB3979.slopeDeg - slopeB)).toBeLessThanOrEqual(0.1);
    expect(azDiffDeg(tiltB3979.aspectDeg, aspectB)).toBeLessThanOrEqual(0.1);

    // tiltedBeamIrradianceFactor vs independent 3D dot product across diverse cases
    const cases = [
      { sunAz: 180, sunEl: 45, slope: 10, aspect: 180 }, // facing sun
      { sunAz: 180, sunEl: 80, slope: 10, aspect: 180 }, // normal incidence (cos=1)
      { sunAz: 0, sunEl: 5, slope: 12.7, aspect: 180 }, // self-shaded back slope (cos < 0 -> 0)
      { sunAz: 180, sunEl: 1.0, slope: 12.7, aspect: 18 }, // low sun sin(1°) < 0.05 clamp
      { sunAz: 359, sunEl: 22.6, slope: 15, aspect: 1 }, // azimuth wrap across 0°/360°
      { sunAz: 120, sunEl: 65, slope: 0, aspect: 45 }, // flat -> exact 1.0
      { sunAz: 180, sunEl: 0, slope: 10, aspect: 180 }, // sun at 0° -> 0
      { sunAz: 180, sunEl: -5, slope: 10, aspect: 180 }, // below horizon -> 0
    ];
    let maxFactorErr = 0;
    for (const tc of cases) {
      const got = tiltedBeamIrradianceFactor(tc.sunAz, tc.sunEl, tc.slope, tc.aspect);
      const exp = indTiltedBeamFactor3D(tc.sunAz, tc.sunEl, tc.slope, tc.aspect);
      const err = Math.abs(got - exp);
      maxFactorErr = Math.max(maxFactorErr, err);
      expect(err).toBeLessThan(1e-12);
    }

    console.info(
      `[verify 3A.2d tilt] south=(${tiltA.slopeDeg.toFixed(2)}deg@${tiltA.aspectDeg.toFixed(1)}) nneEnu=(${tiltBEnu.slopeDeg.toFixed(2)}deg@${tiltBEnu.aspectDeg.toFixed(1)}) nne3979=(${tiltB3979.slopeDeg.toFixed(2)}deg@${tiltB3979.aspectDeg.toFixed(1)}) maxBeamErr=${maxFactorErr.toExponential(1)}`,
    );
  });

  it('3A.2e Leaf state defaults to unknown, assumedLeafOnMask requires explicit assumptions, and exact mask == sunEl is shaded', () => {
    // South ridge in DTM+DSM (bare ground, canopy = 0) vs North canopy in DSM only (canopy = 10.4 >= 1.5 m)
    const dtmWithSouthRidge = makeEnuGrid(40, 1, (e, n) =>
      Math.abs(n + 20) < 0.5 && Math.abs(e) <= 2 ? 10.4 : 0,
    );
    const dsmBoth = makeEnuGrid(40, 1, (e, n) => {
      if (Math.abs(n - 20) < 0.5 && Math.abs(e) <= 2) return 10.4;
      if (Math.abs(n + 20) < 0.5 && Math.abs(e) <= 2) return 10.4;
      return 0;
    });

    const raw = analyzeSurface(PICTON_SPOT, dsmBoth, dtmWithSouthRidge, {
      radiusM: 35,
      terrainRadiusM: 35,
      spotErrorM: 0,
      includeEarthCurvature: false,
    });
    expect(raw.observations).toHaveLength(360);
    expect(raw.observations.every((o) => o.leaf === 'unknown')).toBe(true);
    expect(raw.observations.every((o) => o.kind === 'geodata')).toBe(true);
    expect(raw.assumedLeafOnMask).toBeUndefined();

    const withAssumptions = analyzeSurface(PICTON_SPOT, dsmBoth, dtmWithSouthRidge, {
      radiusM: 35,
      terrainRadiusM: 35,
      spotErrorM: 0,
      includeEarthCurvature: false,
      assumptions: {
        assumedLeafOnCrownExtraM: 2.0,
        assumedGrowthSince2022M: 1.0,
        canopyThresholdM: 1.5,
      },
    });
    expect(withAssumptions.assumedLeafOnMask).toBeDefined();
    expect(withAssumptions.assumedLeafOnMask!.assumptionsApplied).toBe(true);
    expect(withAssumptions.assumedLeafOnMask!.leaf).toBe('on');
    // North canopy bin increases by +3.0 m vertical envelope; South bare-earth ridge does NOT
    expect(withAssumptions.assumedLeafOnMask!.hi[0]!).toBeGreaterThan(
      withAssumptions.combinedMask.hi[0]! + 5,
    );
    expect(withAssumptions.assumedLeafOnMask!.hi[180]!).toBeCloseTo(
      withAssumptions.combinedMask.hi[180]!,
      6,
    );

    // Exact mask == sun_elevation boundary (Dec 21 15:30 EST low sun at Picton -> ~8.2° el)
    const lowSunUtc = localDateTimeToUtcIso('2026-12-21', '15:30', PICTON_SPOT.tz);
    const enginePos = sunPosition(lowSunUtc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const noaaPos = noaaSunPosition(lowSunUtc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(Math.abs(enginePos.elDegApparent - noaaPos.elDegApparent)).toBeLessThan(0.05);

    const exactMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(HORIZON_MASK_BINS).fill(enginePos.elDegApparent),
      hi: new Array<number>(HORIZON_MASK_BINS).fill(enginePos.elDegApparent),
    };
    const justBelowMask: HorizonMask = {
      ...exactMask,
      lo: new Array<number>(HORIZON_MASK_BINS).fill(enginePos.elDegApparent - 0.02),
      hi: new Array<number>(HORIZON_MASK_BINS).fill(enginePos.elDegApparent - 0.02),
    };
    const dayExact = evaluateDay('2026-12-21', PICTON_SPOT, exactMask);
    const dayBelow = evaluateDay('2026-12-21', PICTON_SPOT, justBelowMask);
    const ptExact = dayExact.series.find((p) => p.t === '15:30');
    const ptBelow = dayBelow.series.find((p) => p.t === '15:30');
    expect(ptExact?.lit).toBe(false);
    expect(ptBelow?.lit).toBe(true);

    console.info(
      `[verify 3A.2e leaf+boundary] rawLeaf=unknown(360) assumedNorthHi=${withAssumptions.assumedLeafOnMask!.hi[0]!.toFixed(2)}deg(raw ${withAssumptions.combinedMask.hi[0]!.toFixed(2)}) dec21_1530_el=${enginePos.elDegApparent.toFixed(3)}deg exactLit=${String(ptExact?.lit)} belowLit=${String(ptBelow?.lit)}`,
    );
  });

  // ============================================================================
  // 3. Q1 Corridor Snap, Canopy Map SVGs & Two-Time Ground-Truth Validator
  // ============================================================================

  it('3A.3a findNearestLowCanopySpot finds 3 m corridor and returns accurate shift & compass', () => {
    const dtm = makeEnuGrid(15, 1, () => 50);
    // Synthetic 12 m canopy everywhere EXCEPT a narrow 0.2 m corridor 3 m East (e in [2.5, 4.5], n in [-3, 3])
    const dsm = makeEnuGrid(15, 1, (e, n) => {
      if (e >= 2.5 && e <= 4.5 && Math.abs(n) <= 3.5) return 50.2;
      return 62.0;
    });

    const snap = findNearestLowCanopySpot(PICTON_SPOT, dsm, dtm, {
      maxSearchM: 6,
      maxCanopyM: 1.5,
    });
    expect(snap.found).toBe(true);
    expect(snap.canopyBeforeM).toBeCloseTo(12.0, 1);
    expect(snap.canopyAfterM).toBeLessThan(1.5);
    expect(snap.canopyAfterM).toBeCloseTo(0.2, 1);
    expect(snap.snappedEastM).toBeGreaterThanOrEqual(3);
    expect(snap.snappedEastM).toBeLessThanOrEqual(4);
    expect(snap.shiftM).toBeGreaterThanOrEqual(3);
    expect(snap.shiftM).toBeLessThanOrEqual(4.5);
    expect(snap.directionCompass).toBe('E');
    expect(azDiffDeg(snap.directionDeg, 90)).toBeLessThan(20);

    // Snapped lat/lon matches independent ENU->lat/lon consistency
    const checkEnu = indLatLonToEnu(
      snap.snappedLat,
      snap.snappedLon,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    expect(Math.hypot(checkEnu.eastM - snap.snappedEastM, checkEnu.northM - snap.snappedNorthM)).toBeLessThan(0.05);

    // Already clear spot keeps position when keepIfClear = true
    const dsmClear = makeEnuGrid(15, 1, () => 50.1);
    const snapClear = findNearestLowCanopySpot(PICTON_SPOT, dsmClear, dtm);
    expect(snapClear.found).toBe(true);
    expect(snapClear.shiftM).toBe(0);
    expect(snapClear.directionCompass).toBe('—');

    // Dense canopy with zero openings within maxSearchM returns found: false
    const dsmDense = makeEnuGrid(15, 1, () => 65);
    const snapNone = findNearestLowCanopySpot(PICTON_SPOT, dsmDense, dtm, { maxSearchM: 6 });
    expect(snapNone.found).toBe(false);
    expect(snapNone.shiftM).toBe(0);

    console.info(
      `[verify 3A.3a snap] found=${snap.found} before=${snap.canopyBeforeM}m after=${snap.canopyAfterM}m shift=${snap.shiftM}m ${snap.directionCompass}(${snap.directionDeg}deg) low5m=${snap.lowCellsWithin5m}`,
    );
  });

  it('3A.3b Canopy Map, Canopy Histogram & Horizon SVGs use Okabe-Ito palette and leak ZERO raw coords', () => {
    const sentinelSpot: Spot & { label: string } = {
      id: 'sentinel-spot',
      label: 'Sentinel',
      lat: 44.1234567,
      lon: -77.9876543,
      elevM: 75,
      tz: 'America/Toronto',
      heightAboveGroundM: 0,
    };

    const dtm = makeEnuGrid(30, 1, () => 75, {
      anchorLat: sentinelSpot.lat,
      anchorLon: sentinelSpot.lon,
    });
    const dsm = makeEnuGrid(
      30,
      1,
      (e, n) => (e >= 2.5 && e <= 4.5 && Math.abs(n) <= 3 ? 75.2 : 91.0),
      { anchorLat: sentinelSpot.lat, anchorLon: sentinelSpot.lon },
    );

    const analysis = analyzeSurface(sentinelSpot, dsm, dtm, {
      radiusM: 25,
      terrainRadiusM: 25,
    });
    const summary = computeCanopyHistogram(dsm, dtm, sentinelSpot, 25);
    const sunPaths = buildSunPathSeries(
      sentinelSpot,
      [{ label: 'Jun 21', date: '2026-06-21' }],
      sunPosition,
    );

    const mapSvg = renderCanopyMapSvg(dsm, dtm, [sentinelSpot]);
    const histSvg = renderCanopyHistogramSvg(sentinelSpot.label, summary);
    const horizonSvg = renderHorizonMaskSvg(sentinelSpot.label, analysis.bins, { sunPaths });

    const forbiddenFragments = ['44.123', '44.1234', '77.987', '-77.987', '987654'];
    for (const [name, svg] of [
      ['canopyMap', mapSvg],
      ['canopyHist', histSvg],
      ['horizonMask', horizonSvg],
    ] as const) {
      expect(svg.startsWith('<svg '), `${name} starts with <svg`).toBe(true);
      expect(svg.trimEnd().endsWith('</svg>'), `${name} ends with </svg>`).toBe(true);
      expect(svg).toContain('viewBox=');
      for (const frag of forbiddenFragments) {
        expect(svg, `${name} must not leak raw coord ${frag}`).not.toContain(frag);
      }
    }

    // Okabe-Ito palette + accessibility features (patterns/dashes/north arrow/scale bar)
    expect(CANOPY_MAP_BUCKETS.some((b) => b.fill === '#56B4E9')).toBe(true);
    expect(mapSvg).toContain('#E69F00');
    expect(mapSvg).toContain('#009E73');
    expect(mapSvg).toContain('N ↑');
    expect(mapSvg).toContain('Scale (true metres)');
    expect(histSvg).toContain('url(#woodyHatch)');
    expect(histSvg).toContain('url(#lowDots)');
    expect(horizonSvg).toContain('#0072B2');
    expect(horizonSvg).toContain('#D55E00');
    expect(horizonSvg).toContain('url(#uncertHatch)');

    console.info(
      `[verify 3A.3b svgs] mapBytes=${mapSvg.length} histBytes=${histSvg.length} horizonBytes=${horizonSvg.length} okabeIto=pass zeroCoordLeak=pass`,
    );
  });

  it('3A.3c Two-time ground-truth validator, DST localDateTimeToUtcIso, and 7-day zero-sun labeling', () => {
    // 1. Independent localDateTimeToUtcIso verification across DST boundaries (Mar 8 & Nov 1, 2026)
    const dstChecks = [
      { date: '2026-03-08', hhmm: '01:30', expectedIso: '2026-03-08T06:30:00.000Z' }, // EST (-05)
      { date: '2026-03-08', hhmm: '03:30', expectedIso: '2026-03-08T07:30:00.000Z' }, // EDT (-04)
      { date: '2026-11-01', hhmm: '00:30', expectedIso: '2026-11-01T04:30:00.000Z' }, // EDT (-04)
      { date: '2026-11-01', hhmm: '02:30', expectedIso: '2026-11-01T07:30:00.000Z' }, // EST (-05)
    ];
    for (const c of dstChecks) {
      const utc = localDateTimeToUtcIso(c.date, c.hhmm, 'America/Toronto');
      expect(utc).toBe(c.expectedIso);
      const back = getLocalWallClock(Date.parse(utc), 'America/Toronto');
      expect(back.date).toBe(c.date);
      expect(back.hhmm).toBe(c.hhmm);
    }

    // 2. Two-time ground-truth comparison (prediction between dappled and clear-sun times)
    const testMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(360).fill(15),
      hi: new Array<number>(360).fill(25),
    };
    const stubRunner = (date: string, _spot: Spot, mask: HorizonMask): DayResult => {
      // Mid mask = 20 -> 09:45..15:25; maxSun (mask.lo=15) -> 09:20..15:50; minSun (mask.hi=25) -> 10:10..15:00
      const mVal = mask.lo[180]!;
      const interval =
        mVal <= 15
          ? { start: '09:20', end: '15:50' }
          : mVal >= 25
            ? { start: '10:10', end: '15:00' }
            : { start: '09:45', end: '15:25' };
      return {
        date,
        directSunH: [5, 5],
        intervals: [interval],
        energyKWhM2: { clear: 4.0 },
        peakWM2: 700,
        peakAt: '12:30',
        series: [],
        category: 'part sun',
      };
    };

    const entryConsistent: GroundTruthEntry = {
      id: 'gt-consistent',
      spotId: PICTON_SPOT.id,
      date: '2026-03-08', // Also exercises DST day!
      arrival: { firstDappled: '09:30', clearSun: '10:00' },
      departure: { clearSunEnds: '15:10', lastDappled: '15:40' },
      skyCondition: 'clear',
    };

    const cmp = compareGroundTruthEntry(
      PICTON_SPOT,
      testMask,
      entryConsistent,
      stubRunner,
      sunPosition,
    );
    expect(cmp.arrival.predictedTime).toBe('09:45');
    expect(cmp.arrival.consistentWithBareBranchTransmission).toBe(true);
    expect(cmp.arrival.status).toBe('consistent with bare-branch transmission');
    expect(cmp.arrival.errVsDappledMin).toBe(15); // 09:45 - 09:30 = +15 min
    expect(cmp.arrival.errVsClearSunMin).toBe(-15); // 09:45 - 10:00 = -15 min

    expect(cmp.departure.predictedTime).toBe('15:25');
    expect(cmp.departure.consistentWithBareBranchTransmission).toBe(true);
    expect(cmp.departure.status).toBe('consistent with bare-branch transmission');
    expect(cmp.departure.errVsClearSunMin).toBe(15); // 15:25 - 15:10 = +15 min
    expect(cmp.departure.errVsDappledMin).toBe(-15); // 15:25 - 15:40 = -15 min

    // Verify impliedElDelta against independent NOAA sun elevation minus mid-mask (20°)
    const dapUtc = localDateTimeToUtcIso('2026-03-08', '09:30', PICTON_SPOT.tz);
    const clrUtc = localDateTimeToUtcIso('2026-03-08', '10:00', PICTON_SPOT.tz);
    const noaaDap = noaaSunPosition(dapUtc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const noaaClr = noaaSunPosition(clrUtc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(cmp.arrival.impliedElDeltaVsDappledDeg!).toBeCloseTo(noaaDap.elDegApparent - 20, 1);
    expect(cmp.arrival.impliedElDeltaVsClearSunDeg!).toBeCloseTo(noaaClr.elDegApparent - 20, 1);

    // Earlier than window & later than window checks
    const entryEarlyPred: GroundTruthEntry = {
      id: 'gt-early',
      spotId: PICTON_SPOT.id,
      date: '2026-11-01',
      arrival: { firstDappled: '10:00', clearSun: '10:30' },
      departure: { clearSunEnds: '14:30', lastDappled: '15:00' },
      skyCondition: 'clear',
    };
    const cmpEarlyLate = compareGroundTruthEntry(
      PICTON_SPOT,
      testMask,
      entryEarlyPred,
      stubRunner,
      sunPosition,
    );
    expect(cmpEarlyLate.arrival.consistentWithBareBranchTransmission).toBe(false);
    expect(cmpEarlyLate.arrival.status).toBe('earlier than window');
    expect(cmpEarlyLate.departure.consistentWithBareBranchTransmission).toBe(false);
    expect(cmpEarlyLate.departure.status).toBe('later than window');

    // Edge case: mid-mask predicts no direct sun, while uncertainty lower bound [lo] overlaps observation
    const bandMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(360).fill(20),
      hi: new Array<number>(360).fill(45),
    };
    const cmpBand = compareGroundTruthEntry(
      PICTON_SPOT,
      bandMask,
      {
        id: 'gt-band-only',
        spotId: PICTON_SPOT.id,
        date: '2026-12-21',
        arrival: { firstDappled: '12:00', clearSun: '12:15' },
        skyCondition: 'clear',
      },
      evaluateDay,
      sunPosition,
    );
    expect(cmpBand.arrival.status).toBe('no direct sun predicted');
    expect(cmpBand.arrival.withinPredictedUncertaintyBand).toBe(true);

    // Suite & formatted report sanity
    const suite = evaluateGroundTruthSuite(
      new Map([[PICTON_SPOT.id, PICTON_SPOT]]),
      new Map([[PICTON_SPOT.id, testMask]]),
      [entryConsistent, entryEarlyPred],
      stubRunner,
      sunPosition,
    );
    const md = formatGroundTruthReport(suite);
    expect(md).toContain('consistent with bare-branch transmission');
    expect(md).toContain('+15 min');

    // 3. Real engine integration on zero-hour winter forecast (high South treeline) + DST 7-day spans
    const highSouthMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(360).fill(50),
      hi: new Array<number>(360).fill(55),
    };
    const forecast = computeSevenDayForecast(
      PICTON_SPOT,
      highSouthMask,
      '2026-11-29',
      7,
      evaluateDay,
    );
    expect(forecast).toHaveLength(7);
    for (const row of forecast) {
      expect(row.directSunH).toEqual([0, 0]);
      expect(row.predictedArrive).toBeNull();
      expect(row.predictedLeave).toBeNull();
      expect(row.statusLabel).toBe(ZERO_CLEAR_SUN_LABEL);
      expect(row.statusLabel).toBe('no clear-sun hours (leaf-on Oct 2022 lidar)');
    }

    const flatMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(360).fill(0),
      hi: new Array<number>(360).fill(0),
    };
    const springDstForecast = computeSevenDayForecast(
      PICTON_SPOT,
      flatMask,
      '2026-03-07',
      2,
      evaluateDay,
    );
    const mar7Sr = Number(springDstForecast[0]!.sunriseToSunset.slice(0, 2));
    const mar8Sr = Number(springDstForecast[1]!.sunriseToSunset.slice(0, 2));
    expect(mar8Sr - mar7Sr).toBe(1); // 06:xx EST -> 07:xx EDT across Mar 8 spring-forward

    const fallDstForecast = computeSevenDayForecast(
      PICTON_SPOT,
      flatMask,
      '2026-10-31',
      2,
      evaluateDay,
    );
    const oct31Ss = Number(fallDstForecast[0]!.sunriseToSunset.slice(6, 8));
    const nov1Ss = Number(fallDstForecast[1]!.sunriseToSunset.slice(6, 8));
    expect(oct31Ss - nov1Ss).toBe(1); // 17:xx EDT -> 16:xx EST across Nov 1 fall-back

    console.info(
      `[verify 3A.3c groundTruth] arriveErr=${cmp.arrival.errVsDappledMin}/${cmp.arrival.errVsClearSunMin}min status="${cmp.arrival.status}" dstSrJump=${mar7Sr}->${mar8Sr} dstSsDrop=${oct31Ss}->${nov1Ss} zeroSunLabel="${forecast[0]!.statusLabel}"`,
    );
  });

  // ============================================================================
  // 4. Live Real HRDEM Sanity Report Audit (if data/geodata/reports/ present)
  // ============================================================================

  it('3A.4 Live HRDEM reports audit: zero coord leak, south-edge terrain ~6-9° (not 23°), leaf=unknown, valid bins & 7d rows', () => {
    const reportsDir = resolve(process.cwd(), 'data/geodata/reports');
    if (!existsSync(reportsDir)) {
      console.info('[verify 3A.4 liveReports] skipped (data/geodata/reports absent)');
      return;
    }

    // Build silent private coordinate fragment list in memory ONLY (never logged or printed)
    const spotsPath = resolve(process.cwd(), 'data/test-spots.json');
    expect(existsSync(spotsPath)).toBe(true);
    const parsedSpots = JSON.parse(readFileSync(spotsPath, 'utf8')) as {
      spots?: Array<{
        id: string;
        lat: number;
        lon: number;
        originalLat?: number;
        originalLon?: number;
      }>;
    };
    const activeSpotIds = (parsedSpots.spots ?? []).map((s) => s.id);
    expect(activeSpotIds.length).toBeGreaterThanOrEqual(2);

    const secretSubstrings: string[] = [];
    for (const s of parsedSpots.spots ?? []) {
      for (const v of [s.lat, s.lon, s.originalLat, s.originalLon]) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        secretSubstrings.push(v.toFixed(3), v.toFixed(4), v.toFixed(5));
      }
    }

    const reportFiles = readdirSync(reportsDir);
    const svgAndMdFiles = reportFiles.filter(
      (f) => f.endsWith('.svg') || f.endsWith('.md'),
    );
    expect(svgAndMdFiles.length).toBeGreaterThanOrEqual(2 * activeSpotIds.length + 2);
    expect(reportFiles).toContain('canopy-map-40m.svg');
    expect(reportFiles).toContain('sanity-report.md');
    expect(reportFiles).toContain('sanity-summary.json');

    // Audit ALL files in data/geodata/reports for zero raw coordinate leaks
    for (const fileName of reportFiles) {
      const text = readFileSync(join(reportsDir, fileName), 'utf8');
      for (let i = 0; i < secretSubstrings.length; i++) {
        // Deliberately avoid interpolating secretSubstrings[i] into failure message
        expect(
          text.includes(secretSubstrings[i]!),
          `raw coordinate leak detected in ${fileName} (secret index ${i})`,
        ).toBe(false);
      }
      // Generic Ontario lat/lon coordinate pair regex check
      expect(
        /(?:^|[\s(,\[":])-7[678]\.\d{3,}/.test(text),
        `longitude pattern leaked in ${fileName}`,
      ).toBe(false);
    }

    // Audit canopy-map-40m.svg + per-spot SVGs
    const canopyMapText = readFileSync(join(reportsDir, 'canopy-map-40m.svg'), 'utf8');
    expect(canopyMapText).toContain('<svg');
    expect(canopyMapText).toContain('N ↑');

    // Audit sanity-summary.json
    type SanitySummaryRow = {
      spotId: string;
      spotLabel: string;
      spotGroundElevM: number;
      hEyeM: number;
      localTilt: LocalTerrainTilt;
      corridorSnap: Omit<LowCanopySnapResult, 'snappedLat' | 'snappedLon'>;
      sevenDayForecast: SpotSevenDayRow[];
    };
    const summary = JSON.parse(
      readFileSync(join(reportsDir, 'sanity-summary.json'), 'utf8'),
    ) as SanitySummaryRow[];
    expect(summary).toHaveLength(activeSpotIds.length);
    expect(summary.map((r) => r.spotId).sort()).toEqual([...activeSpotIds].sort());

    const terrainPeaks: Record<string, number> = {};
    for (const row of summary) {
      expect(row.hEyeM).toBe(0.4);
      expect(row.sevenDayForecast).toHaveLength(7);
      for (const fRow of row.sevenDayForecast) {
        if (fRow.directSunH[1] <= 0.01) {
          expect(fRow.statusLabel).toBe('no clear-sun hours (leaf-on Oct 2022 lidar)');
        }
      }

      const maskPath = join(reportsDir, `${row.spotId}.mask.json`);
      expect(existsSync(maskPath)).toBe(true);
      const maskJson = JSON.parse(readFileSync(maskPath, 'utf8')) as {
        spotId: string;
        hEyeM: number;
        combinedMask: HorizonMask;
        terrainMask: HorizonMask;
        dsmLocalMask: HorizonMask;
        observations: Observation[];
        bins: AzimuthHorizonBin[];
        sevenDayForecast: SpotSevenDayRow[];
      };

      expect(maskJson.observations).toHaveLength(360);
      expect(maskJson.observations.every((o) => o.leaf === 'unknown')).toBe(true);
      expect(maskJson.observations.every((o) => o.kind === 'geodata')).toBe(true);
      expect(maskJson.sevenDayForecast).toHaveLength(7);

      expect(maskJson.bins).toHaveLength(360);
      expect(maskJson.combinedMask.lo).toHaveLength(360);
      expect(maskJson.combinedMask.hi).toHaveLength(360);
      expect(maskJson.terrainMask.lo).toHaveLength(360);
      expect(maskJson.terrainMask.hi).toHaveLength(360);

      let maxTerrain = 0;
      for (let i = 0; i < 360; i++) {
        const cLo = maskJson.combinedMask.lo[i]!;
        const cHi = maskJson.combinedMask.hi[i]!;
        const tLo = maskJson.terrainMask.lo[i]!;
        const tHi = maskJson.terrainMask.hi[i]!;
        const bin = maskJson.bins[i]!;
        expect(cLo).toBeGreaterThanOrEqual(0);
        expect(cLo).toBeLessThanOrEqual(cHi);
        expect(cHi).toBeLessThanOrEqual(90);
        expect(tLo).toBeGreaterThanOrEqual(0);
        expect(tLo).toBeLessThanOrEqual(tHi);
        expect(tHi).toBeLessThanOrEqual(90);
        expect(bin.loDeg).toBeGreaterThanOrEqual(0);
        expect(bin.loDeg).toBeLessThanOrEqual(bin.hiDeg);
        expect(bin.hiDeg).toBeLessThanOrEqual(90);
        maxTerrain = Math.max(maxTerrain, bin.terrainElDeg);
      }
      terrainPeaks[row.spotId] = maxTerrain;
    }

    // Key Glenora escarpment check across all active spots: terrain-only peak ~6–9° and pairwise spread <= 1.5°
    const peakEntries = activeSpotIds.map((id) => ({ id, peak: terrainPeaks[id]! }));
    for (const entry of peakEntries) {
      expect(entry.peak, `${entry.id} terrain peak`).toBeGreaterThanOrEqual(6.0);
      expect(entry.peak, `${entry.id} terrain peak`).toBeLessThanOrEqual(9.0);
    }
    for (let i = 0; i < peakEntries.length; i++) {
      for (let j = i + 1; j < peakEntries.length; j++) {
        expect(
          Math.abs(peakEntries[i]!.peak - peakEntries[j]!.peak),
          `spread between ${peakEntries[i]!.id} and ${peakEntries[j]!.id}`,
        ).toBeLessThanOrEqual(1.5);
      }
    }

    console.info(
      `[verify 3A.4 liveReports] spots=${activeSpotIds.length} files=${reportFiles.length} coordLeaks=0 terrainPeaks=${peakEntries.map((e) => `${e.id}:${e.peak.toFixed(2)}`).join('/')}deg`,
    );
  });

  // ============================================================================
  // 5. Architecture, Isolation & Git Hygiene
  // ============================================================================

  it('3A.5 Browser-safe src/geodata (0 node:*/geotiff imports), geotiff devOnly, no solarShade.ts, clean contracts & git data/', () => {
    const geodataDir = resolve(process.cwd(), 'src/geodata');
    const geodataProdFiles = readdirSync(geodataDir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    );
    expect(geodataProdFiles.length).toBeGreaterThanOrEqual(5);

    for (const file of geodataProdFiles) {
      const src = readFileSync(join(geodataDir, file), 'utf8');
      expect(src, `${file} must not import node:*`).not.toMatch(/['"]node:/);
      expect(src, `${file} must not import geotiff`).not.toMatch(/\bgeotiff\b/);
      expect(src, `${file} must not import hyparquet`).not.toMatch(/\bhyparquet\b/);
    }

    // Verify package.json dependencies vs devDependencies
    const pkg = JSON.parse(
      readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.geotiff).toBeDefined();
    expect(pkg.devDependencies?.hyparquet).toBeDefined();
    expect(pkg.devDependencies?.['hyparquet-compressors']).toBeDefined();
    expect(pkg.dependencies?.geotiff).toBeUndefined();
    expect(pkg.dependencies?.hyparquet).toBeUndefined();
    expect(pkg.dependencies?.['hyparquet-compressors']).toBeUndefined();
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([
      '@photostructure/tz-lookup',
      'exifr',
      'react',
      'react-dom',
    ]);

    // Verify solarShade.ts is absent anywhere in repo
    const trackedOrDiskSrc = readdirSync(resolve(process.cwd(), 'src'), {
      recursive: true,
    }) as string[];
    const solarShadeHits = trackedOrDiskSrc.filter((f) =>
      f.toLowerCase().includes('solarshade'),
    );
    expect(solarShadeHits).toEqual([]);

    // Git hygiene checks
    // Verify picton_reference.json is untouched vs main and core SPEC §7 contract fields remain intact
    const fixtureDiff = execSync('git diff main -- contracts/fixtures/picton_reference.json', {
      encoding: 'utf8',
    });
    expect(fixtureDiff.trim()).toBe('');

    const changedContractFiles = execSync('git diff --name-only main -- contracts/', {
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const file of changedContractFiles) {
      expect(file).toBe('contracts/types.ts');
    }

    const contractsSrc = readFileSync(resolve(process.cwd(), 'contracts/types.ts'), 'utf8');
    expect(HORIZON_MASK_BINS).toBe(360);
    for (const requiredToken of [
      'export type Spot',
      'export type Observation',
      'export type HorizonMask',
      'export type DayResult',
      'export type SeasonSummary',
      'heightAboveGroundM: number',
      'spotId: string',
      'sunAzDeg: number',
      'sunElDeg: number',
      'binDeg: 1',
      'directSunH: [number, number]',
      'energyKWhM2:',
      'peakWM2: number',
      'peakAt: string',
    ]) {
      expect(contractsSrc).toContain(requiredToken);
    }

    const trackedData = execSync('git ls-files data/', { encoding: 'utf8' }).trim();
    expect(trackedData).toBe('');

    console.info(
      `[verify 3A.5 isolation+git] geodataFiles=${geodataProdFiles.length} runtimeDeps=${Object.keys(pkg.dependencies ?? {}).length} solarShadeHits=0 changedContracts=${changedContractFiles.length} gitTrackedDataFiles=0`,
    );
  });
});
