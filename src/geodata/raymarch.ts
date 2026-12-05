import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type LeafState,
  type Observation,
  type OccluderKind,
  type Spot,
} from '../../contracts/types.ts';
import {
  enuToEpsg3979,
  enuToLatLon,
  epsg3979ToEnu,
  latLonToEnu,
} from './crs.ts';
import type {
  AzimuthHorizonBin,
  BareAllYearSectorTag,
  BuildingFootprint,
  CanopyHeightSummary,
  DominantHorizonZone,
  LocalTerrainTilt,
  LowCanopySearchOptions,
  LowCanopySnapResult,
  MaskFromSurfaceOptions,
  SurfaceAnalysisResult,
  SurfaceGrid,
  SurfacePriorAssumptions,
} from './types.ts';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
/** Effective Earth radius (m) with standard k ≈ 1/7 atmospheric refraction. */
const EFFECTIVE_EARTH_RADIUS_M = 7_430_000;
const DEFAULT_H_EYE_M = 0.4;
const DEFAULT_MIN_TERRAIN_DIST_M = 3.0;
const DEFAULT_NEAR_CANOPY_MIN_M = 1.5;
const DEFAULT_TILT_RADIUS_M = 5.0;
export const DEFAULT_BUILDING_BUFFER_M = 1.0;
export const DEFAULT_STRUCTURE_MAX_RESIDUAL_M = 0.2;
export const DEFAULT_VEGETATION_MIN_RESIDUAL_M = 0.5;
const MIN_ELEVATED_CELLS_FOR_CLASSIFICATION = 7;
const MIN_POINTS_FOR_PLANE_RESIDUAL = 4;

const DEFAULT_ASSUMPTIONS: SurfacePriorAssumptions = {
  assumedLeafOnCrownExtraM: 0,
  assumedGrowthSince2022M: 0,
  canopyThresholdM: 1.5,
};

const CANOPY_BUCKETS: ReadonlyArray<{
  label: string;
  minM: number;
  maxM: number | null;
}> = [
  { label: '0–0.5 m (ground / low)', minM: 0, maxM: 0.5 },
  { label: '0.5–2 m (shrub / garden)', minM: 0.5, maxM: 2 },
  { label: '2–5 m (sapling / hedge)', minM: 2, maxM: 5 },
  { label: '5–10 m (understory)', minM: 5, maxM: 10 },
  { label: '10–15 m (mid canopy)', minM: 10, maxM: 15 },
  { label: '15–20 m (mature canopy)', minM: 15, maxM: 20 },
  { label: '20–25 m (tall canopy)', minM: 20, maxM: 25 },
  { label: '25+ m (emergent)', minM: 25, maxM: null },
];

type SpotGridAnchor = {
  spotEastM: number;
  spotNorthM: number;
};

function resolveSpotInGrid(spot: Spot, grid: SurfaceGrid): SpotGridAnchor {
  const enu = latLonToEnu(spot.lat, spot.lon, grid.anchorLat, grid.anchorLon);
  return { spotEastM: enu.eastM, spotNorthM: enu.northM };
}

function isValidElevation(val: number | undefined, nodataValue?: number): val is number {
  if (val === undefined || !Number.isFinite(val)) return false;
  if (nodataValue !== undefined && Math.abs(val - nodataValue) <= 1e-3) return false;
  if (val <= -30_000) return false;
  return true;
}

function enuOffsetToGridCoords(
  grid: SurfaceGrid,
  anchor: SpotGridAnchor,
  eastOffsetM: number,
  northOffsetM: number,
): { colF: number; rowF: number } {
  const targetEastM = anchor.spotEastM + eastOffsetM;
  const targetNorthM = anchor.spotNorthM + northOffsetM;

  let xM = targetEastM;
  let yM = targetNorthM;
  if (grid.crs === 'epsg3979') {
    const p = enuToEpsg3979(targetEastM, targetNorthM, grid.anchorLat, grid.anchorLon);
    xM = p.xM;
    yM = p.yM;
  }

  return {
    colF: (xM - grid.originXM) / grid.cellSizeM,
    rowF: (grid.originYM - yM) / grid.cellSizeM,
  };
}

function gridCellToEnuOffset(
  grid: SurfaceGrid,
  anchor: SpotGridAnchor,
  col: number,
  row: number,
): { eastOff: number; northOff: number } {
  const xM = grid.originXM + col * grid.cellSizeM;
  const yM = grid.originYM - row * grid.cellSizeM;
  if (grid.crs === 'epsg3979') {
    const enu = epsg3979ToEnu(xM, yM, grid.anchorLat, grid.anchorLon);
    return {
      eastOff: enu.eastM - anchor.spotEastM,
      northOff: enu.northM - anchor.spotNorthM,
    };
  }
  return {
    eastOff: xM - anchor.spotEastM,
    northOff: yM - anchor.spotNorthM,
  };
}

/**
 * Samples `grid` at true-north ENU offset `(eastOffsetM, northOffsetM)` relative to `spot`
 * using bilinear interpolation across valid neighbors. Returns `null` when out of bounds or nodata.
 */
export function sampleSurfaceAtEnuOffset(
  grid: SurfaceGrid,
  anchor: SpotGridAnchor,
  eastOffsetM: number,
  northOffsetM: number,
): number | null {
  const { colF, rowF } = enuOffsetToGridCoords(grid, anchor, eastOffsetM, northOffsetM);
  if (
    colF < -0.5 ||
    colF > grid.width - 0.5 ||
    rowF < -0.5 ||
    rowF > grid.height - 0.5
  ) {
    return null;
  }

  const colClamped = Math.max(0, Math.min(grid.width - 1, colF));
  const rowClamped = Math.max(0, Math.min(grid.height - 1, rowF));

  const c0 = Math.floor(colClamped);
  const r0 = Math.floor(rowClamped);
  const c1 = Math.min(grid.width - 1, c0 + 1);
  const r1 = Math.min(grid.height - 1, r0 + 1);
  const tx = colClamped - c0;
  const ty = rowClamped - r0;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  const v00 = grid.data[r0 * grid.width + c0];
  const v10 = grid.data[r0 * grid.width + c1];
  const v01 = grid.data[r1 * grid.width + c0];
  const v11 = grid.data[r1 * grid.width + c1];

  let sum = 0;
  let wSum = 0;
  if (w00 > 0 && isValidElevation(v00, grid.nodataValue)) {
    sum += w00 * v00;
    wSum += w00;
  }
  if (w10 > 0 && isValidElevation(v10, grid.nodataValue)) {
    sum += w10 * v10;
    wSum += w10;
  }
  if (w01 > 0 && isValidElevation(v01, grid.nodataValue)) {
    sum += w01 * v01;
    wSum += w01;
  }
  if (w11 > 0 && isValidElevation(v11, grid.nodataValue)) {
    sum += w11 * v11;
    wSum += w11;
  }
  if (wSum <= 0) return null;
  return sum / wSum;
}

function sampleDtm3x3Mean(
  dtm: SurfaceGrid,
  anchor: SpotGridAnchor,
  eastOffsetM: number,
  northOffsetM: number,
): { elevM: number | null; sampleCount: number } {
  const targetEastM = anchor.spotEastM + eastOffsetM;
  const targetNorthM = anchor.spotNorthM + northOffsetM;
  let xM = targetEastM;
  let yM = targetNorthM;
  if (dtm.crs === 'epsg3979') {
    const p = enuToEpsg3979(targetEastM, targetNorthM, dtm.anchorLat, dtm.anchorLon);
    xM = p.xM;
    yM = p.yM;
  }

  const colC = Math.round((xM - dtm.originXM) / dtm.cellSizeM);
  const rowC = Math.round((dtm.originYM - yM) / dtm.cellSizeM);

  let sum = 0;
  let count = 0;
  for (let dr = -1; dr <= 1; dr++) {
    const r = rowC + dr;
    if (r < 0 || r >= dtm.height) continue;
    for (let dc = -1; dc <= 1; dc++) {
      const c = colC + dc;
      if (c < 0 || c >= dtm.width) continue;
      const v = dtm.data[r * dtm.width + c];
      if (isValidElevation(v, dtm.nodataValue)) {
        sum += v;
        count++;
      }
    }
  }
  if (count > 0) {
    return { elevM: sum / count, sampleCount: count };
  }
  const fallback = sampleSurfaceAtEnuOffset(dtm, anchor, eastOffsetM, northOffsetM);
  return { elevM: fallback, sampleCount: fallback !== null ? 1 : 0 };
}

function solveLinear3x3(
  mat: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ],
  rhs: [number, number, number],
): [number, number, number] | null {
  const m = [
    [mat[0][0], mat[0][1], mat[0][2], rhs[0]],
    [mat[1][0], mat[1][1], mat[1][2], rhs[1]],
    [mat[2][0], mat[2][1], mat[2][2], rhs[2]],
  ];

  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(m[col]![col]!);
    for (let r = col + 1; r < 3; r++) {
      const val = Math.abs(m[r]![col]!);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = m[col]!;
      m[col] = m[pivotRow]!;
      m[pivotRow] = tmp;
    }

    const pivot = m[col]![col]!;
    for (let r = col + 1; r < 3; r++) {
      const factor = m[r]![col]! / pivot;
      for (let c = col; c < 4; c++) {
        m[r]![c] = m[r]![c]! - factor * m[col]![c]!;
      }
    }
  }

  const x2 = m[2]![3]! / m[2]![2]!;
  const x1 = (m[1]![3]! - m[1]![2]! * x2) / m[1]![1]!;
  const x0 = (m[0]![3]! - m[0]![1]! * x1 - m[0]![2]! * x2) / m[0]![0]!;
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) {
    return null;
  }
  return [x0, x1, x2];
}

function fitTiltPlaneFromSums(
  sEE: number,
  sEN: number,
  sE: number,
  sNN: number,
  sN: number,
  sEZ: number,
  sNZ: number,
  sZ: number,
  count: number,
  radiusM: number,
  excludedBuildingCells?: number,
): LocalTerrainTilt {
  const extra =
    excludedBuildingCells !== undefined ? { excludedBuildingCells } : {};
  if (count < 3) {
    return { slopeDeg: 0, aspectDeg: 0, sampleCount: count, radiusM, ...extra };
  }

  const solved = solveLinear3x3(
    [
      [sEE, sEN, sE],
      [sEN, sNN, sN],
      [sE, sN, count],
    ],
    [sEZ, sNZ, sZ],
  );
  if (!solved) {
    return { slopeDeg: 0, aspectDeg: 0, sampleCount: count, radiusM, ...extra };
  }

  const [a, b] = solved;
  const grad = Math.hypot(a, b);
  const slopeDeg = Math.atan(grad) * RAD2DEG;
  if (grad < 1e-9) {
    return { slopeDeg: 0, aspectDeg: 0, sampleCount: count, radiusM, ...extra };
  }
  const aspectRaw = (Math.atan2(-a, -b) * RAD2DEG + 360) % 360;
  return {
    slopeDeg: Number(slopeDeg.toFixed(3)),
    aspectDeg: Number((aspectRaw === 360 ? 0 : aspectRaw).toFixed(2)),
    sampleCount: count,
    radiusM,
    ...extra,
  };
}

/**
 * Fits a least-squares plane `z(E, N) = a·E + b·N + c` over valid DTM cells within `radiusM`
 * of `spot` to characterize local ground slope and downhill aspect (`0` = north, clockwise)
 * for tilted-surface irradiance scaling (not horizon blocking).
 *
 * When `exclusion.buildingFootprints` is supplied, DTM cells falling inside buffered
 * footprints (`buildingBufferM`, default `1.0 m`) are excluded so hydro-flattened / interpolated
 * basement pads do not bias terrain slope, falling back to the unfiltered fit only if fewer
 * than 6 valid ground cells remain outside footprints.
 */
export function computeLocalTerrainTilt(
  spot: Spot,
  dtm: SurfaceGrid,
  radiusM = DEFAULT_TILT_RADIUS_M,
  exclusion?: {
    buildingFootprints?: readonly BuildingFootprint[];
    buildingBufferM?: number;
  },
): LocalTerrainTilt {
  const anchor = resolveSpotInGrid(spot, dtm);
  let centerX = anchor.spotEastM;
  let centerY = anchor.spotNorthM;
  if (dtm.crs === 'epsg3979') {
    const p = enuToEpsg3979(anchor.spotEastM, anchor.spotNorthM, dtm.anchorLat, dtm.anchorLon);
    centerX = p.xM;
    centerY = p.yM;
  }

  const searchHalfCells = Math.ceil((radiusM * 1.15 + dtm.cellSizeM) / dtm.cellSizeM);
  const colCenter = Math.round((centerX - dtm.originXM) / dtm.cellSizeM);
  const rowCenter = Math.round((dtm.originYM - centerY) / dtm.cellSizeM);

  const footprints = exclusion?.buildingFootprints;
  const hasFootprints = footprints !== undefined && footprints.length > 0;
  const indexedFootprints = hasFootprints
    ? indexFootprintsEnu(footprints, spot.lat, spot.lon)
    : [];
  const bufferM = exclusion?.buildingBufferM ?? DEFAULT_BUILDING_BUFFER_M;

  let rawEE = 0;
  let rawEN = 0;
  let rawE = 0;
  let rawNN = 0;
  let rawN = 0;
  let rawEZ = 0;
  let rawNZ = 0;
  let rawZ = 0;
  let rawCount = 0;

  let filtEE = 0;
  let filtEN = 0;
  let filtE = 0;
  let filtNN = 0;
  let filtN = 0;
  let filtEZ = 0;
  let filtNZ = 0;
  let filtZ = 0;
  let filtCount = 0;
  let excludedBuildingCells = 0;

  const r2 = radiusM * radiusM;

  for (let r = Math.max(0, rowCenter - searchHalfCells); r <= Math.min(dtm.height - 1, rowCenter + searchHalfCells); r++) {
    const gridY = dtm.originYM - r * dtm.cellSizeM;
    for (let c = Math.max(0, colCenter - searchHalfCells); c <= Math.min(dtm.width - 1, colCenter + searchHalfCells); c++) {
      const v = dtm.data[r * dtm.width + c];
      if (!isValidElevation(v, dtm.nodataValue)) continue;

      const gridX = dtm.originXM + c * dtm.cellSizeM;
      let eastOff: number;
      let northOff: number;
      if (dtm.crs === 'epsg3979') {
        const enu = epsg3979ToEnu(gridX, gridY, dtm.anchorLat, dtm.anchorLon);
        eastOff = enu.eastM - anchor.spotEastM;
        northOff = enu.northM - anchor.spotNorthM;
      } else {
        eastOff = gridX - anchor.spotEastM;
        northOff = gridY - anchor.spotNorthM;
      }

      if (eastOff * eastOff + northOff * northOff > r2 + 1e-6) continue;
      rawEE += eastOff * eastOff;
      rawEN += eastOff * northOff;
      rawE += eastOff;
      rawNN += northOff * northOff;
      rawN += northOff;
      rawEZ += eastOff * v;
      rawNZ += northOff * v;
      rawZ += v;
      rawCount++;

      if (
        hasFootprints &&
        pointInBufferedFootprintsEnu(eastOff, northOff, indexedFootprints, bufferM)
      ) {
        excludedBuildingCells++;
      } else {
        filtEE += eastOff * eastOff;
        filtEN += eastOff * northOff;
        filtE += eastOff;
        filtNN += northOff * northOff;
        filtN += northOff;
        filtEZ += eastOff * v;
        filtNZ += northOff * v;
        filtZ += v;
        filtCount++;
      }
    }
  }

  if (!hasFootprints) {
    return fitTiltPlaneFromSums(rawEE, rawEN, rawE, rawNN, rawN, rawEZ, rawNZ, rawZ, rawCount, radiusM);
  }
  if (filtCount < 6) {
    return fitTiltPlaneFromSums(
      rawEE,
      rawEN,
      rawE,
      rawNN,
      rawN,
      rawEZ,
      rawNZ,
      rawZ,
      rawCount,
      radiusM,
      0,
    );
  }
  return fitTiltPlaneFromSums(
    filtEE,
    filtEN,
    filtE,
    filtNN,
    filtN,
    filtEZ,
    filtNZ,
    filtZ,
    filtCount,
    radiusM,
    excludedBuildingCells,
  );
}

/**
 * Computes direct-beam irradiance multiplier on a tilted terrain plane (`slopeDeg`, `aspectDeg`)
 * relative to horizontal beam irradiance: `max(0, cos(theta_i)) / max(0.05, sin(sunElDeg))`.
 */
export function tiltedBeamIrradianceFactor(
  sunAzDeg: number,
  sunElDeg: number,
  slopeDeg: number,
  aspectDeg: number,
): number {
  if (sunElDeg <= 0) return 0;
  const elRad = sunElDeg * DEG2RAD;
  const slopeRad = slopeDeg * DEG2RAD;
  const dAzRad = (sunAzDeg - aspectDeg) * DEG2RAD;
  const cosThetaI =
    Math.sin(elRad) * Math.cos(slopeRad) +
    Math.cos(elRad) * Math.sin(slopeRad) * Math.cos(dAzRad);
  if (cosThetaI <= 0) return 0;
  return cosThetaI / Math.max(0.05, Math.sin(elRad));
}

function azToCompass16(azDeg: number): string {
  const dirs = [
    'N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW',
  ] as const;
  const norm = ((azDeg % 360) + 360) % 360;
  const idx = Math.round(norm / 22.5) % 16;
  return dirs[idx]!;
}

/**
 * Searches `dsm - dtm` cells within `maxSearchM` (default `6 m`) for the low-canopy
 * corridor (`< maxCanopyM`, default `1.5 m`) preferring cells with the widest local
 * low-canopy clearance around them.
 */
export function findNearestLowCanopySpot(
  spot: Spot,
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  options: LowCanopySearchOptions = {},
): LowCanopySnapResult {
  const maxSearchM = Math.max(1, options.maxSearchM ?? 6);
  const maxCanopyM = options.maxCanopyM ?? 1.5;
  const countRadiusM = Math.max(1, options.countRadiusM ?? 5);
  const keepIfClear = options.keepIfClear ?? true;

  const dsmAnchor = resolveSpotInGrid(spot, dsm);
  const dtmAnchor = resolveSpotInGrid(spot, dtm);

  const zDsmSpot = sampleSurfaceAtEnuOffset(dsm, dsmAnchor, 0, 0);
  const zDtmSpot = sampleSurfaceAtEnuOffset(dtm, dtmAnchor, 0, 0);
  const canopyBeforeM =
    zDsmSpot !== null && zDtmSpot !== null ? Math.max(0, zDsmSpot - zDtmSpot) : 0;

  const stepM = Math.max(0.5, Math.min(1.0, dsm.cellSizeM));
  const scanRadiusM = maxSearchM + 4;
  const cells: Array<{
    eastM: number;
    northM: number;
    distM: number;
    chm: number;
    isLow: boolean;
  }> = [];

  let lowCellsWithin5m = 0;
  const countR2 = countRadiusM * countRadiusM;

  // Sample native grid-aligned ENU offsets around spot so 1 m cells are covered cleanly
  const minOffset = -Math.ceil(scanRadiusM);
  const maxOffset = Math.ceil(scanRadiusM);
  for (let northM = minOffset; northM <= maxOffset; northM += stepM) {
    for (let eastM = minOffset; eastM <= maxOffset; eastM += stepM) {
      const distM = Math.hypot(eastM, northM);
      if (distM > scanRadiusM) continue;
      const zS = sampleSurfaceAtEnuOffset(dsm, dsmAnchor, eastM, northM);
      const zT = sampleSurfaceAtEnuOffset(dtm, dtmAnchor, eastM, northM);
      if (zS === null || zT === null) continue;
      const chm = Math.max(0, zS - zT);
      const isLow = chm < maxCanopyM;
      if (isLow && distM <= Math.sqrt(countR2)) {
        // Count 1 m grid steps within countRadiusM
        if (Math.abs(eastM - Math.round(eastM)) < 1e-6 && Math.abs(northM - Math.round(northM)) < 1e-6) {
          lowCellsWithin5m++;
        }
      }
      cells.push({ eastM, northM, distM, chm, isLow });
    }
  }

  const tallCells = cells.filter((c) => !c.isLow);
  const clearanceOf = (eastM: number, northM: number): number => {
    if (tallCells.length === 0) return scanRadiusM;
    let minD = scanRadiusM;
    for (const tc of tallCells) {
      const d = Math.hypot(eastM - tc.eastM, northM - tc.northM);
      if (d < minD) minD = d;
    }
    return minD;
  };

  const spotClearance = canopyBeforeM < maxCanopyM ? clearanceOf(0, 0) : 0;
  if (keepIfClear && canopyBeforeM < maxCanopyM && spotClearance >= 1.5) {
    return {
      found: true,
      snappedEastM: 0,
      snappedNorthM: 0,
      snappedLat: spot.lat,
      snappedLon: spot.lon,
      shiftM: 0,
      directionDeg: 0,
      directionCompass: '—',
      canopyBeforeM: Number(canopyBeforeM.toFixed(2)),
      canopyAfterM: Number(canopyBeforeM.toFixed(2)),
      lowCellsWithin5m,
    };
  }

  let best: {
    eastM: number;
    northM: number;
    distM: number;
    chm: number;
    score: number;
  } | null = null;

  for (const c of cells) {
    if (!c.isLow || c.distM > maxSearchM) continue;
    const clearance = clearanceOf(c.eastM, c.northM);
    const score = clearance - 0.15 * c.distM - 0.2 * c.chm;
    if (!best || score > best.score) {
      best = { eastM: c.eastM, northM: c.northM, distM: c.distM, chm: c.chm, score };
    }
  }

  if (!best) {
    return {
      found: false,
      snappedEastM: 0,
      snappedNorthM: 0,
      snappedLat: spot.lat,
      snappedLon: spot.lon,
      shiftM: 0,
      directionDeg: 0,
      directionCompass: '—',
      canopyBeforeM: Number(canopyBeforeM.toFixed(2)),
      canopyAfterM: Number(canopyBeforeM.toFixed(2)),
      lowCellsWithin5m,
    };
  }

  const ll = enuToLatLon(best.eastM, best.northM, spot.lat, spot.lon);
  const dirDeg =
    best.distM > 1e-6
      ? ((Math.atan2(best.eastM, best.northM) * RAD2DEG) % 360 + 360) % 360
      : 0;

  return {
    found: true,
    snappedEastM: Number(best.eastM.toFixed(2)),
    snappedNorthM: Number(best.northM.toFixed(2)),
    snappedLat: ll.latDeg,
    snappedLon: ll.lonDeg,
    shiftM: Number(best.distM.toFixed(2)),
    directionDeg: Number(dirDeg.toFixed(1)),
    directionCompass: best.distM > 1e-6 ? azToCompass16(dirDeg) : '—',
    canopyBeforeM: Number(canopyBeforeM.toFixed(2)),
    canopyAfterM: Number(best.chm.toFixed(2)),
    lowCellsWithin5m,
  };
}

function buildSubRayOffsetsDeg(count: number, halfSpanDeg = 0.4): number[] {
  if (count <= 1) return [0];
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) {
    const frac = i / (count - 1);
    offsets.push(-halfSpanDeg + 2 * halfSpanDeg * frac);
  }
  return offsets;
}

function buildSpotStencil(spotErrorM: number): Array<{ dxM: number; dyM: number }> {
  if (spotErrorM <= 0) return [{ dxM: 0, dyM: 0 }];
  const pts: Array<{ dxM: number; dyM: number }> = [{ dxM: 0, dyM: 0 }];
  for (let k = 0; k < 8; k++) {
    const rad = (k * 45) * DEG2RAD;
    pts.push({ dxM: spotErrorM * Math.sin(rad), dyM: spotErrorM * Math.cos(rad) });
  }
  return pts;
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[idx]!;
}

/**
 * Computes canopy height (`DSM - DTM`) summary and histogram within `radiusM` of `spot`.
 */
export function computeCanopyHistogram(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  spot: Spot,
  radiusM = 100,
  canopyThresholdM = DEFAULT_ASSUMPTIONS.canopyThresholdM,
): CanopyHeightSummary {
  const dsmAnchor = resolveSpotInGrid(spot, dsm);
  const dtmAnchor = resolveSpotInGrid(spot, dtm);

  const heights: number[] = [];
  const counts = new Array<number>(CANOPY_BUCKETS.length).fill(0);
  let sumM = 0;
  let woodyCount = 0;
  let nearSpotCanopyM = 0;
  let negativeAnomalyCount = 0;

  const stepM = Math.max(0.5, dsm.cellSizeM);
  const r2 = radiusM * radiusM;

  for (let north = -radiusM; north <= radiusM; north += stepM) {
    for (let east = -radiusM; east <= radiusM; east += stepM) {
      const dist2 = east * east + north * north;
      if (dist2 > r2) continue;

      const zDsm = sampleSurfaceAtEnuOffset(dsm, dsmAnchor, east, north);
      const zDtm = sampleSurfaceAtEnuOffset(dtm, dtmAnchor, east, north);
      if (zDsm === null || zDtm === null) continue;

      const diff = zDsm - zDtm;
      if (diff < -0.5) negativeAnomalyCount++;
      const chm = Math.max(0, diff);

      heights.push(chm);
      sumM += chm;
      if (chm >= canopyThresholdM) woodyCount++;
      if (dist2 <= 4 && chm > nearSpotCanopyM) nearSpotCanopyM = chm;

      for (let b = 0; b < CANOPY_BUCKETS.length; b++) {
        const bucket = CANOPY_BUCKETS[b]!;
        if (chm >= bucket.minM && (bucket.maxM === null || chm < bucket.maxM)) {
          counts[b] = counts[b]! + 1;
          break;
        }
      }
    }
  }

  heights.sort((a, b) => a - b);
  const sampleCount = heights.length;

  return {
    radiusM,
    sampleCount,
    minM: sampleCount > 0 ? heights[0]! : 0,
    medianM: quantileSorted(heights, 0.5),
    p90M: quantileSorted(heights, 0.9),
    maxM: sampleCount > 0 ? heights[sampleCount - 1]! : 0,
    meanM: sampleCount > 0 ? sumM / sampleCount : 0,
    woodyFractionPct: sampleCount > 0 ? (100 * woodyCount) / sampleCount : 0,
    nearSpotCanopyM,
    negativeAnomalyCount,
    bins: CANOPY_BUCKETS.map((b, idx) => ({
      label: b.label,
      minM: b.minM,
      maxM: b.maxM,
      count: counts[idx]!,
      fraction: sampleCount > 0 ? counts[idx]! / sampleCount : 0,
    })),
  };
}

function clampElDeg(elDeg: number): number {
  return Math.max(0, Math.min(90, elDeg));
}

function computeSampleAngleBounds(
  relH: number,
  distM: number,
  pixelSizeM: number,
  verticalErrM: number,
): { nomDeg: number; loDeg: number; hiDeg: number } {
  const nomDeg = Math.atan2(relH, distM) * RAD2DEG;
  if (relH <= 0) {
    return { nomDeg, loDeg: Math.max(0, nomDeg), hiDeg: Math.max(0, nomDeg) };
  }
  const dMinEff = Math.max(1.0, distM - 0.5 * pixelSizeM);
  const dMaxEff = distM + 0.5 * pixelSizeM;
  const activeVErr = relH > 0.25 ? verticalErrM : 0;
  const hiDeg = clampElDeg(Math.atan2(relH + activeVErr, dMinEff) * RAD2DEG);
  const loDeg = clampElDeg(Math.atan2(Math.max(0, relH - activeVErr), dMaxEff) * RAD2DEG);
  return { nomDeg, loDeg, hiDeg };
}

type PlaneFitResult = {
  meanDc: number;
  meanDr: number;
  meanZ: number;
  a: number;
  b: number;
  rms: number;
};

type DsmPatchInspection = {
  col: number;
  row: number;
  elevatedCount: number;
  groundCount: number;
  centerElevated: boolean;
  maxElevatedZ: number;
  plane: PlaneFitResult | null;
  rms: number | null;
};

type OccluderClassification = {
  occluder: OccluderKind;
  diagnosticRoughnessOccluder: OccluderKind;
  dsmRoughnessM: number | null;
};

export type IndexedFootprintEnu = {
  id: string;
  rings: Array<Array<{ e: number; n: number }>>;
  minE: number;
  minN: number;
  maxE: number;
  maxN: number;
};

/**
 * Projects WGS84 `BuildingFootprint` rings into true-north local ENU metres relative to
 * `(anchorLat, anchorLon)` with precomputed bounding boxes for fast ray-march culling.
 */
export function indexFootprintsEnu(
  footprints: readonly BuildingFootprint[],
  anchorLat: number,
  anchorLon: number,
): IndexedFootprintEnu[] {
  const indexed: IndexedFootprintEnu[] = [];
  for (const fp of footprints) {
    if (!fp.rings || fp.rings.length === 0) continue;
    const ringsEnu: Array<Array<{ e: number; n: number }>> = [];
    let minE = Infinity;
    let minN = Infinity;
    let maxE = -Infinity;
    let maxN = -Infinity;

    for (let rIdx = 0; rIdx < fp.rings.length; rIdx++) {
      const ring = fp.rings[rIdx]!;
      if (ring.length < 3) continue;
      const pts: Array<{ e: number; n: number }> = [];
      for (const pt of ring) {
        const enu = latLonToEnu(pt.lat, pt.lon, anchorLat, anchorLon);
        pts.push({ e: enu.eastM, n: enu.northM });
        if (rIdx === 0) {
          if (enu.eastM < minE) minE = enu.eastM;
          if (enu.eastM > maxE) maxE = enu.eastM;
          if (enu.northM < minN) minN = enu.northM;
          if (enu.northM > maxN) maxN = enu.northM;
        }
      }
      if (pts.length >= 3) ringsEnu.push(pts);
    }

    if (ringsEnu.length > 0 && Number.isFinite(minE)) {
      indexed.push({ id: fp.id, rings: ringsEnu, minE, minN, maxE, maxN });
    }
  }
  return indexed;
}

function pointInRingEnu(
  e: number,
  n: number,
  ring: ReadonlyArray<{ e: number; n: number }>,
): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ei = ring[i]!.e;
    const ni = ring[i]!.n;
    const ej = ring[j]!.e;
    const nj = ring[j]!.n;
    const intersects =
      ni > n !== nj > n &&
      e < ((ej - ei) * (n - ni)) / (nj - ni) + ei;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distSqPointToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return (px - projX) * (px - projX) + (py - projY) * (py - projY);
}

/**
 * Returns `true` when `(eastM, northM)` lies inside any indexed building footprint polygon
 * (outer ring minus interior holes) OR within `bufferM` Euclidean distance of any ring edge.
 */
export function pointInBufferedFootprintsEnu(
  eastM: number,
  northM: number,
  indexedFootprints: readonly IndexedFootprintEnu[],
  bufferM = DEFAULT_BUILDING_BUFFER_M,
): boolean {
  if (indexedFootprints.length === 0) return false;
  const buf = Math.max(0, bufferM);
  const bufSq = buf * buf + 1e-9;

  for (const fp of indexedFootprints) {
    if (
      eastM < fp.minE - buf ||
      eastM > fp.maxE + buf ||
      northM < fp.minN - buf ||
      northM > fp.maxN + buf
    ) {
      continue;
    }

    const outer = fp.rings[0]!;
    if (pointInRingEnu(eastM, northM, outer)) {
      let inHole = false;
      for (let h = 1; h < fp.rings.length; h++) {
        if (pointInRingEnu(eastM, northM, fp.rings[h]!)) {
          inHole = true;
          break;
        }
      }
      if (!inHole) return true;
    }

    // Distance to any ring edge <= bufferM (also handles buffer === 0 boundary points)
    for (const ring of fp.rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[j]!;
        const b = ring[i]!;
        if (distSqPointToSegment(eastM, northM, a.e, a.n, b.e, b.n) <= bufSq) {
          return true;
        }
      }
    }
  }
  return false;
}

function gridsShareLayout(a: SurfaceGrid, b: SurfaceGrid): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.cellSizeM === b.cellSizeM &&
    a.originXM === b.originXM &&
    a.originYM === b.originYM &&
    a.crs === b.crs &&
    a.anchorLat === b.anchorLat &&
    a.anchorLon === b.anchorLon
  );
}

function sampleDtmAtDsmCell(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  dsmAnchor: SpotGridAnchor,
  dtmAnchor: SpotGridAnchor,
  shareLayout: boolean,
  col: number,
  row: number,
): number | null {
  if (col < 0 || col >= dsm.width || row < 0 || row >= dsm.height) return null;
  if (shareLayout) {
    const v = dtm.data[row * dtm.width + col];
    return isValidElevation(v, dtm.nodataValue) ? v : null;
  }
  const { eastOff, northOff } = gridCellToEnuOffset(dsm, dsmAnchor, col, row);
  return sampleSurfaceAtEnuOffset(dtm, dtmAnchor, eastOff, northOff);
}

function inspectDsmCell(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  dsmAnchor: SpotGridAnchor,
  dtmAnchor: SpotGridAnchor,
  shareLayout: boolean,
  col: number,
  row: number,
  canopyThresholdM: number,
): { valid: boolean; elevated: boolean; ground: boolean; zDsm: number | null; zDtm: number | null } {
  if (col < 0 || col >= dsm.width || row < 0 || row >= dsm.height) {
    return { valid: false, elevated: false, ground: false, zDsm: null, zDtm: null };
  }
  const zDsm = dsm.data[row * dsm.width + col];
  if (!isValidElevation(zDsm, dsm.nodataValue)) {
    return { valid: false, elevated: false, ground: false, zDsm: null, zDtm: null };
  }
  const zDtm = sampleDtmAtDsmCell(dsm, dtm, dsmAnchor, dtmAnchor, shareLayout, col, row);
  if (zDtm === null) {
    return { valid: false, elevated: false, ground: false, zDsm, zDtm: null };
  }
  const elevated = zDsm - zDtm >= canopyThresholdM;
  return { valid: true, elevated, ground: !elevated, zDsm, zDtm };
}

function fitPlaneOls(
  points: ReadonlyArray<{ dc: number; dr: number; z: number }>,
): PlaneFitResult | null {
  const n = points.length;
  if (n < MIN_POINTS_FOR_PLANE_RESIDUAL) return null;

  let sumDc = 0;
  let sumDr = 0;
  let sumZ = 0;
  for (const pt of points) {
    sumDc += pt.dc;
    sumDr += pt.dr;
    sumZ += pt.z;
  }
  const meanDc = sumDc / n;
  const meanDr = sumDr / n;
  const meanZ = sumZ / n;

  let sUU = 0;
  let sUV = 0;
  let sVV = 0;
  let sUW = 0;
  let sVW = 0;
  for (const pt of points) {
    const u = pt.dc - meanDc;
    const v = pt.dr - meanDr;
    const w = pt.z - meanZ;
    sUU += u * u;
    sUV += u * v;
    sVV += v * v;
    sUW += u * w;
    sVW += v * w;
  }

  const det = sUU * sVV - sUV * sUV;
  if (det < 1e-10) return null;

  const a = (sVV * sUW - sUV * sVW) / det;
  const b = (sUU * sVW - sUV * sUW) / det;

  let errSqSum = 0;
  for (const pt of points) {
    const u = pt.dc - meanDc;
    const v = pt.dr - meanDr;
    const w = pt.z - meanZ;
    const err = w - (a * u + b * v);
    errSqSum += err * err;
  }

  return {
    meanDc,
    meanDr,
    meanZ,
    a,
    b,
    rms: Math.sqrt(errSqSum / n),
  };
}

function evalPlaneAt(fit: PlaneFitResult, dc: number, dr: number): number {
  return fit.meanZ + fit.a * (dc - fit.meanDc) + fit.b * (dr - fit.meanDr);
}

function inspectDsmPatch3x3(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  dsmAnchor: SpotGridAnchor,
  dtmAnchor: SpotGridAnchor,
  shareLayout: boolean,
  centerCol: number,
  centerRow: number,
  canopyThresholdM: number,
): DsmPatchInspection {
  const elevatedPoints: Array<{ dc: number; dr: number; z: number }> = [];
  let groundCount = 0;
  let centerElevated = false;
  let maxElevatedZ = -Infinity;

  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      const cell = inspectDsmCell(
        dsm,
        dtm,
        dsmAnchor,
        dtmAnchor,
        shareLayout,
        centerCol + dc,
        centerRow + dr,
        canopyThresholdM,
      );
      if (!cell.valid || cell.zDsm === null) continue;
      if (cell.elevated) {
        elevatedPoints.push({ dc, dr, z: cell.zDsm });
        if (cell.zDsm > maxElevatedZ) maxElevatedZ = cell.zDsm;
        if (dc === 0 && dr === 0) centerElevated = true;
      } else {
        groundCount++;
      }
    }
  }

  const plane = fitPlaneOls(elevatedPoints);
  return {
    col: centerCol,
    row: centerRow,
    elevatedCount: elevatedPoints.length,
    groundCount,
    centerElevated,
    maxElevatedZ,
    plane,
    rms: plane ? plane.rms : null,
  };
}

function resolveWinningHitCell(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  dsmAnchor: SpotGridAnchor,
  dtmAnchor: SpotGridAnchor,
  shareLayout: boolean,
  hitEastOff: number,
  hitNorthOff: number,
  canopyThresholdM: number,
):
  | { kind: 'elevated'; col: number; row: number; zHit: number }
  | { kind: 'terrain' }
  | { kind: 'unknown' } {
  const { colF, rowF } = enuOffsetToGridCoords(dsm, dsmAnchor, hitEastOff, hitNorthOff);
  const clampCol = (c: number) => Math.max(0, Math.min(dsm.width - 1, c));
  const clampRow = (r: number) => Math.max(0, Math.min(dsm.height - 1, r));

  const nearestCol = clampCol(Math.round(colF));
  const nearestRow = clampRow(Math.round(rowF));
  const nearest = inspectDsmCell(
    dsm,
    dtm,
    dsmAnchor,
    dtmAnchor,
    shareLayout,
    nearestCol,
    nearestRow,
    canopyThresholdM,
  );
  if (nearest.elevated && nearest.zDsm !== null) {
    return { kind: 'elevated', col: nearestCol, row: nearestRow, zHit: nearest.zDsm };
  }

  const c0 = clampCol(Math.floor(colF));
  const r0 = clampRow(Math.floor(rowF));
  const c1 = clampCol(c0 + 1);
  const r1 = clampRow(r0 + 1);
  const corners: Array<[number, number]> = [
    [c0, r0],
    [c1, r0],
    [c0, r1],
    [c1, r1],
  ];

  let bestCorner: { col: number; row: number; zHit: number; dist2: number } | null = null;
  let sawValidGround = nearest.ground;

  for (const [c, r] of corners) {
    const info = inspectDsmCell(
      dsm,
      dtm,
      dsmAnchor,
      dtmAnchor,
      shareLayout,
      c,
      r,
      canopyThresholdM,
    );
    if (info.ground) sawValidGround = true;
    if (!info.elevated || info.zDsm === null) continue;
    const dist2 = (c - colF) * (c - colF) + (r - rowF) * (r - rowF);
    if (
      !bestCorner ||
      info.zDsm > bestCorner.zHit + 1e-6 ||
      (Math.abs(info.zDsm - bestCorner.zHit) <= 1e-6 && dist2 < bestCorner.dist2)
    ) {
      bestCorner = { col: c, row: r, zHit: info.zDsm, dist2 };
    }
  }

  if (bestCorner) {
    return {
      kind: 'elevated',
      col: bestCorner.col,
      row: bestCorner.row,
      zHit: bestCorner.zHit,
    };
  }
  return sawValidGround ? { kind: 'terrain' } : { kind: 'unknown' };
}

function normalizeAzDeg360(az: number): number {
  const m = az % 360;
  return m < 0 ? m + 360 : m;
}

function isAzimuthInBareSector(
  azDeg: number,
  sectors: readonly BareAllYearSectorTag[],
): boolean {
  if (sectors.length === 0) return false;
  const az = normalizeAzDeg360(azDeg);
  for (const s of sectors) {
    if (!Number.isFinite(s.startAzDeg) || !Number.isFinite(s.endAzDeg)) continue;
    if (Math.abs(s.endAzDeg - s.startAzDeg) >= 360) return true;
    const start = normalizeAzDeg360(s.startAzDeg);
    const end = normalizeAzDeg360(s.endAzDeg);
    if (start <= end) {
      if (az >= start && az <= end) return true;
    } else if (az >= start || az <= end) {
      return true;
    }
  }
  return false;
}

function classifyElevatedHitWithFootprints(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  dsmAnchor: SpotGridAnchor,
  dtmAnchor: SpotGridAnchor,
  shareLayout: boolean,
  hitEastOff: number,
  hitNorthOff: number,
  raySinAz: number,
  rayCosAz: number,
  canopyThresholdM: number,
  structureMaxResidualM: number,
  vegetationMinResidualM: number,
  indexedFootprints: readonly IndexedFootprintEnu[],
  buildingBufferM: number,
  indexedBareZones: readonly IndexedFootprintEnu[],
  isBareSector: boolean,
): OccluderClassification {
  const resolved = resolveWinningHitCell(
    dsm,
    dtm,
    dsmAnchor,
    dtmAnchor,
    shareLayout,
    hitEastOff,
    hitNorthOff,
    canopyThresholdM,
  );
  if (resolved.kind === 'terrain') {
    return {
      occluder: 'terrain',
      diagnosticRoughnessOccluder: 'terrain',
      dsmRoughnessM: null,
    };
  }

  const insideFootprint = pointInBufferedFootprintsEnu(
    hitEastOff,
    hitNorthOff,
    indexedFootprints,
    buildingBufferM,
  );

  if (resolved.kind === 'unknown') {
    return {
      occluder: insideFootprint ? 'structure' : 'unknown',
      diagnosticRoughnessOccluder: 'unknown',
      dsmRoughnessM: null,
    };
  }

  const diag = classifyElevatedRoughnessDiagnostic(
    dsm,
    dsmAnchor,
    dtm,
    dtmAnchor,
    shareLayout,
    resolved.col,
    resolved.row,
    resolved.zHit,
    raySinAz,
    rayCosAz,
    canopyThresholdM,
    structureMaxResidualM,
    vegetationMinResidualM,
  );

  // Hard invariant: buffered building footprints stay strictly `'structure'` even if dead-tree tags overlap.
  let occluder: OccluderKind;
  if (insideFootprint) {
    occluder = 'structure';
  } else if (
    isBareSector ||
    pointInBufferedFootprintsEnu(hitEastOff, hitNorthOff, indexedBareZones, 0)
  ) {
    occluder = 'bare_all_year';
  } else {
    occluder = 'vegetation';
  }

  return {
    occluder,
    diagnosticRoughnessOccluder: diag.occluder,
    dsmRoughnessM: diag.dsmRoughnessM,
  };
}

function classifyElevatedRoughnessDiagnostic(
  dsm: SurfaceGrid,
  dsmAnchor: SpotGridAnchor,
  dtm: SurfaceGrid,
  dtmAnchor: SpotGridAnchor,
  shareLayout: boolean,
  colHit: number,
  rowHit: number,
  zHit: number,
  raySinAz: number,
  rayCosAz: number,
  canopyThresholdM: number,
  structureMaxResidualM: number,
  vegetationMinResidualM: number,
): { occluder: OccluderKind; dsmRoughnessM: number | null } {
  const patchCache = new Map<string, DsmPatchInspection>();
  const getPatch = (c: number, r: number): DsmPatchInspection => {
    const key = `${c},${r}`;
    const existing = patchCache.get(key);
    if (existing) return existing;
    const p = inspectDsmPatch3x3(
      dsm,
      dtm,
      dsmAnchor,
      dtmAnchor,
      shareLayout,
      c,
      r,
      canopyThresholdM,
    );
    patchCache.set(key, p);
    return p;
  };

  const centerPatch = getPatch(colHit, rowHit);

  // Fast path: unobstructed interior 3x3 patch that is cleanly planar.
  if (
    centerPatch.groundCount === 0 &&
    centerPatch.elevatedCount >= MIN_ELEVATED_CELLS_FOR_CLASSIFICATION &&
    centerPatch.rms !== null &&
    centerPatch.rms <= structureMaxResidualM
  ) {
    return { occluder: 'structure', dsmRoughnessM: Number(centerPatch.rms.toFixed(4)) };
  }

  // Compute 1- and 2-cell inward shifts behind the hit cell along the ray,
  // starting from the hit cell center and scaled so diagonal rays advance full Chebyshev rings.
  const hitCellEnu = gridCellToEnuOffset(dsm, dsmAnchor, colHit, rowHit);
  const chebScale = 1 / Math.max(1e-6, Math.abs(raySinAz), Math.abs(rayCosAz));
  const inwardSteps: Array<{ col: number; row: number }> = [];
  for (let k = 1; k <= 2; k++) {
    const stepM = k * dsm.cellSizeM * chebScale;
    const { colF, rowF } = enuOffsetToGridCoords(
      dsm,
      dsmAnchor,
      hitCellEnu.eastOff + stepM * raySinAz,
      hitCellEnu.northOff + stepM * rayCosAz,
    );
    const c = Math.max(0, Math.min(dsm.width - 1, Math.round(colF)));
    const r = Math.max(0, Math.min(dsm.height - 1, Math.round(rowF)));
    if (c === colHit && r === rowHit) continue;
    const cell = inspectDsmCell(
      dsm,
      dtm,
      dsmAnchor,
      dtmAnchor,
      shareLayout,
      c,
      r,
      canopyThresholdM,
    );
    // Stop advancing along the ray if a ground gap separates the hit from what lies behind it.
    if (!cell.elevated) break;
    if (!inwardSteps.some((s) => s.col === c && s.row === r)) {
      inwardSteps.push({ col: c, row: r });
    }
  }

  const neighbors8: Array<{ col: number; row: number }> = [];
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (dc === 0 && dr === 0) continue;
      const c = colHit + dc;
      const r = rowHit + dr;
      const cell = inspectDsmCell(
        dsm,
        dtm,
        dsmAnchor,
        dtmAnchor,
        shareLayout,
        c,
        r,
        canopyThresholdM,
      );
      if (cell.elevated) neighbors8.push({ col: c, row: r });
    }
  }

  const isEdgeOrSparseHit =
    centerPatch.groundCount > 0 ||
    centerPatch.elevatedCount < MIN_ELEVATED_CELLS_FOR_CLASSIFICATION;

  const ring2Connected: Array<{ col: number; row: number }> = [];
  if (isEdgeOrSparseHit) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        if (Math.max(Math.abs(dc), Math.abs(dr)) !== 2) continue;
        const c = colHit + dc;
        const r = rowHit + dr;
        const cell = inspectDsmCell(
          dsm,
          dtm,
          dsmAnchor,
          dtmAnchor,
          shareLayout,
          c,
          r,
          canopyThresholdM,
        );
        if (!cell.elevated) continue;
        const bridged = neighbors8.some(
          (n) => Math.abs(n.col - c) <= 1 && Math.abs(n.row - r) <= 1,
        );
        if (bridged) ring2Connected.push({ col: c, row: r });
      }
    }
  }

  const structureCandidates: DsmPatchInspection[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (c: number, r: number) => {
    const key = `${c},${r}`;
    if (seenCandidates.has(key)) return;
    seenCandidates.add(key);
    structureCandidates.push(getPatch(c, r));
  };

  for (const s of inwardSteps) addCandidate(s.col, s.row);
  for (const n of neighbors8) addCandidate(n.col, n.row);
  for (const r2 of ring2Connected) addCandidate(r2.col, r2.row);
  addCandidate(colHit, rowHit);

  const planeMatchesHit = (patch: DsmPatchInspection): boolean => {
    if (!patch.plane) return false;
    const zPlaneAtHit = evalPlaneAt(patch.plane, colHit - patch.col, rowHit - patch.row);
    if (centerPatch.groundCount === 0) {
      return Math.abs(zPlaneAtHit - zHit) <= Math.max(0.35, 1.5 * structureMaxResidualM);
    }
    return zPlaneAtHit >= zHit - 0.5 && patch.maxElevatedZ >= zHit - 1.5;
  };

  // Building-eave & gable-ridge guard: check clean interior elevated patches (groundCount === 0) first,
  // then any 7+/9 elevated planar patch matching the hit height.
  for (const requireNoGround of [true, false]) {
    for (const cand of structureCandidates) {
      if (requireNoGround && cand.groundCount > 0) continue;
      if (
        cand.elevatedCount >= MIN_ELEVATED_CELLS_FOR_CLASSIFICATION &&
        cand.rms !== null &&
        cand.rms <= structureMaxResidualM &&
        planeMatchesHit(cand)
      ) {
        return { occluder: 'structure', dsmRoughnessM: Number(cand.rms.toFixed(4)) };
      }
    }
  }

  // Not a planar structure. Evaluate for vegetation (>= 7/9 elevated cells and rough) vs unknown.
  const inwardPatches = inwardSteps
    .map((s) => getPatch(s.col, s.row))
    .filter((p) => p.maxElevatedZ >= zHit - 1.5);

  let evaluatedPatch: DsmPatchInspection | null = null;
  if (
    centerPatch.groundCount === 0 &&
    centerPatch.elevatedCount >= MIN_ELEVATED_CELLS_FOR_CLASSIFICATION
  ) {
    evaluatedPatch = centerPatch;
  } else {
    evaluatedPatch =
      inwardPatches.find(
        (p) =>
          p.groundCount === 0 &&
          p.elevatedCount >= MIN_ELEVATED_CELLS_FOR_CLASSIFICATION,
      ) ??
      [...inwardPatches, centerPatch].find(
        (p) => p.elevatedCount >= MIN_ELEVATED_CELLS_FOR_CLASSIFICATION,
      ) ??
      null;
  }

  if (!evaluatedPatch || evaluatedPatch.rms === null) {
    return {
      occluder: 'unknown',
      dsmRoughnessM: centerPatch.rms !== null ? Number(centerPatch.rms.toFixed(4)) : null,
    };
  }

  const roundedRms = Number(evaluatedPatch.rms.toFixed(4));
  if (evaluatedPatch.rms >= vegetationMinResidualM) {
    return { occluder: 'vegetation', dsmRoughnessM: roundedRms };
  }
  return { occluder: 'unknown', dsmRoughnessM: roundedRms };
}

/**
 * Full two-zone surface ray-marcher and diagnostic analyzer:
 * - Zone 1 (`0..radiusM`, default `100 m`): 1 m DSM + 1 m bare-earth DTM
 * - Zone 2 (`radiusM..terrainRadiusM`, default `100 m..2 km`): 2 m mosaic DSM (`farDsm`)
 *   for combined canopy+buildings+terrain AND 2 m mosaic DTM (`farDtm`) for bare-earth terrain-only mask.
 */
export function analyzeSurface(
  spot: Spot,
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  options: MaskFromSurfaceOptions = {},
): SurfaceAnalysisResult {
  const radiusM = options.radiusM ?? 100;
  const terrainRadiusM = Math.max(radiusM, options.terrainRadiusM ?? 2000);
  const minTerrainDistanceM = Math.max(0, options.minTerrainDistanceM ?? DEFAULT_MIN_TERRAIN_DIST_M);
  const nearCanopyMinM = Math.max(0, options.nearCanopyMinM ?? DEFAULT_NEAR_CANOPY_MIN_M);
  const tiltRadiusM = Math.max(1, options.tiltRadiusM ?? DEFAULT_TILT_RADIUS_M);
  const dsmStepM = options.dsmStepM ?? Math.max(0.5, 0.5 * dsm.cellSizeM);
  const dtmStepM = options.dtmStepM ?? Math.max(1.0, options.farDtm?.cellSizeM ?? dtm.cellSizeM);
  const dsmSubRays = buildSubRayOffsetsDeg(options.dsmSubRaysPerDeg ?? 3, 0.35);
  const dtmSubRays = buildSubRayOffsetsDeg(options.dtmSubRaysPerDeg ?? 5, 0.4);
  const spotErrorM = Math.max(0, options.spotErrorM ?? 2.0);
  const pixelSizeM = Math.max(0, options.pixelSizeM ?? dsm.cellSizeM);
  const dsmVerticalErrorM = Math.max(0, options.dsmVerticalErrorM ?? 0.3);
  const dtmVerticalErrorM = Math.max(0, options.dtmVerticalErrorM ?? 0.05);
  const includeEarthCurvature = options.includeEarthCurvature ?? true;

  const canopyThresholdM = Math.max(
    0,
    options.canopyThresholdM ??
      options.assumptions?.canopyThresholdM ??
      DEFAULT_ASSUMPTIONS.canopyThresholdM,
  );
  const structureMaxResidualM = Math.max(
    0,
    options.structureMaxResidualM ?? DEFAULT_STRUCTURE_MAX_RESIDUAL_M,
  );
  const vegetationMinResidualM = Math.max(
    structureMaxResidualM,
    options.vegetationMinResidualM ?? DEFAULT_VEGETATION_MIN_RESIDUAL_M,
  );
  const buildingFootprints = options.buildingFootprints ?? [];
  const buildingBufferM = Math.max(0, options.buildingBufferM ?? DEFAULT_BUILDING_BUFFER_M);
  const buildingFootprintsSource =
    options.buildingFootprintsSource ??
    (buildingFootprints.length > 0 ? buildingFootprints[0]!.source : 'none');
  const indexedFootprints = indexFootprintsEnu(buildingFootprints, spot.lat, spot.lon);
  const bareAllYearZones = options.bareAllYearZones ?? [];
  const indexedBareZones = indexFootprintsEnu(
    bareAllYearZones.map((z) => ({
      id: z.id,
      source: 'synthetic' as const,
      rings: [z.ring],
    })),
    spot.lat,
    spot.lon,
  );
  const spotBareSectors = (options.bareAllYearSectors ?? []).filter(
    (s) => s.spotId === spot.id,
  );

  const assumptions: SurfacePriorAssumptions = {
    assumedLeafOnCrownExtraM: Math.max(0, options.assumptions?.assumedLeafOnCrownExtraM ?? 0),
    assumedGrowthSince2022M: Math.max(0, options.assumptions?.assumedGrowthSince2022M ?? 0),
    canopyThresholdM,
  };
  const extraAssumptionM =
    assumptions.assumedLeafOnCrownExtraM + assumptions.assumedGrowthSince2022M;
  const hasAssumptions = extraAssumptionM > 0;

  const leafState: LeafState = options.leafOverride ?? 'unknown';
  const leafReason =
    options.leafReason ??
    (leafState === 'unknown'
      ? 'Regional 2022 campaign window (Oct 1–24, 2022) spans leaf transition without verified per-swath flight dates; tagged unknown.'
      : `Explicit leaf override (${leafState}) provided by caller.`);

  const datasetId =
    options.datasetId ??
    dsm.datasetId ??
    'NRCAN-HRDEM-1m+mosaic-2m';
  const utc = options.utc ?? new Date().toISOString();
  const hEyeM = options.hEyeM ?? DEFAULT_H_EYE_M;

  const dsmAnchor = resolveSpotInGrid(spot, dsm);
  const dtmAnchor = resolveSpotInGrid(spot, dtm);
  const farDsmGrid = options.farDsm ?? null;
  const farDtmGrid = options.farDtm ?? null;
  const farDsmAnchor = farDsmGrid ? resolveSpotInGrid(spot, farDsmGrid) : null;
  const farDtmAnchor = farDtmGrid ? resolveSpotInGrid(spot, farDtmGrid) : null;

  const spotGround3x3 = sampleDtm3x3Mean(dtm, dtmAnchor, 0, 0);
  const spotGroundElevM =
    spotGround3x3.elevM ??
    (farDtmGrid && farDtmAnchor
      ? sampleSurfaceAtEnuOffset(farDtmGrid, farDtmAnchor, 0, 0)
      : null) ??
    spot.elevM ??
    0;
  const spotGroundSampleCount = spotGround3x3.sampleCount;

  const localTiltRaw = computeLocalTerrainTilt(spot, dtm, tiltRadiusM);
  const localTilt =
    buildingFootprints.length > 0
      ? computeLocalTerrainTilt(spot, dtm, tiltRadiusM, {
          buildingFootprints,
          buildingBufferM,
        })
      : { ...localTiltRaw, excludedBuildingCells: 0 };

  const stencil = buildSpotStencil(spotErrorM);
  const stencilGroundZ = stencil.map((pt) => {
    const zG =
      sampleDtm3x3Mean(dtm, dtmAnchor, pt.dxM, pt.dyM).elevM ?? spotGroundElevM;
    return zG + hEyeM;
  });

  const dMinLocal = Math.max(1.0, 0.5 * dsm.cellSizeM);
  const dsmLocalNom = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalLo = new Float64Array(HORIZON_MASK_BINS).fill(90);
  const dsmLocalHi = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalDist = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalHeight = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalEast = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalNorth = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalSinAz = new Float64Array(HORIZON_MASK_BINS);
  const dsmLocalCosAz = new Float64Array(HORIZON_MASK_BINS);

  const farCombinedNom = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedLo = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedHi = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedDist = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedHeight = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedEast = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedNorth = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedSinAz = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedCosAz = new Float64Array(HORIZON_MASK_BINS);
  const farCombinedSource = new Uint8Array(HORIZON_MASK_BINS); // 0 none, 1 farDsm/dsm, 2 dtmFallback

  const terrainRawNom = new Float64Array(HORIZON_MASK_BINS).fill(-90);
  const terrainNom = new Float64Array(HORIZON_MASK_BINS);
  const terrainLo = new Float64Array(HORIZON_MASK_BINS).fill(90);
  const terrainHi = new Float64Array(HORIZON_MASK_BINS);

  const assumedExtraNom = hasAssumptions ? new Float64Array(HORIZON_MASK_BINS) : null;

  // --- Zone 1 (0 .. radiusM): 9-point spot stencil over 1 m DSM and 1 m DTM ---
  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    let minDsmAcrossSpot = 90;
    let maxDsmAcrossSpot = 0;
    let minDtmAcrossSpot = 90;
    let maxDtmAcrossSpot = 0;
    let nominalDsmMax = 0;
    let nominalDsmDist = 0;
    let nominalDsmH = 0;
    let nominalDsmEast = 0;
    let nominalDsmNorth = 0;
    let nominalDsmSinAz = 0;
    let nominalDsmCosAz = 1;
    let nominalDtmMaxRaw = -90;
    let nominalAssumedMax = 0;

    for (let sIdx = 0; sIdx < stencil.length; sIdx++) {
      const origin = stencil[sIdx]!;
      const zEye = stencilGroundZ[sIdx]!;
      let spotDsmLoCandidate = 0;
      let spotDsmHiCandidate = 0;
      let spotDtmLoCandidate = 0;
      let spotDtmHiCandidate = 0;

      for (const subOffset of dsmSubRays) {
        const rayRad = (az + subOffset) * DEG2RAD;
        const sinAz = Math.sin(rayRad);
        const cosAz = Math.cos(rayRad);

        for (let d = dMinLocal; d <= radiusM + 1e-6; d += dsmStepM) {
          const dist = Math.min(d, radiusM);
          const eastOff = origin.dxM + dist * sinAz;
          const northOff = origin.dyM + dist * cosAz;
          const curvDrop = includeEarthCurvature
            ? (dist * dist) / (2 * EFFECTIVE_EARTH_RADIUS_M)
            : 0;

          const zDtm = sampleSurfaceAtEnuOffset(dtm, dtmAnchor, eastOff, northOff);
          const zDsm = sampleSurfaceAtEnuOffset(dsm, dsmAnchor, eastOff, northOff);

          if (zDtm !== null && dist >= minTerrainDistanceM) {
            const relT = zDtm - zEye - curvDrop;
            const bT = computeSampleAngleBounds(
              relT,
              dist,
              dtm.cellSizeM,
              dtmVerticalErrorM,
            );
            if (sIdx === 0 && bT.nomDeg > nominalDtmMaxRaw) {
              nominalDtmMaxRaw = bT.nomDeg;
            }
            if (bT.loDeg > spotDtmLoCandidate) spotDtmLoCandidate = bT.loDeg;
            if (bT.hiDeg > spotDtmHiCandidate) spotDtmHiCandidate = bT.hiDeg;
          }

          if (zDsm !== null) {
            const relS = zDsm - zEye - curvDrop;
            const canopyHeight = zDtm !== null ? zDsm - zDtm : relS;
            const countDsmStep =
              dist >= minTerrainDistanceM || canopyHeight >= nearCanopyMinM;
            if (countDsmStep) {
              const isCanopy =
                zDtm !== null ? canopyHeight > 0.25 : relS > 0.25;
              const bS = computeSampleAngleBounds(
                relS,
                dist,
                pixelSizeM,
                isCanopy ? dsmVerticalErrorM : dtmVerticalErrorM,
              );
              if (sIdx === 0) {
                const clampedNom = clampElDeg(bS.nomDeg);
                if (clampedNom > nominalDsmMax) {
                  nominalDsmMax = clampedNom;
                  nominalDsmDist = dist;
                  nominalDsmH = Math.max(0, relS);
                  nominalDsmEast = eastOff;
                  nominalDsmNorth = northOff;
                  nominalDsmSinAz = sinAz;
                  nominalDsmCosAz = cosAz;
                }
                if (assumedExtraNom !== null) {
                  const canopyAbove =
                    zDtm !== null && canopyHeight >= assumptions.canopyThresholdM;
                  const relAssumed =
                    relS + (canopyAbove ? extraAssumptionM : 0);
                  const elAssumed = clampElDeg(Math.atan2(relAssumed, dist) * RAD2DEG);
                  if (elAssumed > nominalAssumedMax) nominalAssumedMax = elAssumed;
                }
              }
              if (bS.loDeg > spotDsmLoCandidate) spotDsmLoCandidate = bS.loDeg;
              if (bS.hiDeg > spotDsmHiCandidate) spotDsmHiCandidate = bS.hiDeg;
            }
          }
        }
      }

      if (spotDsmLoCandidate < minDsmAcrossSpot) minDsmAcrossSpot = spotDsmLoCandidate;
      if (spotDsmHiCandidate > maxDsmAcrossSpot) maxDsmAcrossSpot = spotDsmHiCandidate;
      if (spotDtmLoCandidate < minDtmAcrossSpot) minDtmAcrossSpot = spotDtmLoCandidate;
      if (spotDtmHiCandidate > maxDtmAcrossSpot) maxDtmAcrossSpot = spotDtmHiCandidate;
    }

    dsmLocalNom[az] = nominalDsmMax;
    dsmLocalLo[az] = Math.min(nominalDsmMax, minDsmAcrossSpot);
    dsmLocalHi[az] = Math.max(nominalDsmMax, maxDsmAcrossSpot);
    dsmLocalDist[az] = nominalDsmDist;
    dsmLocalHeight[az] = nominalDsmH;
    dsmLocalEast[az] = nominalDsmEast;
    dsmLocalNorth[az] = nominalDsmNorth;
    dsmLocalSinAz[az] = nominalDsmSinAz;
    dsmLocalCosAz[az] = nominalDsmCosAz;

    terrainRawNom[az] = nominalDtmMaxRaw;
    const clampedDtmNom = clampElDeg(nominalDtmMaxRaw);
    terrainNom[az] = clampedDtmNom;
    terrainLo[az] = Math.min(clampedDtmNom, minDtmAcrossSpot);
    terrainHi[az] = Math.max(clampedDtmNom, maxDtmAcrossSpot);
    if (assumedExtraNom) assumedExtraNom[az] = nominalAssumedMax;
  }

  // --- Zone 2 (radiusM .. terrainRadiusM): 2 m mosaic DSM + 2 m mosaic DTM ---
  const zEyeCenter = stencilGroundZ[0]!;
  const farDsmCellM = farDsmGrid?.cellSizeM ?? dsm.cellSizeM;
  const farDtmCellM = farDtmGrid?.cellSizeM ?? dtm.cellSizeM;
  const dStartZone2 = Math.max(dMinLocal, minTerrainDistanceM, radiusM + 0.5 * dtmStepM);

  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    let bestFarDsmNom = 0;
    let bestFarDsmLo = 0;
    let bestFarDsmHi = 0;
    let bestFarDsmDist = 0;
    let bestFarDsmH = 0;
    let bestFarSource = 0;
    let bestFarEast = 0;
    let bestFarNorth = 0;
    let bestFarSinAz = 0;
    let bestFarCosAz = 1;
    let bestFarAssumed = 0;

    let bestFarDtmRaw = terrainRawNom[az]!;
    let bestFarDtmLo = 0;
    let bestFarDtmHi = 0;

    for (const subOffset of dtmSubRays) {
      const rayRad = (az + subOffset) * DEG2RAD;
      const sinAz = Math.sin(rayRad);
      const cosAz = Math.cos(rayRad);

      for (let d = dStartZone2; d <= terrainRadiusM + 1e-6; d += dtmStepM) {
        const dist = Math.min(d, terrainRadiusM);
        const eastOff = dist * sinAz;
        const northOff = dist * cosAz;
        const curvDrop = includeEarthCurvature
          ? (dist * dist) / (2 * EFFECTIVE_EARTH_RADIUS_M)
          : 0;

        // 2 m mosaic DTM (falling back to primary `dtm` if `farDtm` was not supplied)
        const zFarDtm =
          farDtmGrid && farDtmAnchor
            ? sampleSurfaceAtEnuOffset(farDtmGrid, farDtmAnchor, eastOff, northOff)
            : sampleSurfaceAtEnuOffset(dtm, dtmAnchor, eastOff, northOff);

        if (zFarDtm !== null) {
          const relT = zFarDtm - zEyeCenter - curvDrop;
          const bT = computeSampleAngleBounds(
            relT,
            dist,
            farDtmCellM + 2 * spotErrorM,
            dtmVerticalErrorM,
          );
          if (bT.nomDeg > bestFarDtmRaw) bestFarDtmRaw = bT.nomDeg;
          if (bT.loDeg > bestFarDtmLo) bestFarDtmLo = bT.loDeg;
          if (bT.hiDeg > bestFarDtmHi) bestFarDtmHi = bT.hiDeg;
        }

        // 2 m mosaic DSM (falling back to primary `dsm`, then `zFarDtm` if `farDsm` not supplied)
        let zFarDsm: number | null = null;
        let usedSource = 1;
        if (farDsmGrid && farDsmAnchor) {
          zFarDsm = sampleSurfaceAtEnuOffset(farDsmGrid, farDsmAnchor, eastOff, northOff);
        } else {
          zFarDsm = sampleSurfaceAtEnuOffset(dsm, dsmAnchor, eastOff, northOff);
          if (zFarDsm === null && zFarDtm !== null) {
            zFarDsm = zFarDtm;
            usedSource = 2;
          }
        }

        if (zFarDsm !== null) {
          const relS = zFarDsm - zEyeCenter - curvDrop;
          const isCanopy =
            usedSource === 1 &&
            (zFarDtm !== null ? zFarDsm - zFarDtm > 0.25 : relS > 0.25);
          const bS = computeSampleAngleBounds(
            relS,
            dist,
            farDsmCellM + 2 * spotErrorM,
            isCanopy ? dsmVerticalErrorM : dtmVerticalErrorM,
          );
          const clampedNom = clampElDeg(bS.nomDeg);
          if (clampedNom > bestFarDsmNom) {
            bestFarDsmNom = clampedNom;
            bestFarDsmDist = dist;
            bestFarDsmH = Math.max(0, relS);
            bestFarSource = usedSource;
            bestFarEast = eastOff;
            bestFarNorth = northOff;
            bestFarSinAz = sinAz;
            bestFarCosAz = cosAz;
          }
          if (bS.loDeg > bestFarDsmLo) bestFarDsmLo = bS.loDeg;
          if (bS.hiDeg > bestFarDsmHi) bestFarDsmHi = bS.hiDeg;

          if (assumedExtraNom) {
            const canopyAbove =
              usedSource === 1 &&
              zFarDtm !== null &&
              zFarDsm - zFarDtm >= assumptions.canopyThresholdM;
            const relAssumed = relS + (canopyAbove ? extraAssumptionM : 0);
            const elAssumed = clampElDeg(Math.atan2(relAssumed, dist) * RAD2DEG);
            if (elAssumed > bestFarAssumed) bestFarAssumed = elAssumed;
          }
        }
      }
    }

    farCombinedNom[az] = bestFarDsmNom;
    farCombinedLo[az] = bestFarDsmLo;
    farCombinedHi[az] = bestFarDsmHi;
    farCombinedDist[az] = bestFarDsmDist;
    farCombinedHeight[az] = bestFarDsmH;
    farCombinedEast[az] = bestFarEast;
    farCombinedNorth[az] = bestFarNorth;
    farCombinedSinAz[az] = bestFarSinAz;
    farCombinedCosAz[az] = bestFarCosAz;
    farCombinedSource[az] = bestFarSource;

    terrainRawNom[az] = bestFarDtmRaw;
    const clampedFarDtm = clampElDeg(bestFarDtmRaw);
    terrainNom[az] = Math.max(terrainNom[az]!, clampedFarDtm);
    terrainLo[az] = Math.max(terrainLo[az]!, bestFarDtmLo);
    terrainHi[az] = Math.max(terrainHi[az]!, bestFarDtmHi);
    if (assumedExtraNom && bestFarAssumed > assumedExtraNom[az]!) {
      assumedExtraNom[az] = bestFarAssumed;
    }
  }

  // Merge Zone 1 & Zone 2 into final per-degree bins + contracts
  const zone1ShareLayout = gridsShareLayout(dsm, dtm);
  const farDsmEffective = farDsmGrid ?? dsm;
  const farDtmEffective = farDtmGrid ?? dtm;
  const farDsmAnchorEffective = farDsmAnchor ?? dsmAnchor;
  const farDtmAnchorEffective = farDtmAnchor ?? dtmAnchor;
  const zone2ShareLayout = gridsShareLayout(farDsmEffective, farDtmEffective);

  const bins: AzimuthHorizonBin[] = new Array(HORIZON_MASK_BINS);
  const combinedLoArr = new Array<number>(HORIZON_MASK_BINS);
  const combinedHiArr = new Array<number>(HORIZON_MASK_BINS);
  const terrainElArr = new Array<number>(HORIZON_MASK_BINS);
  const terrainLoArr = new Array<number>(HORIZON_MASK_BINS);
  const terrainHiArr = new Array<number>(HORIZON_MASK_BINS);
  const dsmLocalLoArr = new Array<number>(HORIZON_MASK_BINS);
  const dsmLocalHiArr = new Array<number>(HORIZON_MASK_BINS);
  const occluderArr = new Array<OccluderKind>(HORIZON_MASK_BINS);
  const observations: Observation[] = new Array(HORIZON_MASK_BINS);

  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    const localEl = dsmLocalNom[az]!;
    const farEl = farCombinedNom[az]!;
    const tEl = terrainNom[az]!;
    const combinedEl = Math.max(localEl, farEl, tEl);

    const loDeg = clampElDeg(Math.max(dsmLocalLo[az]!, farCombinedLo[az]!, terrainLo[az]!));
    const hiDeg = clampElDeg(
      Math.max(combinedEl, dsmLocalHi[az]!, farCombinedHi[az]!, terrainHi[az]!),
    );
    const tLo = clampElDeg(Math.min(tEl, terrainLo[az]!));
    const tHi = clampElDeg(Math.max(tEl, terrainHi[az]!));

    let dominantZone: DominantHorizonZone = 'none';
    let obstacleDistM: number | null = null;
    let obstacleHeightAboveSpotM: number | null = null;

    if (combinedEl > 0.01) {
      if (localEl >= farEl && localEl >= tEl) {
        dominantZone = 'dsm-100m';
        obstacleDistM = dsmLocalDist[az]!;
        obstacleHeightAboveSpotM = dsmLocalHeight[az]!;
      } else if (farEl >= tEl && farCombinedSource[az] === 1) {
        dominantZone = 'dsm-2km';
        obstacleDistM = farCombinedDist[az]!;
        obstacleHeightAboveSpotM = farCombinedHeight[az]!;
      } else {
        dominantZone = farCombinedSource[az] === 2 ? 'dtm-fallback' : 'dsm-2km';
        obstacleDistM = farCombinedDist[az]! > 0 ? farCombinedDist[az]! : null;
        obstacleHeightAboveSpotM =
          farCombinedDist[az]! > 0 ? farCombinedHeight[az]! : null;
      }
    }

    let classification: OccluderClassification;
    if (
      combinedEl <= 0.01 ||
      dominantZone === 'none' ||
      dominantZone === 'dtm-fallback' ||
      combinedEl <= tEl + 0.25
    ) {
      classification = {
        occluder: 'terrain',
        diagnosticRoughnessOccluder: 'terrain',
        dsmRoughnessM: null,
      };
    } else if (dominantZone === 'dsm-100m') {
      classification = classifyElevatedHitWithFootprints(
        dsm,
        dtm,
        dsmAnchor,
        dtmAnchor,
        zone1ShareLayout,
        dsmLocalEast[az]!,
        dsmLocalNorth[az]!,
        dsmLocalSinAz[az]!,
        dsmLocalCosAz[az]!,
        canopyThresholdM,
        structureMaxResidualM,
        vegetationMinResidualM,
        indexedFootprints,
        buildingBufferM,
        indexedBareZones,
        isAzimuthInBareSector(az, spotBareSectors),
      );
    } else {
      classification = classifyElevatedHitWithFootprints(
        farDsmEffective,
        farDtmEffective,
        farDsmAnchorEffective,
        farDtmAnchorEffective,
        zone2ShareLayout,
        farCombinedEast[az]!,
        farCombinedNorth[az]!,
        farCombinedSinAz[az]!,
        farCombinedCosAz[az]!,
        canopyThresholdM,
        structureMaxResidualM,
        vegetationMinResidualM,
        indexedFootprints,
        buildingBufferM,
        indexedBareZones,
        isAzimuthInBareSector(az, spotBareSectors),
      );
    }

    combinedLoArr[az] = loDeg;
    combinedHiArr[az] = hiDeg;
    terrainElArr[az] = tEl;
    terrainLoArr[az] = tLo;
    terrainHiArr[az] = tHi;
    dsmLocalLoArr[az] = clampElDeg(dsmLocalLo[az]!);
    dsmLocalHiArr[az] = clampElDeg(dsmLocalHi[az]!);
    occluderArr[az] = classification.occluder;

    bins[az] = {
      azDeg: az,
      dsmLocalElDeg: localEl,
      combinedElDeg: combinedEl,
      terrainElDeg: tEl,
      terrainRawElDeg: terrainRawNom[az]!,
      loDeg,
      hiDeg,
      terrainLoDeg: tLo,
      terrainHiDeg: tHi,
      dominantZone,
      obstacleDistM,
      obstacleHeightAboveSpotM,
      occluder: classification.occluder,
      dsmRoughnessM: classification.dsmRoughnessM,
      diagnosticRoughnessOccluder: classification.diagnosticRoughnessOccluder,
    };

    const midDeg = 0.5 * (loDeg + hiDeg);
    const halfWidthDeg = Math.max(0.5, 0.5 * (hiDeg - loDeg));
    const confidence = Math.max(0.5, Math.min(0.95, 1 - halfWidthDeg / 10));

    observations[az] = {
      spotId: spot.id,
      utc,
      sunAzDeg: az,
      sunElDeg: midDeg,
      kind: 'geodata',
      maskElDeg: midDeg,
      azRangeDeg: [az, az],
      confidence,
      leaf: leafState,
      source: { dataset: datasetId },
      occluder: classification.occluder,
      terrainElDeg: tEl,
    };
  }

  const canopySummary = computeCanopyHistogram(
    dsm,
    dtm,
    spot,
    radiusM,
    assumptions.canopyThresholdM,
  );

  // Dual seasonal seeding: emit BOTH leafOnMask ('on') and leafOffMask ('off') from the
  // lidar surface baseline with per-bin occluder tags + bare-earth terrainElDeg floor,
  // while preserving combinedMask and terrainMask for backwards compatibility.
  const structuralLeafTag: 'on' | 'off' = leafState === 'on' ? 'on' : 'off';

  const leafOnMask: HorizonMask = {
    spotId: spot.id,
    leaf: 'on',
    binDeg: 1,
    lo: combinedLoArr.slice(),
    hi: combinedHiArr.slice(),
    occluder: occluderArr.slice(),
    terrainElDeg: terrainElArr.slice(),
  };

  const leafOffMask: HorizonMask = {
    spotId: spot.id,
    leaf: 'off',
    binDeg: 1,
    lo: combinedLoArr.slice(),
    hi: combinedHiArr.slice(),
    occluder: occluderArr.slice(),
    terrainElDeg: terrainElArr.slice(),
  };

  const combinedMask: HorizonMask = {
    spotId: spot.id,
    leaf: structuralLeafTag,
    binDeg: 1,
    lo: combinedLoArr,
    hi: combinedHiArr,
    occluder: occluderArr.slice(),
    terrainElDeg: terrainElArr.slice(),
  };

  const terrainMask: HorizonMask = {
    spotId: spot.id,
    leaf: 'off',
    binDeg: 1,
    lo: terrainLoArr,
    hi: terrainHiArr,
    occluder: new Array<OccluderKind>(HORIZON_MASK_BINS).fill('terrain'),
    terrainElDeg: terrainElArr.slice(),
  };

  const dsmLocalMask: HorizonMask = {
    spotId: spot.id,
    leaf: structuralLeafTag,
    binDeg: 1,
    lo: dsmLocalLoArr,
    hi: dsmLocalHiArr,
  };

  let assumedLeafOnMask: (HorizonMask & { assumptionsApplied: true }) | undefined;
  if (assumedExtraNom) {
    const assumedLo = new Array<number>(HORIZON_MASK_BINS);
    const assumedHi = new Array<number>(HORIZON_MASK_BINS);
    for (let az = 0; az < HORIZON_MASK_BINS; az++) {
      const delta = Math.max(0, assumedExtraNom[az]! - bins[az]!.combinedElDeg);
      assumedLo[az] = clampElDeg(combinedLoArr[az]!);
      assumedHi[az] = clampElDeg(combinedHiArr[az]! + delta);
    }
    assumedLeafOnMask = {
      spotId: spot.id,
      leaf: 'on',
      binDeg: 1,
      lo: assumedLo,
      hi: assumedHi,
      occluder: occluderArr.slice(),
      terrainElDeg: terrainElArr.slice(),
      assumptionsApplied: true,
    };
  }

  return {
    spotId: spot.id,
    spotGroundElevM,
    spotGroundSampleCount,
    hEyeM,
    localTilt,
    localTiltRaw,
    observations,
    leafOnMask,
    leafOffMask,
    combinedMask,
    terrainMask,
    dsmLocalMask,
    assumedLeafOnMask,
    bins,
    canopySummary,
    assumptions: {
      ...assumptions,
      leafState,
      leafReason,
      spotErrorM,
      pixelSizeM,
      dsmVerticalErrorM,
      dtmVerticalErrorM,
      minTerrainDistanceM,
      nearCanopyMinM,
      structureMaxResidualM,
      vegetationMinResidualM,
      buildingBufferM,
      buildingFootprintsSource,
      buildingFootprintCount: buildingFootprints.length,
      bareAllYearZoneCount: bareAllYearZones.length,
      bareAllYearSectorCount: spotBareSectors.length,
    },
  };
}

/**
 * Spec-signature ray-marcher returning 360 x 1 deg `geodata` `Observation[]`
 * with uncertainty derived from raster resolution (1 m) and map-tapped spot error (±2 m).
 * Defaults observer height `hEyeM` to `0.4 m` unless explicitly provided.
 */
export function maskFromSurface(
  spot: Spot,
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  radiusM = 100,
  hEyeM?: number,
  options: MaskFromSurfaceOptions = {},
): Observation[] {
  return analyzeSurface(spot, dsm, dtm, {
    ...options,
    radiusM,
    hEyeM: hEyeM ?? options.hEyeM,
  }).observations;
}
