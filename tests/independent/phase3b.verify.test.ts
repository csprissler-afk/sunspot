// @vitest-environment jsdom
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type DayResult,
  type HorizonMask,
  type Observation,
  type OccluderKind,
  type Spot,
} from '../../contracts/types';
import pictonRef from '../../contracts/fixtures/picton_reference.json';
import {
  effectiveSvf,
  evaluateDay,
  sunPosition,
  svf,
} from '../../src/engine';
import {
  analyzeSurface,
  computeLocalTerrainTilt,
  computePointFromKnownOffset,
  computeSevenDayForecast,
  estimateTauBeamFromLightMeter,
  solveTwoDistanceTrilateration,
  type BuildingFootprint,
  type SurfaceGrid,
} from '../../src/geodata';
import {
  SunResultCard,
  applyLidarPriorToSpot,
  applyObservationsToMask,
  buildSeasonViewModel,
  createSeasonWorkerClient,
  evaluateSeasonMaskCoverage,
  parseLidarPriorJson,
  type LeafScheduleConfig,
  type SeasonWorkerRequest,
  type SeasonWorkerResponse,
  type WorkerLike,
} from '../../src/analysis';
import { processSeasonWorkerMessage } from '../../src/analysis/seasonWorker';
import { independentIneichen, noaaSunPosition } from './independentSolar';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const EARTH_CURV_R_EFF_M = 7_430_000;

const PICTON_SPOT: Spot = {
  id: 'picton-3b-verify',
  lat: pictonRef.site.lat,
  lon: pictonRef.site.lon,
  elevM: pictonRef.site.elevation_m,
  tz: pictonRef.site.tz,
  heightAboveGroundM: 0,
};

// ============================================================================
// Independent Reference Helpers (zero shared code with builder tests/helpers)
// ============================================================================

const WGS84_A = 6_378_137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

function wgs84ToEcef(latDeg: number, lonDeg: number): [number, number, number] {
  const lat = latDeg * D2R;
  const lon = lonDeg * D2R;
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);
  const nu = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return [
    nu * cosLat * Math.cos(lon),
    nu * cosLat * Math.sin(lon),
    nu * (1 - WGS84_E2) * sinLat,
  ];
}

function independentEnuToLatLon(
  eastM: number,
  northM: number,
  anchorLat: number,
  anchorLon: number,
): { lat: number; lon: number } {
  const [x0, y0, z0] = wgs84ToEcef(anchorLat, anchorLon);
  const lat0 = anchorLat * D2R;
  const lon0 = anchorLon * D2R;
  const sinLat = Math.sin(lat0);
  const cosLat = Math.cos(lat0);
  const sinLon = Math.sin(lon0);
  const cosLon = Math.cos(lon0);
  const dx = -sinLon * eastM - sinLat * cosLon * northM;
  const dy = cosLon * eastM - sinLat * sinLon * northM;
  const dz = cosLat * northM;
  const x = x0 + dx;
  const y = y0 + dy;
  const z = z0 + dz;
  const lon = Math.atan2(y, x);
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  for (let i = 0; i < 6; i++) {
    const s = Math.sin(lat);
    const nu = WGS84_A / Math.sqrt(1 - WGS84_E2 * s * s);
    lat = Math.atan2(z + WGS84_E2 * nu * s, p);
  }
  return { lat: lat * R2D, lon: lon * R2D };
}

function independentLatLonToEnu(
  lat: number,
  lon: number,
  anchorLat: number,
  anchorLon: number,
): { eastM: number; northM: number } {
  const [x, y, z] = wgs84ToEcef(lat, lon);
  const [x0, y0, z0] = wgs84ToEcef(anchorLat, anchorLon);
  const dx = x - x0;
  const dy = y - y0;
  const dz = z - z0;
  const lat0 = anchorLat * D2R;
  const lon0 = anchorLon * D2R;
  const sinLat = Math.sin(lat0);
  const cosLat = Math.cos(lat0);
  const sinLon = Math.sin(lon0);
  const cosLon = Math.cos(lon0);
  return {
    eastM: -sinLon * dx + cosLon * dy,
    northM: -sinLat * cosLon * dx - sinLat * sinLon * dy + cosLat * dz,
  };
}

function makeEnuFootprintBox(
  id: string,
  minEastM: number,
  maxEastM: number,
  minNorthM: number,
  maxNorthM: number,
  anchorLat: number,
  anchorLon: number,
): BuildingFootprint {
  const p0 = independentEnuToLatLon(minEastM, minNorthM, anchorLat, anchorLon);
  const p1 = independentEnuToLatLon(maxEastM, minNorthM, anchorLat, anchorLon);
  const p2 = independentEnuToLatLon(maxEastM, maxNorthM, anchorLat, anchorLon);
  const p3 = independentEnuToLatLon(minEastM, maxNorthM, anchorLat, anchorLon);
  return {
    id,
    source: 'synthetic',
    rings: [[p0, p1, p2, p3, p0]],
  };
}

function makeEnuGrid(
  halfSpanM: number,
  cellSizeM: number,
  anchorLat: number,
  anchorLon: number,
  heightFn: (eastM: number, northM: number, col: number, row: number) => number,
  datasetId = 'ind-synthetic-1m',
): SurfaceGrid {
  const size = Math.round((2 * halfSpanM) / cellSizeM) + 1;
  const originXM = -halfSpanM;
  const originYM = halfSpanM;
  const data = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    const northM = originYM - row * cellSizeM;
    for (let col = 0; col < size; col++) {
      const eastM = originXM + col * cellSizeM;
      data[row * size + col] = heightFn(eastM, northM, col, row);
    }
  }
  return {
    width: size,
    height: size,
    cellSizeM,
    originXM,
    originYM,
    anchorLat,
    anchorLon,
    crs: 'local-enu',
    data,
    datasetId,
  };
}

function sampleEnuGridBilinear(
  grid: SurfaceGrid,
  eastM: number,
  northM: number,
): number | null {
  const colF = (eastM - grid.originXM) / grid.cellSizeM;
  const rowF = (grid.originYM - northM) / grid.cellSizeM;
  if (colF < 0 || colF > grid.width - 1 || rowF < 0 || rowF > grid.height - 1) {
    return null;
  }
  const c0 = Math.floor(colF);
  const r0 = Math.floor(rowF);
  const c1 = Math.min(grid.width - 1, c0 + 1);
  const r1 = Math.min(grid.height - 1, r0 + 1);
  const tx = colF - c0;
  const ty = rowF - r0;
  const v00 = grid.data[r0 * grid.width + c0]!;
  const v10 = grid.data[r0 * grid.width + c1]!;
  const v01 = grid.data[r1 * grid.width + c0]!;
  const v11 = grid.data[r1 * grid.width + c1]!;
  return (
    (1 - tx) * (1 - ty) * v00 +
    tx * (1 - ty) * v10 +
    (1 - tx) * ty * v01 +
    tx * ty * v11
  );
}

function independentDtmRayMarch(
  dtm: SurfaceGrid,
  hEyeM = 0.4,
  minDistM = 3,
  maxRadiusM = 110,
): number[] {
  const zEye = (sampleEnuGridBilinear(dtm, 0, 0) ?? 0) + hEyeM;
  const out = new Array<number>(HORIZON_MASK_BINS).fill(0);
  for (let az = 0; az < HORIZON_MASK_BINS; az++) {
    const sinAz = Math.sin(az * D2R);
    const cosAz = Math.cos(az * D2R);
    let maxDeg = 0;
    for (let d = minDistM; d <= maxRadiusM; d += 0.5) {
      const z = sampleEnuGridBilinear(dtm, d * sinAz, d * cosAz);
      if (z === null) continue;
      const curv = (d * d) / (2 * EARTH_CURV_R_EFF_M);
      const deg = Math.atan2(z - zEye - curv, d) * R2D;
      if (deg > maxDeg) maxDeg = deg;
    }
    out[az] = maxDeg;
  }
  return out;
}

function independentEffectiveSvf(mask: HorizonMask, tauDiff = 0.5): number {
  let acc = 0;
  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const mid = Math.max(0, 0.5 * (mask.lo[b]! + mask.hi[b]!));
    const cM = Math.cos(mid * D2R);
    const cM2 = cM * cM;
    if (mask.leaf === 'off' && mask.occluder?.[b] === 'vegetation') {
      const terr = Math.max(0, Math.min(mid, mask.terrainElDeg?.[b] ?? 0));
      const cT = Math.cos(terr * D2R);
      const cT2 = cT * cT;
      acc += cM2 + tauDiff * (cT2 - cM2);
    } else {
      acc += cM2;
    }
  }
  return acc / HORIZON_MASK_BINS;
}

const localPartsFormatterCache = new Map<string, Intl.DateTimeFormat>();
function getLocalParts(ms: number, tz: string): { date: string; hhmm: string; minuteOfDay: number } {
  let fmt = localPartsFormatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    localPartsFormatterCache.set(tz, fmt);
  }
  const map = new Map(fmt.formatToParts(ms).map((p) => [p.type, p.value]));
  const hh = Number(map.get('hour') === '24' ? '00' : map.get('hour')!);
  const mm = Number(map.get('minute')!);
  return {
    date: `${map.get('year')!}-${map.get('month')!}-${map.get('day')!}`,
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    minuteOfDay: hh * 60 + mm,
  };
}

function independentEvaluateDay3B(
  date: string,
  spot: Spot,
  mask: HorizonMask,
  opts?: { tauBeam?: number; tauDiffuse?: number },
): { clearEnergyKWhM2: number; peakWM2: number; dliMol: number; effSvf: number } {
  const tauBeam = opts?.tauBeam ?? 0.4;
  const tauDiffuse = opts?.tauDiffuse ?? 0.5;
  const effSvf = independentEffectiveSvf(mask, tauDiffuse);
  const hasAspect = typeof spot.aspectDeg === 'number' && Number.isFinite(spot.aspectDeg);
  const slopeDeg = hasAspect && spot.slopeDeg !== undefined ? spot.slopeDeg : 0;
  const aspectDeg = hasAspect ? spot.aspectDeg! : 0;
  const betaRad = slopeDeg * D2R;
  const diffuseTiltFactor = 0.5 * (1 + Math.cos(betaRad));

  const centerMs = Date.parse(`${date}T00:00:00Z`);
  let sumWM2 = 0;
  let peakWM2 = 0;

  for (let tMs = centerMs - 36 * 3600_000; tMs < centerMs + 36 * 3600_000; tMs += 60_000) {
    const local = getLocalParts(tMs, spot.tz);
    if (local.date !== date) continue;
    const iso = new Date(tMs).toISOString();
    const pos = noaaSunPosition(iso, spot.lat, spot.lon, spot.elevM ?? 0);
    if (pos.elDegApparent <= 0) continue;

    const irr = independentIneichen(iso, spot.lat, spot.lon, spot.elevM ?? 0);
    const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
    const midMask = 0.5 * (mask.lo[bin]! + mask.hi[bin]!);

    let beamTrans = 0;
    if (pos.elDegApparent > midMask) {
      beamTrans = 1;
    } else if (
      mask.leaf === 'off' &&
      mask.occluder?.[bin] === 'vegetation' &&
      pos.elDegApparent > Math.max(0, mask.terrainElDeg?.[bin] ?? 0)
    ) {
      beamTrans = tauBeam;
    }

    const elRad = pos.elDegApparent * D2R;
    const beamCos =
      slopeDeg === 0
        ? Math.sin(elRad)
        : Math.max(
            0,
            Math.sin(elRad) * Math.cos(betaRad) +
              Math.cos(elRad) * Math.sin(betaRad) * Math.cos((pos.azDeg - aspectDeg) * D2R),
          );

    const wM2 = beamTrans * irr.dni * beamCos + irr.dhi * effSvf * diffuseTiltFactor;
    sumWM2 += wM2;
    if (wM2 > peakWM2) peakWM2 = wM2;
  }

  const clearEnergyKWhM2 = sumWM2 / 60_000;
  return {
    clearEnergyKWhM2,
    peakWM2,
    dliMol: clearEnergyKWhM2 * 7.2,
    effSvf,
  };
}

function independentScanSunThroughUncertainBins(
  date: string,
  spot: Spot,
  mask: HorizonMask,
): Array<{ minuteOfDay: number; hhmm: string; bin: number; elDeg: number }> {
  const hits: Array<{ minuteOfDay: number; hhmm: string; bin: number; elDeg: number }> = [];
  const centerMs = Date.parse(`${date}T00:00:00Z`);
  for (let tMs = centerMs - 36 * 3600_000; tMs < centerMs + 36 * 3600_000; tMs += 60_000) {
    const local = getLocalParts(tMs, spot.tz);
    if (local.date !== date) continue;
    const pos = noaaSunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, spot.elevM ?? 0);
    if (pos.elDegApparent <= 0) continue;
    const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
    const lo = mask.lo[bin]!;
    const hi = mask.hi[bin]!;
    if (hi - lo > 0.01 && pos.elDegApparent > lo && pos.elDegApparent <= hi) {
      hits.push({
        minuteOfDay: local.minuteOfDay,
        hhmm: local.hhmm,
        bin,
        elDeg: pos.elDegApparent,
      });
    }
  }
  return hits;
}

function circularMinDiff(aMin: number, bMin: number): number {
  const d = Math.abs(((aMin - bMin) % 1440 + 1440) % 1440);
  return Math.min(d, 1440 - d);
}

type NoaaSamplePt = { minuteOfDay: number; bin: number; elDegApparent: number };
const noaaMonthSampleCache = new Map<string, NoaaSamplePt[]>();

function getNoaaMonthDaySamples(spot: Spot, year: number, month: number): NoaaSamplePt[] {
  const key = `${spot.lat}:${spot.lon}:${spot.tz}:${year}-${month}`;
  const cached = noaaMonthSampleCache.get(key);
  if (cached) return cached;

  const pts: NoaaSamplePt[] = [];
  const mm = String(month).padStart(2, '0');
  for (const day of [1, 11, 21]) {
    const dateStr = `${String(year).padStart(4, '0')}-${mm}-${String(day).padStart(2, '0')}`;
    const centerMs = Date.parse(`${dateStr}T00:00:00Z`);
    for (let tMs = centerMs - 12 * 3600_000; tMs < centerMs + 36 * 3600_000; tMs += 60_000) {
      const local = getLocalParts(tMs, spot.tz);
      if (local.date !== dateStr) continue;
      const pos = noaaSunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, spot.elevM ?? 0);
      if (pos.elDegApparent <= 0) continue;
      const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
      pts.push({ minuteOfDay: local.minuteOfDay, bin, elDegApparent: pos.elDegApparent });
    }
  }
  noaaMonthSampleCache.set(key, pts);
  return pts;
}

function independentVerifyMonthTimeAgainstCluster(
  spot: Spot,
  mask: HorizonMask,
  year: number,
  month: number,
  targetMinuteOfDay: number,
  clusterBins: readonly number[],
): { aboveHorizonAndLoCount: number; insideIntervalCount: number } {
  const binSet = new Set<number>(clusterBins);
  const pts = getNoaaMonthDaySamples(spot, year, month);
  let aboveHorizonAndLoCount = 0;
  let insideIntervalCount = 0;

  for (const p of pts) {
    if (circularMinDiff(p.minuteOfDay, targetMinuteOfDay) > 15) continue;
    if (!binSet.has(p.bin)) continue;
    const lo = mask.lo[p.bin]!;
    const hi = mask.hi[p.bin]!;
    if (p.elDegApparent > lo) {
      aboveHorizonAndLoCount++;
      if (p.elDegApparent <= hi) {
        insideIntervalCount++;
      }
    }
  }
  return { aboveHorizonAndLoCount, insideIntervalCount };
}

function parsePlainHourToMinute(label: string): number {
  const m = label.trim().match(/^(\d{1,2})\s*(am|pm)$/i);
  if (!m) return -1;
  let hr = Number(m[1]) % 12;
  if (m[2]!.toLowerCase() === 'pm') hr += 12;
  return hr * 60;
}

function parsePathYCoords(d: string): number[] {
  const ys: number[] = [];
  const tokens = d.trim().split(/\s+/);
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    if (tokens[i] === 'M' || tokens[i] === 'L') {
      const y = Number(tokens[i + 2]);
      if (Number.isFinite(y)) ys.push(y);
    }
  }
  return ys;
}

function inspectChartFilteredAndUncertain(container: HTMLElement): {
  filteredBands: Array<{ start: number; end: number }>;
  uncertainBands: Array<{ start: number; end: number }>;
  maxOverlapPx: number;
  filteredHighCount: number;
  filteredLowCount: number;
  filteredHighPeakWM2: number | null;
  filteredLowPeakWM2: number | null;
  hasFilteredLegend: boolean;
} {
  const chartSvg = container.querySelector('svg[role="img"]');
  const readBands = (kind: string) =>
    Array.from(container.querySelectorAll<SVGRectElement>(`rect[data-band-kind="${kind}"]`)).map(
      (el) => ({
        start: Number(el.getAttribute('data-x-start')),
        end: Number(el.getAttribute('data-x-end')),
      }),
    );
  const filteredBands = readBands('filtered');
  const uncertainBands = readBands('uncertain');

  let maxOverlapPx = 0;
  for (const f of filteredBands) {
    for (const u of uncertainBands) {
      const ov = Math.max(0, Math.min(f.end, u.end) - Math.max(f.start, u.start));
      if (ov > maxOverlapPx) maxOverlapPx = ov;
    }
  }

  const anyBandRect = container.querySelector<SVGRectElement>('rect[data-band-kind]');
  const plotTop = anyBandRect ? Number(anyBandRect.getAttribute('y')) : 26;
  const plotHeight = anyBandRect ? Number(anyBandRect.getAttribute('height')) : 160;
  const yTickValues = Array.from(chartSvg?.querySelectorAll('text[text-anchor="end"]') ?? [])
    .map((t) => Number(t.textContent?.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const maxY = yTickValues.length > 0 ? Math.max(...yTickValues) : 1000;

  const yToWM2 = (yPx: number) => ((plotTop + plotHeight - yPx) / plotHeight) * maxY;

  const highPaths = Array.from(
    container.querySelectorAll<SVGPathElement>('path[data-segment-kind="filtered-high"]'),
  );
  const lowPaths = Array.from(
    container.querySelectorAll<SVGPathElement>('path[data-segment-kind="filtered-low"]'),
  );

  const highYs = highPaths.flatMap((p) => parsePathYCoords(p.getAttribute('d') ?? ''));
  const lowYs = lowPaths.flatMap((p) => parsePathYCoords(p.getAttribute('d') ?? ''));

  const legendText =
    container.querySelector('.analysis-chart-legend')?.textContent ?? '';

  return {
    filteredBands,
    uncertainBands,
    maxOverlapPx,
    filteredHighCount: highPaths.length,
    filteredLowCount: lowPaths.length,
    filteredHighPeakWM2: highYs.length > 0 ? yToWM2(Math.min(...highYs)) : null,
    filteredLowPeakWM2: lowYs.length > 0 ? yToWM2(Math.min(...lowYs)) : null,
    hasFilteredLegend: legendText.includes('Filtered (bare branches)'),
  };
}

function makeTypedHorizonMask(
  spotId: string,
  leaf: 'on' | 'off',
  fillFn: (bin: number) => {
    lo: number;
    hi: number;
    occluder: OccluderKind;
    terrainElDeg: number;
  },
): HorizonMask {
  const lo = new Array<number>(HORIZON_MASK_BINS);
  const hi = new Array<number>(HORIZON_MASK_BINS);
  const occluder = new Array<OccluderKind>(HORIZON_MASK_BINS);
  const terrainElDeg = new Array<number>(HORIZON_MASK_BINS);
  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const v = fillFn(b);
    lo[b] = v.lo;
    hi[b] = v.hi;
    occluder[b] = v.occluder;
    terrainElDeg[b] = v.terrainElDeg;
  }
  return { spotId, leaf, binDeg: 1, lo, hi, occluder, terrainElDeg };
}

function renderResultCard(
  viewModel: ReturnType<typeof buildSeasonViewModel>,
  selectedDate: string,
): { container: HTMLDivElement; unmount: () => void } {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const leafConfig: LeafScheduleConfig = { mode: 'pec-default' };

  act(() => {
    root.render(
      createElement(SunResultCard, {
        viewModel,
        analyzedPhotos: [],
        leafConfig,
        selectedDate,
        heightAboveGroundM: 0,
        onChangeDate: () => {},
        onChangeLeafConfig: () => {},
        onChangeHeightM: () => {},
        onRunGemini: async () => {},
        geminiBusy: false,
        onAddMorePhotos: () => {},
        onAdjustSpotTap: () => {},
        onStartOver: () => {},
      }),
    );
  });

  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
    },
  };
}

// ============================================================================
// Phase 3B Independent Verification Suite
// ============================================================================

describe('Independent Verification — Phase 3B', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('3B.1 Building-footprint (+1 m buffer) classifier: houses inside footprint+1m strictly structure, smooth & rough obstacles outside strictly vegetation, bare earth terrain, roughness strictly diagnostic', () => {
    const baseElev = 80;
    const flatDtm = makeEnuGrid(115, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => baseElev);

    // (a1) Flat-roof house due South (e in [-10,10], n in [-25,-15]): matching footprint covers
    // bilinear wall/eave halo within the +1.0 m buffer, AND a 0.8 m inset eave check proves the
    // 1.0 m buffer classifies eaves strictly as 'structure' (vs 'vegetation' when buffer === 0).
    const flatHouseEaveDsm = makeEnuGrid(
      115,
      1,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      (e, n) => (e >= -10 && e <= 10 && n >= -25 && n <= -15 ? baseElev + 8 : baseElev),
    );
    const flatEaveFootprint = makeEnuFootprintBox(
      'flat-eave-house',
      -10,
      10,
      -25,
      -15,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    const flatEaveAnalysis = analyzeSurface(PICTON_SPOT, flatHouseEaveDsm, flatDtm, {
      buildingFootprints: [flatEaveFootprint],
      buildingBufferM: 1.0,
      buildingFootprintsSource: 'synthetic',
    });
    expect(flatEaveAnalysis.bins[180]!.obstacleDistM).toBeLessThanOrEqual(16); // eave hit at ~15 m
    for (let az = 155; az <= 205; az++) {
      const b = flatEaveAnalysis.bins[az]!;
      expect(b.occluder).toBe('structure');
      expect(b.occluder).not.toBe('vegetation');
      expect(typeof b.diagnosticRoughnessOccluder).toBe('string');
    }

    // Explicit 0.8 m eave overhang check at az=180°: buffer=1.0 -> 'structure', buffer=0 -> 'vegetation'
    const insetEaveFootprint = makeEnuFootprintBox(
      'inset-eave-house',
      -9.2,
      9.2,
      -24.2,
      -15.8,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    const eaveWithBuffer = analyzeSurface(PICTON_SPOT, flatHouseEaveDsm, flatDtm, {
      buildingFootprints: [insetEaveFootprint],
      buildingBufferM: 1.0,
    });
    const eaveNoBuffer = analyzeSurface(PICTON_SPOT, flatHouseEaveDsm, flatDtm, {
      buildingFootprints: [insetEaveFootprint],
      buildingBufferM: 0,
    });
    expect(eaveWithBuffer.bins[180]!.occluder).toBe('structure');
    expect(eaveNoBuffer.bins[180]!.occluder).toBe('vegetation');

    // (a2) Pitched gable house due South (e in [-14,14], n in [-28,-14]): hits ridge interior at 180°, eaves at sides
    const gableDsm = makeEnuGrid(
      115,
      1,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      (e, n) => {
        if (e < -14 || e > 14 || n < -28 || n > -14) return baseElev;
        return baseElev + 5.5 + 5.0 * (1 - Math.abs(n + 21) / 7);
      },
    );
    const gableFootprint = makeEnuFootprintBox(
      'gable-house',
      -14,
      14,
      -28,
      -14,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    const gableAnalysis = analyzeSurface(PICTON_SPOT, gableDsm, flatDtm, {
      buildingFootprints: [gableFootprint],
      buildingBufferM: 1.0,
    });
    expect(gableAnalysis.bins[180]!.obstacleDistM).toBeGreaterThanOrEqual(20); // ridge hit
    for (let az = 152; az <= 208; az++) {
      expect(gableAnalysis.bins[az]!.occluder).toBe('structure');
      expect(gableAnalysis.bins[az]!.occluder).not.toBe('vegetation');
    }

    // Zero leaf-off beam or diffuse transmission in evaluateDay for ALL buffered-footprint house masks
    for (const houseMask of [flatEaveAnalysis.leafOffMask, gableAnalysis.leafOffMask]) {
      const decLeafOff = evaluateDay('2026-12-21', PICTON_SPOT, houseMask);
      const decZeroTau = evaluateDay('2026-12-21', PICTON_SPOT, houseMask, {
        leafOffBeamTransmittance: 0,
        leafOffDiffuseTransmittance: 0,
      });
      expect(decLeafOff).toEqual(decZeroTau);
    }

    // (b1) Jagged rough tree crown over an 8.2° bare terrain ridge due South, OUTSIDE any footprint
    const tan8 = Math.tan(8.2 * D2R);
    const ridgeDtm = makeEnuGrid(115, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (_e, n) => {
      if (n >= -10) return baseElev;
      if (n >= -20) return baseElev + ((0.4 + 20 * tan8) * (-n - 10)) / 10;
      if (n >= -60) return baseElev + 0.4 + -n * tan8;
      return baseElev + 0.4 + 60 * tan8;
    });
    const indRidgeTerrain = independentDtmRayMarch(ridgeDtm);

    const roughTreeDsm = makeEnuGrid(
      115,
      1,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      (e, n) => {
        const zT =
          n >= -10
            ? baseElev
            : n >= -20
              ? baseElev + ((0.4 + 20 * tan8) * (-n - 10)) / 10
              : n >= -60
                ? baseElev + 0.4 + -n * tan8
                : baseElev + 0.4 + 60 * tan8;
        if (e >= -14 && e <= 14 && n >= -30 && n <= -14) {
          const jitter = 2.4 * Math.sin(1.9 * e + 0.7 * n) + 1.7 * Math.cos(2.3 * n - 1.1 * e);
          return zT + 10.5 + jitter;
        }
        return zT;
      },
    );
    const distantHouseFootprint = makeEnuFootprintBox(
      'distant-house',
      40,
      52,
      40,
      52,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    const treeAnalysis = analyzeSurface(PICTON_SPOT, roughTreeDsm, ridgeDtm, {
      buildingFootprints: [distantHouseFootprint],
      buildingBufferM: 1.0,
    });
    for (let az = 160; az <= 200; az++) {
      const bin = treeAnalysis.bins[az]!;
      expect(bin.occluder).toBe('vegetation');
      expect(bin.diagnosticRoughnessOccluder).toBe('vegetation');
      expect(bin.dsmRoughnessM).toBeGreaterThan(0.5);
      expect(Math.abs(bin.terrainElDeg - indRidgeTerrain[az]!)).toBeLessThanOrEqual(0.5);
      expect(bin.terrainElDeg).toBeGreaterThan(7.4);
      expect(bin.terrainElDeg).toBeLessThan(8.8);
      expect(bin.combinedElDeg).toBeGreaterThan(bin.terrainElDeg + 10);
    }
    const treeDecOff = evaluateDay('2026-12-21', PICTON_SPOT, treeAnalysis.leafOffMask);
    const treeDecOpaque = evaluateDay('2026-12-21', PICTON_SPOT, treeAnalysis.leafOffMask, {
      leafOffBeamTransmittance: 0,
      leafOffDiffuseTransmittance: 0,
    });
    expect(treeDecOff.energyKWhM2.clear).toBeGreaterThan(treeDecOpaque.energyKWhM2.clear);

    // (b2) Smooth canopy (mono-pitch flat top, diagnosticRoughnessOccluder === 'structure') AND
    // intermediate-roughness hedge (+/- 0.34 m, diagnosticRoughnessOccluder === 'unknown')
    // OUTSIDE buffered footprints -> MUST classify strictly as 'vegetation' (roughness never overrides!)
    const smoothCanopyDsm = makeEnuGrid(
      115,
      1,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      (e, n) => {
        if (e < -12 || e > 12 || n < -26 || n > -15) return baseElev;
        if (n >= -20) return baseElev + 6 + 0.5 * (-n - 15);
        return baseElev + 8.5 - 0.1 * (-n - 20);
      },
    );
    const smoothCanopyAnalysis = analyzeSurface(PICTON_SPOT, smoothCanopyDsm, flatDtm, {
      buildingFootprints: [distantHouseFootprint],
      buildingBufferM: 1.0,
    });
    for (let az = 160; az <= 200; az++) {
      const bin = smoothCanopyAnalysis.bins[az]!;
      expect(bin.occluder).toBe('vegetation');
      expect(bin.diagnosticRoughnessOccluder).toBe('structure'); // diagnostic only!
      expect(bin.dsmRoughnessM).toBeLessThanOrEqual(0.2);
    }
    const smoothDecOff = evaluateDay('2026-12-21', PICTON_SPOT, smoothCanopyAnalysis.leafOffMask);
    const smoothDecOpaque = evaluateDay('2026-12-21', PICTON_SPOT, smoothCanopyAnalysis.leafOffMask, {
      leafOffBeamTransmittance: 0,
      leafOffDiffuseTransmittance: 0,
    });
    expect(smoothDecOff.energyKWhM2.clear).toBeGreaterThan(smoothDecOpaque.energyKWhM2.clear);

    const hedgeDsm = makeEnuGrid(
      115,
      1,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      (e, n, col, row) => {
        if (e >= -12 && e <= 12 && n >= -24 && n <= -14) {
          return baseElev + 6.5 + ((col + row) % 2 === 0 ? 0.34 : -0.34);
        }
        return baseElev;
      },
    );
    const hedgeAnalysis = analyzeSurface(PICTON_SPOT, hedgeDsm, flatDtm, {
      buildingFootprints: [distantHouseFootprint],
      buildingBufferM: 1.0,
    });
    for (let az = 160; az <= 200; az++) {
      const bin = hedgeAnalysis.bins[az]!;
      expect(bin.occluder).toBe('vegetation');
      expect(bin.diagnosticRoughnessOccluder).toBe('unknown'); // diagnostic only!
      expect(bin.dsmRoughnessM).toBeGreaterThan(0.2);
      expect(bin.dsmRoughnessM).toBeLessThan(0.5);
    }

    // (c) Bare terrain (DSM === DTM, even with a footprint box over bare ground) -> strictly 'terrain'
    const bareRidgeAnalysis = analyzeSurface(PICTON_SPOT, ridgeDtm, ridgeDtm, {
      buildingFootprints: [flatEaveFootprint],
      buildingBufferM: 1.0,
    });
    for (let az = 0; az < HORIZON_MASK_BINS; az++) {
      const bin = bareRidgeAnalysis.bins[az]!;
      expect(bin.occluder).toBe('terrain');
      expect(bin.diagnosticRoughnessOccluder).toBe('terrain');
      expect(bin.dsmRoughnessM).toBeNull();
      expect(bin.combinedElDeg).toBeCloseTo(bin.terrainElDeg, 4);
    }
    expect(evaluateDay('2026-12-21', PICTON_SPOT, bareRidgeAnalysis.leafOffMask)).toEqual(
      evaluateDay('2026-12-21', PICTON_SPOT, bareRidgeAnalysis.leafOffMask, {
        leafOffBeamTransmittance: 0,
        leafOffDiffuseTransmittance: 0,
      }),
    );

    console.info(
      `[verify 3B.1 footprints] flatEave=${flatEaveAnalysis.bins[180]!.occluder}(diag=${flatEaveAnalysis.bins[180]!.diagnosticRoughnessOccluder}) gable=${gableAnalysis.bins[180]!.occluder} tree=${treeAnalysis.bins[180]!.occluder}(terr=${treeAnalysis.bins[180]!.terrainElDeg.toFixed(2)}°) smoothOut=${smoothCanopyAnalysis.bins[180]!.occluder}(diag=${smoothCanopyAnalysis.bins[180]!.diagnosticRoughnessOccluder}) hedgeOut=${hedgeAnalysis.bins[180]!.occluder}(diag=${hedgeAnalysis.bins[180]!.diagnosticRoughnessOccluder}) bare=${bareRidgeAnalysis.bins[180]!.occluder}`,
    );
  }, 20_000);

  it('3B.2 Dual leaf-on & leaf-off mask seeding from analyzeSurface (Oct 2022 leafState=unknown) and applyObservationsToMask', () => {
    const dtm = makeEnuGrid(60, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const dsm = makeEnuGrid(60, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      e >= -10 && e <= 10 && n >= -22 && n <= -14
        ? 89 + 2.1 * Math.sin(1.7 * e) + 1.6 * Math.cos(2.1 * n)
        : 80,
    );

    const analysis = analyzeSurface(PICTON_SPOT, dsm, dtm);
    expect(analysis.assumptions.leafState).toBe('unknown');
    expect(analysis.assumptions.leafReason.toLowerCase()).toContain('oct');
    expect(analysis.leafOnMask.leaf).toBe('on');
    expect(analysis.leafOffMask.leaf).toBe('off');
    expect(analysis.leafOnMask.occluder).toHaveLength(360);
    expect(analysis.leafOnMask.terrainElDeg).toHaveLength(360);
    expect(analysis.leafOffMask.occluder).toHaveLength(360);
    expect(analysis.leafOffMask.terrainElDeg).toHaveLength(360);
    expect(analysis.observations).toHaveLength(360);
    for (let az = 0; az < HORIZON_MASK_BINS; az++) {
      const obs = analysis.observations[az]!;
      expect(obs.kind).toBe('geodata');
      expect(obs.leaf).toBe('unknown');
      expect(obs.occluder).toBe(analysis.bins[az]!.occluder);
      expect(obs.terrainElDeg).toBe(analysis.bins[az]!.terrainElDeg);
    }

    // 1. Seed both masks from options.lidarPrior.combinedMask
    const fromCombined = applyObservationsToMask(PICTON_SPOT.id, [], {
      lidarPrior: { combinedMask: analysis.combinedMask, datasetLabel: 'HRDEM-synth' },
    });
    expect(fromCombined.leafOnMask.leaf).toBe('on');
    expect(fromCombined.leafOffMask.leaf).toBe('off');
    expect(fromCombined.leafOnMask.lo).toEqual(analysis.combinedMask.lo);
    expect(fromCombined.leafOffMask.lo).toEqual(analysis.combinedMask.lo);
    expect(fromCombined.leafOnMask.occluder).toEqual(analysis.combinedMask.occluder);
    expect(fromCombined.leafOffMask.occluder).toEqual(analysis.combinedMask.occluder);
    expect(fromCombined.provenance.onCounts.lidarOnlyBins).toBe(360);
    expect(fromCombined.provenance.offCounts.lidarOnlyBins).toBe(360);

    // 2. Seed distinct leafOnMask & leafOffMask via options.lidarPrior
    const customLo = analysis.leafOnMask.lo.map((v) => Math.min(89, v + 1));
    const customOn = {
      ...analysis.leafOnMask,
      lo: customLo,
      hi: analysis.leafOnMask.hi.map((h, i) => Math.max(h, customLo[i]!)),
    };
    const fromDualPrior = applyObservationsToMask(PICTON_SPOT.id, [], {
      lidarPrior: { leafOnMask: customOn, leafOffMask: analysis.leafOffMask },
    });
    expect(fromDualPrior.leafOnMask.lo[180]).toBeCloseTo(customOn.lo[180]!, 8);
    expect(fromDualPrior.leafOffMask.lo[180]).toBeCloseTo(analysis.leafOffMask.lo[180]!, 8);

    // 3. Seed BOTH masks from kind:'geodata' with leaf:'unknown', even under default unknownLeafPolicy:'ignore'
    const unknownPhoto: Observation = {
      spotId: PICTON_SPOT.id,
      utc: '2026-10-15T17:00:00Z',
      sunAzDeg: 180,
      sunElDeg: 35,
      kind: 'lit',
      confidence: 0.9,
      leaf: 'unknown',
      source: { photoId: 'unknown-leaf-photo' },
    };
    const fromGeodataObs = applyObservationsToMask(
      PICTON_SPOT.id,
      [...analysis.observations, unknownPhoto],
      { unknownLeafPolicy: 'ignore' },
    );
    expect(fromGeodataObs.appliedCount).toBe(360);
    expect(fromGeodataObs.ignoredUnknownLeafCount).toBe(1);
    expect(fromGeodataObs.provenance.onCounts.lidarOnlyBins).toBe(360);
    expect(fromGeodataObs.provenance.offCounts.lidarOnlyBins).toBe(360);
    expect(fromGeodataObs.leafOnMask.occluder?.[180]).toBe('vegetation');
    expect(fromGeodataObs.leafOffMask.occluder?.[180]).toBe('vegetation');
    expect(fromGeodataObs.leafOffMask.terrainElDeg).toEqual(
      analysis.observations.map((o) => o.terrainElDeg),
    );
  });

  it('3B.3 Leaf-off transmission matches independent effectiveSvf & 1-min Dec 21 + DST irradiance, exact el===mask/terrain boundary, opaque classes stay τ=0, and Result Card renders range ONLY for vegetation', () => {
    // Mixed mask across all 4 occluder classes + non-zero terrainElDeg
    const mixedOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) => {
      if (az >= 120 && az <= 240) return { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 };
      if (az >= 241 && az <= 310) return { lo: 35, hi: 35, occluder: 'structure', terrainElDeg: 4 };
      if (az >= 50 && az < 120) return { lo: 22, hi: 22, occluder: 'unknown', terrainElDeg: 6 };
      return { lo: 10, hi: 10, occluder: 'terrain', terrainElDeg: 10 };
    });

    const gotEffSvf = effectiveSvf(mixedOff);
    const indEffSvf = independentEffectiveSvf(mixedOff, 0.5);
    expect(Math.abs(gotEffSvf - indEffSvf)).toBeLessThan(1e-12);
    expect(svf(mixedOff)).toBeCloseTo(independentEffectiveSvf(mixedOff, 0), 12);

    const mixedOn: HorizonMask = { ...mixedOff, leaf: 'on' };
    expect(effectiveSvf(mixedOn)).toBeCloseTo(svf(mixedOn), 12);

    // Uniform 50° vegetation over 8° terrain: independent 1-minute Dec 21 irradiance check
    const woodedOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', () => ({
      lo: 50,
      hi: 50,
      occluder: 'vegetation',
      terrainElDeg: 8,
    }));
    const woodedOn: HorizonMask = { ...woodedOff, leaf: 'on' };
    const houseOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', () => ({
      lo: 50,
      hi: 50,
      occluder: 'structure',
      terrainElDeg: 8,
    }));
    const terrainOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', () => ({
      lo: 50,
      hi: 50,
      occluder: 'terrain',
      terrainElDeg: 8,
    }));
    const unknownOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', () => ({
      lo: 50,
      hi: 50,
      occluder: 'unknown',
      terrainElDeg: 8,
    }));

    const decVeg = evaluateDay('2026-12-21', PICTON_SPOT, woodedOff);
    const indDecVeg = independentEvaluateDay3B('2026-12-21', PICTON_SPOT, woodedOff, {
      tauBeam: 0.4,
      tauDiffuse: 0.5,
    });
    const energyErrPct =
      (Math.abs(decVeg.energyKWhM2.clear - indDecVeg.clearEnergyKWhM2) /
        indDecVeg.clearEnergyKWhM2) *
      100;
    const peakErrPct =
      (Math.abs(decVeg.peakWM2 - indDecVeg.peakWM2) / indDecVeg.peakWM2) * 100;
    const dliErrPct =
      (Math.abs((decVeg.dliMol ?? 0) - indDecVeg.dliMol) / indDecVeg.dliMol) * 100;

    expect(energyErrPct).toBeLessThanOrEqual(2);
    expect(peakErrPct).toBeLessThanOrEqual(2);
    expect(dliErrPct).toBeLessThanOrEqual(2);

    // Zero beam transmission strictly below terrainElDeg (08:15 EST: el ~ 4.7° < 8° terrain, 15:35 EST: el ~ 7.4° < 8°)
    // vs positive beam transmission at 15:30 EST (el ~ 8.20° > 8° terrain, polar-ish low sun)
    const effSvfWood = independentEffectiveSvf(woodedOff, 0.5);
    const at0815 = sunPosition('2026-12-21T08:15:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const at1530 = sunPosition('2026-12-21T15:30:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const at1535 = sunPosition('2026-12-21T15:35:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(at0815.elDegApparent).toBeLessThan(8);
    expect(at1530.elDegApparent).toBeGreaterThan(8);
    expect(at1535.elDegApparent).toBeLessThan(8);

    const pt0815 = decVeg.series.find((s) => s.t === '08:15')!;
    const pt1530 = decVeg.series.find((s) => s.t === '15:30')!;
    const pt1535 = decVeg.series.find((s) => s.t === '15:35')!;
    const irr0815 = independentIneichen('2026-12-21T08:15:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const irr1530 = independentIneichen('2026-12-21T15:30:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const irr1535 = independentIneichen('2026-12-21T15:35:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);

    expect(pt0815.wM2).toBeCloseTo(irr0815.dhi * effSvfWood, 0);
    expect(pt1535.wM2).toBeCloseTo(irr1535.dhi * effSvfWood, 0);
    expect(pt1530.wM2).toBeGreaterThan(irr1530.dhi * effSvfWood + 15); // beam passes above 8° terrain!

    // Edge case: exact boundary el === maskEl and el === terrainElDeg at Dec 21 12:00 EST (exact 15-min knot)
    const at1200 = sunPosition('2026-12-21T12:00:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const noonBin = ((Math.round(at1200.azDeg) % 360) + 360) % 360;
    const eqMask = makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) =>
      az === noonBin
        ? { lo: at1200.elDegApparent, hi: at1200.elDegApparent, occluder: 'structure', terrainElDeg: 0 }
        : { lo: 50, hi: 50, occluder: 'structure', terrainElDeg: 0 },
    );
    const eqDay = evaluateDay('2026-12-21', PICTON_SPOT, eqMask);
    expect(eqDay.series.find((s) => s.t === '12:00')!.lit).toBe(false);

    const eqTerrainVegMask = makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) =>
      az === noonBin
        ? { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: at1200.elDegApparent }
        : { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 },
    );
    const eqTerrainDay = evaluateDay('2026-12-21', PICTON_SPOT, eqTerrainVegMask);
    const irr1200 = independentIneichen('2026-12-21T12:00:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const effSvfEqT = independentEffectiveSvf(eqTerrainVegMask, 0.5);
    expect(eqTerrainDay.series.find((s) => s.t === '12:00')!.wM2).toBeCloseTo(
      irr1200.dhi * effSvfEqT,
      0,
    );

    // Edge case: DST spring-forward (2026-03-08, 23h -> 276 steps) & fall-back (2026-11-01, 25h -> 300 steps)
    // under leaf-off vegetation + 15° south tilt vs independent 1-minute integrator
    const tiltedSouthSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 180 };
    for (const [dstDate, expectedSteps] of [
      ['2026-03-08', 276],
      ['2026-11-01', 300],
    ] as const) {
      const gotDst = evaluateDay(dstDate, tiltedSouthSpot, woodedOff);
      const indDst = independentEvaluateDay3B(dstDate, tiltedSouthSpot, woodedOff, {
        tauBeam: 0.4,
        tauDiffuse: 0.5,
      });
      expect(gotDst.series).toHaveLength(expectedSteps);
      const dstEnergyErrPct =
        (Math.abs(gotDst.energyKWhM2.clear - indDst.clearEnergyKWhM2) /
          indDst.clearEnergyKWhM2) *
        100;
      const dstPeakErrPct =
        (Math.abs(gotDst.peakWM2 - indDst.peakWM2) / indDst.peakWM2) * 100;
      expect(dstEnergyErrPct).toBeLessThanOrEqual(2);
      expect(dstPeakErrPct).toBeLessThanOrEqual(2);
    }

    // Structure, terrain, unknown, and leaf:'on' are 100% opaque (bit-for-bit identical)
    const decHouse = evaluateDay('2026-12-21', PICTON_SPOT, houseOff);
    const decTerrain = evaluateDay('2026-12-21', PICTON_SPOT, terrainOff);
    const decUnknown = evaluateDay('2026-12-21', PICTON_SPOT, unknownOff);
    const decVegOn = evaluateDay('2026-12-21', PICTON_SPOT, woodedOn);
    expect(decHouse).toEqual(decVegOn);
    expect(decTerrain).toEqual(decVegOn);
    expect(decUnknown).toEqual(decVegOn);

    // SunResultCard jsdom rendering for Dec 21: narrow lidar vegetation vs narrow lidar structure
    const narrowVegOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const narrowVegOff: HorizonMask = { ...narrowVegOn, leaf: 'off' };
    const vmVeg = buildSeasonViewModel(PICTON_SPOT, narrowVegOn, narrowVegOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-12-21',
    });
    expect(vmVeg.hasLeafOffVegetationRange).toBe(true);
    expect(vmVeg.dayMin.energyKWhM2.clear).toBeCloseTo(
      evaluateDay('2026-12-21', PICTON_SPOT, narrowVegOff, {
        leafOffBeamTransmittance: 0,
        leafOffDiffuseTransmittance: 0,
      }).energyKWhM2.clear,
      6,
    );
    expect(vmVeg.dayMax.energyKWhM2.clear).toBeCloseTo(
      evaluateDay('2026-12-21', PICTON_SPOT, narrowVegOff).energyKWhM2.clear,
      6,
    );

    const vegCard = renderResultCard(vmVeg, '2026-12-21');
    const vegText = vegCard.container.textContent ?? '';
    expect(vegText).toContain('Clear day (min–max range)');
    expect(vegText).toContain(
      `${vmVeg.dayMin.energyKWhM2.clear.toFixed(1)}–${vmVeg.dayMax.energyKWhM2.clear.toFixed(1)} kWh/m²`,
    );
    expect(vegText).toContain(
      `Peak ${Math.round(vmVeg.dayMin.peakWM2)}–${Math.round(vmVeg.dayMax.peakWM2)} W/m²`,
    );
    expect(vegText).toContain(
      `Clear-day plant light ≈ ${Math.round(vmVeg.dayMin.dliMol ?? 0)}–${Math.round(vmVeg.dayMax.dliMol ?? 0)} mol/m²/day (DLI)`,
    );
    expect(vegText).toContain(
      `${vmVeg.dayMinTypicalEnergyKWhM2.toFixed(1)}–${vmVeg.dayMaxTypicalEnergyKWhM2.toFixed(1)} kWh/m²`,
    );
    expect(vegText).toContain(
      `Plant light ≈ ${Math.round(vmVeg.dayMinTypicalDliMol)}–${Math.round(vmVeg.dayMaxTypicalDliMol)} mol/m²/day (DLI)`,
    );
    expect(vegText).toContain('Bare-branch range: evergreen to deciduous');
    vegCard.unmount();

    const narrowHouseOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'structure', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const narrowHouseOff: HorizonMask = { ...narrowHouseOn, leaf: 'off' };
    const vmHouse = buildSeasonViewModel(PICTON_SPOT, narrowHouseOn, narrowHouseOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-12-21',
    });
    expect(vmHouse.hasLeafOffVegetationRange).toBe(false);
    expect(vmHouse.dayMin).toEqual(vmHouse.dayMax);

    const houseCard = renderResultCard(vmHouse, '2026-12-21');
    const houseText = houseCard.container.textContent ?? '';
    expect(houseText).toContain('Clear day (max possible)');
    expect(houseText).not.toContain('Clear day (min–max range)');
    expect(houseText).not.toContain('Bare-branch range: evergreen to deciduous');
    expect(houseText).toContain(`${vmHouse.dayMax.energyKWhM2.clear.toFixed(1)} kWh/m²`);
    expect(houseText).toContain(
      `Clear-day plant light ≈ ${Math.round(vmHouse.dayMax.dliMol ?? 0)} mol/m²/day (DLI)`,
    );
    houseCard.unmount();

    console.info(
      `[verify 3B.3 leaf-off] effSvfErr=${Math.abs(gotEffSvf - indEffSvf).toExponential(2)} decErr=${energyErrPct.toFixed(2)}% vegDLI=${Math.round(vmVeg.dayMin.dliMol ?? 0)}–${Math.round(vmVeg.dayMax.dliMol ?? 0)} houseDLI=${Math.round(vmHouse.dayMax.dliMol ?? 0)}`,
    );
  });

  it('3B.4 Local terrain tilt matches independent cos(theta_i) + (1+cos beta)/2 and Condition (4) missing/NaN aspectDeg equals flat bit-for-bit', () => {
    const openMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', () => ({
      lo: 0,
      hi: 0,
      occluder: 'terrain',
      terrainElDeg: 0,
    }));

    // Verify computeLocalTerrainTilt recovers 15° south-facing (180°) and 15° north-facing (0°)
    const tan15 = Math.tan(15 * D2R);
    const southFacingDtm = makeEnuGrid(20, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (_e, n) => 80 + n * tan15);
    const northFacingDtm = makeEnuGrid(20, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (_e, n) => 80 - n * tan15);
    const southTilt = computeLocalTerrainTilt(PICTON_SPOT, southFacingDtm, 5);
    const northTilt = computeLocalTerrainTilt(PICTON_SPOT, northFacingDtm, 5);
    expect(southTilt.slopeDeg).toBeCloseTo(15, 1);
    expect(southTilt.aspectDeg).toBeCloseTo(180, 0);
    expect(northTilt.slopeDeg).toBeCloseTo(15, 1);
    expect(Math.min(northTilt.aspectDeg, 360 - northTilt.aspectDeg)).toBeLessThan(1);

    const flatSpot: Spot = { ...PICTON_SPOT };
    const southSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 180 };
    const northSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 0 };
    const north360Spot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 360 };

    const flatRes = evaluateDay('2026-12-21', flatSpot, openMask);
    const southRes = evaluateDay('2026-12-21', southSpot, openMask);
    const northRes = evaluateDay('2026-12-21', northSpot, openMask);
    const north360Res = evaluateDay('2026-12-21', north360Spot, openMask);

    expect(southRes.energyKWhM2.clear).toBeGreaterThan(flatRes.energyKWhM2.clear);
    expect(flatRes.energyKWhM2.clear).toBeGreaterThan(northRes.energyKWhM2.clear);
    expect(southRes.peakWM2).toBeGreaterThan(flatRes.peakWM2);
    expect(flatRes.peakWM2).toBeGreaterThan(northRes.peakWM2);
    // Azimuth 0°/360° wrap consistency for aspectDeg
    expect(north360Res.energyKWhM2.clear).toBeCloseTo(northRes.energyKWhM2.clear, 10);
    expect(north360Res.peakWM2).toBeCloseTo(northRes.peakWM2, 10);

    for (const [label, spot] of [
      ['south-15', southSpot],
      ['flat', flatSpot],
      ['north-15', northSpot],
    ] as const) {
      const got = evaluateDay('2026-12-21', spot, openMask);
      const ind = independentEvaluateDay3B('2026-12-21', spot, openMask);
      const ePct = (Math.abs(got.energyKWhM2.clear - ind.clearEnergyKWhM2) / ind.clearEnergyKWhM2) * 100;
      const pPct = (Math.abs(got.peakWM2 - ind.peakWM2) / ind.peakWM2) * 100;
      expect(ePct, `${label} energy err`).toBeLessThanOrEqual(2);
      expect(pPct, `${label} peak err`).toBeLessThanOrEqual(2);
    }

    // Condition (4): missing or non-finite aspectDeg MUST behave bit-for-bit identically to flat ground
    const missingAspectSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15 };
    const undefAspectSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: undefined };
    const nanAspectSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: Number.NaN };
    const infAspectSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: Number.POSITIVE_INFINITY };

    expect(evaluateDay('2026-12-21', missingAspectSpot, openMask)).toEqual(flatRes);
    expect(evaluateDay('2026-12-21', undefAspectSpot, openMask)).toEqual(flatRes);
    expect(evaluateDay('2026-12-21', nanAspectSpot, openMask)).toEqual(flatRes);
    expect(evaluateDay('2026-12-21', infAspectSpot, openMask)).toEqual(flatRes);

    console.info(
      `[verify 3B.4 tilt] south=${southRes.energyKWhM2.clear.toFixed(2)} > flat=${flatRes.energyKWhM2.clear.toFixed(2)} > north=${northRes.energyKWhM2.clear.toFixed(2)} kWh/m²`,
    );
  });

  it('3B.5 Condition (5) Per-bin interval intersection: compatible photo+lidar preserves occluder, empty intersection photo-override clears vegetation, low-conf excluded, 0/360 wrap', () => {
    const prior = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az === 180) return { lo: 18, hi: 28, occluder: 'vegetation', terrainElDeg: 6 };
      if (az === 150) return { lo: 15, hi: 25, occluder: 'vegetation', terrainElDeg: 5 };
      if (az === 120) return { lo: 20, hi: 30, occluder: 'vegetation', terrainElDeg: 14 };
      if (az === 210) return { lo: 10, hi: 14, occluder: 'vegetation', terrainElDeg: 4 };
      if (az === 240) return { lo: 20, hi: 26, occluder: 'structure', terrainElDeg: 3 };
      if (az >= 358 || az <= 2) return { lo: 10, hi: 30, occluder: 'vegetation', terrainElDeg: 4 };
      return { lo: 0, hi: 2, occluder: 'terrain', terrainElDeg: 0 };
    });

    const obs: Observation[] = [
      // Bin 180: compatible lit [0, 24] -> [18, 24], photo+lidar, preserves vegetation & terrainElDeg=6
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T16:00:00Z',
        sunAzDeg: 180,
        sunElDeg: 24,
        kind: 'lit',
        confidence: 0.9,
        leaf: 'on',
        source: { photoId: 'p-compat-lit' },
      },
      // Bin 150: compatible shaded [20, 90] + lit [0, 24] -> [20, 24], photo+lidar
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T15:00:00Z',
        sunAzDeg: 150,
        sunElDeg: 20,
        kind: 'shaded',
        confidence: 0.88,
        leaf: 'on',
        source: { photoId: 'p-compat-shaded' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T15:20:00Z',
        sunAzDeg: 150,
        sunElDeg: 24,
        kind: 'lit',
        confidence: 0.88,
        leaf: 'on',
        source: { photoId: 'p-compat-lit2' },
      },
      // Bin 120: conflicting lit [0, 12] vs lidar [20, 30] -> photo wins [0, 12], photo-override, vegetation -> unknown, terrain clamped <= 12
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T13:30:00Z',
        sunAzDeg: 120,
        sunElDeg: 12,
        kind: 'lit',
        confidence: 0.85,
        leaf: 'on',
        source: { photoId: 'p-conflict-lit' },
      },
      // Bin 210: conflicting shaded [35, 90] vs lidar [10, 14] -> photo wins [35, 90], photo-override, vegetation -> unknown
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T19:00:00Z',
        sunAzDeg: 210,
        sunElDeg: 35,
        kind: 'shaded',
        confidence: 0.85,
        leaf: 'on',
        source: { photoId: 'p-conflict-shaded' },
      },
      // Bin 240: low-confidence (0.35 < 0.5, dappled) photo contradicting lidar [20, 26] -> stays excluded
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T20:00:00Z',
        sunAzDeg: 240,
        sunElDeg: 5,
        kind: 'lit',
        confidence: 0.35,
        leaf: 'on',
        source: { photoId: 'p-dappled-lowconf' },
      },
      // 0°/360° wrap: azRangeDeg [358, 2] compatible lit [0, 22] -> [10, 22] across bins 358, 359, 0, 1, 2
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T23:00:00Z',
        sunAzDeg: 359.8,
        sunElDeg: 22,
        azRangeDeg: [358, 2],
        kind: 'lit',
        confidence: 0.9,
        leaf: 'on',
        source: { photoId: 'p-wrap-0-360' },
      },
    ];

    const res = applyObservationsToMask(PICTON_SPOT.id, obs, {
      lidarPrior: { leafOnMask: prior, datasetLabel: 'HRDEM-1m' },
    });

    // Compatible intersections
    expect(res.leafOnMask.lo[180]).toBe(18);
    expect(res.leafOnMask.hi[180]).toBe(24);
    expect(res.provenance.on[180]).toBe('photo+lidar');
    expect(res.leafOnMask.occluder?.[180]).toBe('vegetation');
    expect(res.leafOnMask.terrainElDeg?.[180]).toBe(6);

    expect(res.leafOnMask.lo[150]).toBe(20);
    expect(res.leafOnMask.hi[150]).toBe(24);
    expect(res.provenance.on[150]).toBe('photo+lidar');
    expect(res.leafOnMask.occluder?.[150]).toBe('vegetation');
    expect(res.leafOnMask.terrainElDeg?.[150]).toBe(5);

    // Wrapped 0/360 bins
    for (const b of [358, 359, 0, 1, 2]) {
      expect(res.leafOnMask.lo[b]).toBe(10);
      expect(res.leafOnMask.hi[b]).toBe(22);
      expect(res.provenance.on[b]).toBe('photo+lidar');
      expect(res.leafOnMask.occluder?.[b]).toBe('vegetation');
    }

    // Conflicting lit override
    expect(res.leafOnMask.lo[120]).toBe(0);
    expect(res.leafOnMask.hi[120]).toBe(12);
    expect(res.provenance.on[120]).toBe('photo-override');
    expect(res.leafOnMask.occluder?.[120]).toBe('unknown');
    expect(res.leafOnMask.terrainElDeg?.[120]).toBeLessThanOrEqual(12);

    // Conflicting shaded override
    expect(res.leafOnMask.lo[210]).toBe(35);
    expect(res.leafOnMask.hi[210]).toBe(90);
    expect(res.provenance.on[210]).toBe('photo-override');
    expect(res.leafOnMask.occluder?.[210]).toBe('unknown');

    expect(res.conflicts.filter((c) => c.resolution === 'photo-override')).toHaveLength(2);
    expect(res.conflicts.some((c) => c.binDeg === 120 && c.incomingKind === 'lit')).toBe(true);
    expect(res.conflicts.some((c) => c.binDeg === 210 && c.incomingKind === 'shaded')).toBe(true);

    // Low-confidence excluded
    expect(res.ignoredLowConfidenceCount).toBe(1);
    expect(res.leafOnMask.lo[240]).toBe(20);
    expect(res.leafOnMask.hi[240]).toBe(26);
    expect(res.provenance.on[240]).toBe('lidar');
    expect(res.leafOnMask.occluder?.[240]).toBe('structure');
    expect(res.conflicts.some((c) => c.binDeg === 240)).toBe(false);
  });

  it('3B.6 Bug 1 — Clustered joint seasonal advice across [0,90], evening-NW, morning-NE+evening-NW, and midday-south gaps on Nov 29, Jun 21, Mar 15', () => {
    const photosOnlyMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', () => ({
      lo: 0,
      hi: 90,
      occluder: 'unknown',
      terrainElDeg: 0,
    }));

    const eveningNwMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 275 && az <= 305
        ? { lo: 0, hi: 90, occluder: 'unknown', terrainElDeg: 0 }
        : { lo: 10, hi: 10, occluder: 'terrain', terrainElDeg: 10 },
    );

    const morningNeEveningNwMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      (az >= 55 && az <= 85) || (az >= 275 && az <= 305)
        ? { lo: 0, hi: 90, occluder: 'unknown', terrainElDeg: 0 }
        : { lo: 10, hi: 10, occluder: 'terrain', terrainElDeg: 10 },
    );

    const middaySouthMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 150 && az <= 210
        ? { lo: 35, hi: 70, occluder: 'unknown', terrainElDeg: 0 }
        : { lo: 10, hi: 10, occluder: 'terrain', terrainElDeg: 10 },
    );

    // Narrow elevation window [35, 65] due south: June 21 sun flies OVER 65° in 150..210!
    const middaySouthSpringFallMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 150 && az <= 210
        ? { lo: 35, hi: 65, occluder: 'unknown', terrainElDeg: 0 }
        : { lo: 10, hi: 10, occluder: 'terrain', terrainElDeg: 10 },
    );

    const summerOnlyGapMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az >= 120 && az <= 240) {
        return { lo: 35, hi: 65, occluder: 'unknown', terrainElDeg: 0 };
      }
      if ((az >= 65 && az <= 105) || (az >= 255 && az <= 295)) {
        return { lo: 0, hi: 90, occluder: 'unknown', terrainElDeg: 0 };
      }
      return { lo: 10, hi: 10, occluder: 'terrain', terrainElDeg: 10 };
    });

    const maskCases = [
      { name: 'photos-only-[0,90]', mask: photosOnlyMask, nov29Reachable: true, mar15Reachable: true, jun21Reachable: true },
      { name: 'evening-NW-only', mask: eveningNwMask, nov29Reachable: false, mar15Reachable: false, jun21Reachable: true },
      { name: 'morning-NE+evening-NW', mask: morningNeEveningNwMask, nov29Reachable: false, mar15Reachable: false, jun21Reachable: true },
      { name: 'midday-south-[35,70]', mask: middaySouthMask, nov29Reachable: false, mar15Reachable: true, jun21Reachable: true },
      { name: 'midday-south-[35,65]', mask: middaySouthSpringFallMask, nov29Reachable: false, mar15Reachable: true, jun21Reachable: false },
      { name: 'summer-only-gap', mask: summerOnlyGapMask, nov29Reachable: false, mar15Reachable: true, jun21Reachable: true },
    ] as const;

    const currentDates = ['2026-11-29', '2026-06-21', '2026-03-15'] as const;

    let totalVerifiedPairs = 0;

    for (const currentDate of currentDates) {
      const curYear = Number(currentDate.slice(0, 4));
      const curMonth = Number(currentDate.slice(5, 7));

      for (const mc of maskCases) {
        const cov = evaluateSeasonMaskCoverage(PICTON_SPOT, mc.mask, {
          fromDate: '2026-05-01',
          toDate: '2026-09-30',
          currentDate,
        });
        const advice = cov.seasonalAdvice;
        expect(cov.hasEnoughPhotos).toBe(false);
        expect(advice.clusters.length, `${mc.name} @ ${currentDate} <= 2 clusters`).toBeLessThanOrEqual(2);

        // Verify EVERY advertised (month, time) pair independently with NOAA on 1st, 11th, 21st (+/-15 min)
        for (const cluster of advice.clusters) {
          expect(cluster.bins.length).toBeGreaterThan(0);
          expect(cluster.months.length).toBeGreaterThan(0);
          expect(cluster.times.length).toBeGreaterThan(0);

          // Impossible (January, 7 pm) must NEVER appear for 44°N
          for (const pair of cluster.advertisedPairs) {
            expect(
              !(pair.month === 1 && pair.minuteOfDay >= 18 * 60),
              `${mc.name} @ ${currentDate} must never advertise Jan >= 6pm (${pair.label})`,
            ).toBe(true);

            const checkYear = pair.month < curMonth ? curYear + 1 : curYear;
            const check = independentVerifyMonthTimeAgainstCluster(
              PICTON_SPOT,
              mc.mask,
              checkYear,
              pair.month,
              pair.minuteOfDay,
              cluster.bins,
            );
            expect(
              check.aboveHorizonAndLoCount,
              `${mc.name} @ ${currentDate}: month=${pair.month} time=${pair.label} (${pair.minuteOfDay}m) must have el>0 && el>lo in cluster bins on 1st/11th/21st`,
            ).toBeGreaterThan(0);
            expect(
              check.insideIntervalCount,
              `${mc.name} @ ${currentDate}: month=${pair.month} time=${pair.label} must fall inside [lo, hi]`,
            ).toBeGreaterThan(0);
            totalVerifiedPairs++;
          }

          // Also cross-check Cartesian product cluster.months x cluster.times
          for (const m of cluster.months) {
            for (const tLabel of cluster.times) {
              const targetMin = parsePlainHourToMinute(tLabel);
              expect(targetMin).toBeGreaterThanOrEqual(0);
              expect(!(m === 1 && tLabel === '7 pm')).toBe(true);
              const checkYear = m < curMonth ? curYear + 1 : curYear;
              const check = independentVerifyMonthTimeAgainstCluster(
                PICTON_SPOT,
                mc.mask,
                checkYear,
                m,
                targetMin,
                cluster.bins,
              );
              expect(check.aboveHorizonAndLoCount).toBeGreaterThan(0);
            }
          }
        }

        // Never mention January alongside 7 pm in adviceText
        if (advice.adviceText.includes('January')) {
          expect(advice.adviceText).not.toMatch(/January[^.;]*7 pm/);
        }

        // Check reachability on currentDate against independent 1-minute NOAA scan
        const indTodayHits = independentScanSunThroughUncertainBins(currentDate, PICTON_SPOT, mc.mask);
        if (currentDate === '2026-11-29' && !mc.nov29Reachable) {
          expect(indTodayHits).toHaveLength(0);
          expect(advice.canMeasureToday).toBe(false);
          expect(advice.todayTimes).toEqual([]);
          expect(advice.adviceText.toLowerCase()).not.toContain('today');
        }
        if (currentDate === '2026-03-15' && !mc.mar15Reachable) {
          expect(indTodayHits).toHaveLength(0);
          expect(advice.canMeasureToday).toBe(false);
          expect(advice.todayTimes).toEqual([]);
          expect(advice.adviceText.toLowerCase()).not.toContain('today');
        }
        if (currentDate === '2026-06-21') {
          if (mc.jun21Reachable) {
            expect(indTodayHits.length).toBeGreaterThan(0);
            expect(advice.canMeasureToday).toBe(true);
            expect(advice.todayTimes.length).toBeGreaterThan(0);
            for (const label of advice.todayTimes) {
              const targetMin = parsePlainHourToMinute(label);
              expect(targetMin).toBeGreaterThanOrEqual(0);
              const minDist = Math.min(...indTodayHits.map((h) => Math.abs(h.minuteOfDay - targetMin)));
              expect(
                minDist,
                `Jun 21 ${mc.name} suggested "${label}" must match real sun crossing`,
              ).toBeLessThanOrEqual(35);
            }
          } else {
            expect(indTodayHits).toHaveLength(0);
            expect(advice.canMeasureToday).toBe(false);
            expect(advice.todayTimes).toEqual([]);
            expect(advice.adviceText.toLowerCase()).not.toContain('today');
          }
        }
      }
    }

    // Verify SunResultCard wording for unreachable Nov 29 gaps (no "today" anywhere in visible card)
    const vmNov = buildSeasonViewModel(PICTON_SPOT, summerOnlyGapMask, summerOnlyGapMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-11-29',
    });
    expect(vmNov.daySeasonalAdvice.canMeasureToday).toBe(false);
    const novCard = renderResultCard(vmNov, '2026-06-21');
    const novMainClone = novCard.container.cloneNode(true) as HTMLElement;
    novMainClone.querySelector('details.analysis-details')?.remove();
    const novVisibleText = novMainClone.textContent ?? '';
    expect(vmNov.coverage.seasonalAdvice.adviceText.toLowerCase()).not.toContain('today');
    expect(vmNov.daySeasonalAdvice.adviceText.toLowerCase()).not.toContain('today');
    expect(novVisibleText.toLowerCase()).not.toContain('today.');
    expect(novVisibleText.toLowerCase()).not.toMatch(/taken [^.]*\btoday\b/);
    expect(novVisibleText).toContain('from your album');
    novCard.unmount();

    // And for morning-NE+evening-NW on Nov 29, verify morning and evening are cleanly clustered (2 clusters, joint pairs)
    const covSplitNov = evaluateSeasonMaskCoverage(PICTON_SPOT, morningNeEveningNwMask, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
      currentDate: '2026-11-29',
    });
    expect(covSplitNov.seasonalAdvice.clusters).toHaveLength(2);
    expect(covSplitNov.seasonalAdvice.clusters[0]!.months).not.toContain(1);
    expect(covSplitNov.seasonalAdvice.clusters[1]!.months).not.toContain(1);

    console.info(
      `[verify 3B.6 clustered seasonal advice] verifiedPairs=${totalVerifiedPairs} splitClusters=${covSplitNov.seasonalAdvice.clusters.map((c) => `${c.azRangeDeg[0]}..${c.azRangeDeg[1]}(m=${c.months.join(',')};t=${c.times.join(',')})`).join(' | ')}`,
    );
  }, 30_000);

  it('3B.7 Labels, Bug 2 Filtered chart band (deciduous vs evergreen curves, 0.000 px overlap, zero on structure & Jun 21), Worker cancellation/fallback, Prior loader, & Privacy', async () => {
    // 1. Bug 2: Dec 21 under leaf-off 'vegetation' renders Filtered band, legend, deciduous/evergreen curves matching Clear day peak range
    const narrowVegOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const narrowVegOff: HorizonMask = { ...narrowVegOn, leaf: 'off' };
    const vmDecVeg = buildSeasonViewModel(PICTON_SPOT, narrowVegOn, narrowVegOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-12-21',
    });
    const decVegCard = renderResultCard(vmDecVeg, '2026-12-21');
    const decVegChart = inspectChartFilteredAndUncertain(decVegCard.container);
    expect(decVegChart.hasFilteredLegend).toBe(true);
    expect(decVegChart.filteredBands.length).toBeGreaterThan(0);
    expect(decVegChart.filteredHighCount).toBeGreaterThan(0);
    expect(decVegChart.filteredLowCount).toBeGreaterThan(0);
    expect(decVegChart.maxOverlapPx).toBe(0);

    // Match Clear day tile Peak lo–hi W/m² directly against SVG filtered-low & filtered-high peaks
    const decVegText = decVegCard.container.textContent ?? '';
    const peakMatch = decVegText.match(/Peak\s+(\d+)–(\d+)\s+W\/m²/);
    expect(peakMatch).not.toBeNull();
    const tilePeakLo = Number(peakMatch![1]);
    const tilePeakHi = Number(peakMatch![2]);
    expect(decVegChart.filteredLowPeakWM2).not.toBeNull();
    expect(decVegChart.filteredHighPeakWM2).not.toBeNull();
    expect(Math.abs(decVegChart.filteredLowPeakWM2! - tilePeakLo)).toBeLessThanOrEqual(2.5);
    expect(Math.abs(decVegChart.filteredHighPeakWM2! - tilePeakHi)).toBeLessThanOrEqual(2.5);
    decVegCard.unmount();

    // Mixed mask on Dec 21 with BOTH leaf-off 'vegetation' AND uncertain [12, 35] 'unknown' -> 0.000 px overlap
    const mixedFilteredUncertainOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) => {
      if (az >= 120 && az <= 174) return { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 };
      if (az >= 175 && az <= 192) return { lo: 12, hi: 35, occluder: 'unknown', terrainElDeg: 4 };
      if (az >= 193 && az <= 240) return { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 };
      return { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 };
    });
    const vmMixedDec = buildSeasonViewModel(
      PICTON_SPOT,
      { ...mixedFilteredUncertainOff, leaf: 'on' },
      mixedFilteredUncertainOff,
      { year: 2026, representativeDate: '2026-12-21', currentDate: '2026-12-21' },
    );
    const mixedDecCard = renderResultCard(vmMixedDec, '2026-12-21');
    const mixedChart = inspectChartFilteredAndUncertain(mixedDecCard.container);
    expect(mixedChart.filteredBands.length).toBeGreaterThanOrEqual(2);
    expect(mixedChart.uncertainBands.length).toBeGreaterThanOrEqual(1);
    expect(mixedChart.maxOverlapPx).toBe(0);
    expect(mixedChart.filteredHighCount).toBeGreaterThanOrEqual(2);
    expect(mixedChart.filteredLowCount).toBeGreaterThanOrEqual(2);
    mixedDecCard.unmount();

    // Same geometry tagged 'structure' on Dec 21 -> ZERO filtered bands
    const narrowHouseOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'structure', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const vmDecHouse = buildSeasonViewModel(
      PICTON_SPOT,
      narrowHouseOn,
      { ...narrowHouseOn, leaf: 'off' },
      { year: 2026, representativeDate: '2026-12-21', currentDate: '2026-12-21' },
    );
    const decHouseCard = renderResultCard(vmDecHouse, '2026-12-21');
    const decHouseChart = inspectChartFilteredAndUncertain(decHouseCard.container);
    expect(decHouseChart.filteredBands).toHaveLength(0);
    expect(decHouseChart.filteredHighCount).toBe(0);
    expect(decHouseChart.filteredLowCount).toBe(0);
    expect(decHouseChart.hasFilteredLegend).toBe(false);
    decHouseCard.unmount();

    // Jun 21 leaf-on under same vegetation geometry -> ZERO filtered bands
    const vmJunVeg = buildSeasonViewModel(PICTON_SPOT, narrowVegOn, narrowVegOff, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    const junVegCard = renderResultCard(vmJunVeg, '2026-06-21');
    const junVegChart = inspectChartFilteredAndUncertain(junVegCard.container);
    expect(junVegChart.filteredBands).toHaveLength(0);
    expect(junVegChart.filteredHighCount).toBe(0);
    expect(junVegChart.filteredLowCount).toBe(0);
    expect(junVegChart.hasFilteredLegend).toBe(false);
    junVegCard.unmount();

    // 2. Result Card Clear-day DLI labeling, DLI gloss, Data sources, and zero jargon outside <details>
    const priorMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 160 && az <= 200
        ? { lo: 22, hi: 24, occluder: 'vegetation', terrainElDeg: 4 }
        : { lo: 5, hi: 7, occluder: 'terrain', terrainElDeg: 5 },
    );
    const fused = applyObservationsToMask(
      PICTON_SPOT.id,
      [
        {
          spotId: PICTON_SPOT.id,
          utc: '2026-06-21T17:10:00Z',
          sunAzDeg: 180,
          sunElDeg: 69,
          kind: 'lit',
          confidence: 0.92,
          leaf: 'on',
          source: { photoId: 'jun-noon' },
        },
        {
          spotId: PICTON_SPOT.id,
          utc: '2026-06-21T13:00:00Z',
          sunAzDeg: 100,
          sunElDeg: 45,
          kind: 'shaded',
          confidence: 0.9,
          leaf: 'on',
          source: { photoId: 'jun-override' },
        },
      ],
      { lidarPrior: { leafOnMask: priorMask, leafOffMask: { ...priorMask, leaf: 'off' }, datasetLabel: 'NRCAN-HRDEM-1m' } },
    );

    const vm = buildSeasonViewModel(PICTON_SPOT, fused.leafOnMask, fused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
      provenance: fused.provenance,
    });
    const card = renderResultCard(vm, '2026-06-21');
    const details = card.container.querySelector<HTMLDetailsElement>('details.analysis-details');
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);

    const mainClone = card.container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    const visibleMainText = mainClone.textContent ?? '';
    expect(visibleMainText).toMatch(/Clear-day plant light\s*≈\s*\d+.*mol\/m²\/day \(DLI\)/);
    expect(visibleMainText).toContain('Typical day (est., monthly average)');
    expect(visibleMainText).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI)\b/i,
    );

    const detailsText = details!.textContent ?? '';
    expect(detailsText).toContain(
      'Plant light (DLI — Daily Light Integral): total usable light a plant gets in a day, in mol/m²/day',
    );
    expect(detailsText).toContain('Data sources');
    expect(detailsText).toContain('Combined lidar and photo data');
    expect(detailsText).toContain('NRCAN-HRDEM-1m');
    expect(detailsText).toContain('Confirmed by photo + lidar');
    expect(detailsText).toContain('Updated by photo override');
    card.unmount();

    // 3. Web Worker fallback when Worker is undefined + out-of-order response cancellation
    const origWorker = (globalThis as { Worker?: unknown }).Worker;
    (globalThis as { Worker?: unknown }).Worker = undefined;
    try {
      const fallbackClient = createSeasonWorkerClient();
      expect(fallbackClient.isUsingWorker).toBe(false);
      const vmFallback = await fallbackClient.compute(PICTON_SPOT, fused.leafOnMask, fused.leafOffMask, {
        year: 2026,
        representativeDate: '2026-06-21',
        currentDate: '2026-06-21',
      });
      expect(vmFallback).not.toBeNull();
      expect(vmFallback!.day.energyKWhM2.clear).toBeCloseTo(vm.day.energyKWhM2.clear, 8);
      fallbackClient.terminate();
    } finally {
      (globalThis as { Worker?: unknown }).Worker = origWorker;
    }

    const posted: SeasonWorkerRequest[] = [];
    let mockWorker: WorkerLike | null = null;
    const workerClient = createSeasonWorkerClient({
      workerFactory: () => {
        mockWorker = {
          onmessage: null,
          onerror: null,
          postMessage: (req) => {
            posted.push(req);
          },
          terminate: vi.fn(),
        };
        return mockWorker;
      },
    });
    expect(workerClient.isUsingWorker).toBe(true);

    const p1 = workerClient.compute(PICTON_SPOT, fused.leafOnMask, fused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    const p2 = workerClient.compute(PICTON_SPOT, fused.leafOnMask, fused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-09-22',
      currentDate: '2026-09-22',
    });
    expect(posted).toHaveLength(2);
    expect(await p1).toBeNull(); // immediately superseded

    // Deliver stale response #1 AFTER request #2 was issued -> ignored cleanly
    const resp1 = processSeasonWorkerMessage(posted[0]!);
    mockWorker!.onmessage?.({ data: resp1 } as MessageEvent<SeasonWorkerResponse>);
    // Now deliver response #2 -> resolves p2 with Sep 22 viewModel
    const resp2 = processSeasonWorkerMessage(posted[1]!);
    mockWorker!.onmessage?.({ data: resp2 } as MessageEvent<SeasonWorkerResponse>);
    const resolved2 = await p2;
    expect(resolved2).not.toBeNull();
    expect(resolved2!.representativeDate).toBe('2026-09-22');
    workerClient.terminate();

    // 4. parseLidarPriorJson + applyLidarPriorToSpot with StoredSpotMaskReport shape & missing/NaN aspectDeg
    const storedReportWithAspect = JSON.stringify({
      spotId: 'spot-report-1',
      spotLabel: 'South edge',
      tz: 'America/Toronto',
      spotGroundElevM: 92.4,
      localTilt: { slopeDeg: 12.5, aspectDeg: 180, sampleCount: 81, radiusM: 5 },
      leafOnMask: fused.leafOnMask,
      leafOffMask: fused.leafOffMask,
      combinedMask: fused.leafOnMask,
      assumptions: { datasetId: 'NRCAN-HRDEM-1m+mosaic-2m' },
    });
    const parsedWithAspect = parseLidarPriorJson(storedReportWithAspect);
    expect(parsedWithAspect.elevM).toBeCloseTo(92.4, 4);
    expect(parsedWithAspect.slopeDeg).toBeCloseTo(12.5, 4);
    expect(parsedWithAspect.aspectDeg).toBe(180);
    expect(parsedWithAspect.datasetLabel).toBe('NRCAN-HRDEM-1m+mosaic-2m');
    const tiltedSpot = applyLidarPriorToSpot(PICTON_SPOT, parsedWithAspect);
    expect(tiltedSpot.elevM).toBeCloseTo(92.4, 4);
    expect(tiltedSpot.slopeDeg).toBeCloseTo(12.5, 4);
    expect(tiltedSpot.aspectDeg).toBe(180);

    const storedReportMissingAspect = {
      spotId: 'spot-report-flat-aspect-missing',
      spotLabel: 'Flat fallback',
      tz: 'America/Toronto',
      spotGroundElevM: 80,
      localTilt: { slopeDeg: 15, sampleCount: 81, radiusM: 5 },
      leafOnMask: fused.leafOnMask,
      leafOffMask: fused.leafOffMask,
    };
    const parsedMissing = parseLidarPriorJson(storedReportMissingAspect);
    expect(parsedMissing.slopeDeg).toBe(15);
    expect(parsedMissing.aspectDeg).toBeUndefined();
    const spotMissingAspect = applyLidarPriorToSpot(PICTON_SPOT, parsedMissing);
    expect(spotMissingAspect.slopeDeg).toBe(15);
    expect(spotMissingAspect.aspectDeg).toBeUndefined();
    expect('aspectDeg' in spotMissingAspect).toBe(false);

    const parsedNanAspect = parseLidarPriorJson({
      ...storedReportMissingAspect,
      localTilt: { slopeDeg: 15, aspectDeg: Number.NaN },
    });
    expect(parsedNanAspect.aspectDeg).toBeUndefined();
    const spotNanAspect = applyLidarPriorToSpot(PICTON_SPOT, parsedNanAspect);
    expect('aspectDeg' in spotNanAspect).toBe(false);

    // 5. Privacy & git tracking checks (no data/ tracked, zero personal coords in committed files)
    const trackedData = execSync('git ls-files data/', { encoding: 'utf8' }).trim();
    expect(trackedData).toBe('');

    const forbiddenNeedles = [
      ['44', '045'].join('.'),
      ['77', '082'].join('.'),
      ['77', '083'].join('.'),
    ];
    const trackedFiles = execSync('git ls-files', { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(trackedFiles.length).toBeGreaterThan(20);
    for (const relPath of trackedFiles) {
      if (/\.(jpg|jpeg|heic|png|pdf|f32)$/i.test(relPath)) continue;
      const text = readFileSync(resolve(process.cwd(), relPath), 'utf8');
      for (const needle of forbiddenNeedles) {
        expect(text, `Tracked file ${relPath} must not contain personal coordinates`).not.toContain(
          needle,
        );
      }
    }

    // Sanity check: independent day evaluation on Dec 21 under open mask matches engine
    const openMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', () => ({
      lo: 0,
      hi: 0,
      occluder: 'terrain',
      terrainElDeg: 0,
    }));
    const openDay: DayResult = evaluateDay('2026-12-21', PICTON_SPOT, openMask);
    expect(openDay.energyKWhM2.clear).toBeGreaterThan(1.7);

    console.info(
      `[verify 3B.7 filtered+labels+privacy] decVegFilteredBands=${decVegChart.filteredBands.length} peakLow=${decVegChart.filteredLowPeakWM2?.toFixed(1)}(tile=${tilePeakLo}) peakHigh=${decVegChart.filteredHighPeakWM2?.toFixed(1)}(tile=${tilePeakHi}) mixedOverlap=${mixedChart.maxOverlapPx.toFixed(3)}px trackedFiles=${trackedFiles.length}`,
    );
  });

  it('3B.8 Chart >= 12 px rendered sizing on 390 px mobile & 12-hour X-axis ticks (no 24h ticks) on Jun 21 and Dec 21', () => {
    // Check mobile CSS padding budget ensures >= 290 px SVG width inside a 390 px viewport
    const cssSrc = readFileSync(resolve(process.cwd(), 'src/analysis/analysis.css'), 'utf8');
    expect(cssSrc).toMatch(/@media\s*\(max-width:\s*480px\)/);
    expect(cssSrc).toContain('.analysis-card');
    expect(cssSrc).toContain('.analysis-day-panel');
    expect(cssSrc).toContain('.analysis-chart-wrap');

    const vegOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const vegOff: HorizonMask = { ...vegOn, leaf: 'off' };

    const checkMetrics: string[] = [];
    for (const date of ['2026-06-21', '2026-12-21'] as const) {
      const vm = buildSeasonViewModel(PICTON_SPOT, vegOn, vegOff, {
        year: 2026,
        representativeDate: date,
        currentDate: date,
      });
      const card = renderResultCard(vm, date);
      const chartSvg = card.container.querySelector<SVGSVGElement>('svg[role="img"]');
      expect(chartSvg, `${date} chart svg must render`).not.toBeNull();

      const viewBoxParts = (chartSvg!.getAttribute('viewBox') ?? '')
        .trim()
        .split(/\s+/)
        .map(Number);
      expect(viewBoxParts).toHaveLength(4);
      const viewBoxWidth = viewBoxParts[2]!;
      expect(viewBoxWidth).toBeLessThanOrEqual(360);

      const textEls = Array.from(chartSvg!.querySelectorAll('text'));
      expect(textEls.length).toBeGreaterThanOrEqual(5);

      let minFontSize = Number.POSITIVE_INFINITY;
      let minRenderedPx = Number.POSITIVE_INFINITY;
      for (const t of textEls) {
        const fsAttr = Number(t.getAttribute('font-size'));
        expect(Number.isFinite(fsAttr), `font-size missing on "${t.textContent}"`).toBe(true);
        expect(fsAttr, `fontSize on "${t.textContent}" must be >= 14`).toBeGreaterThanOrEqual(14);
        const renderedPx = fsAttr * (290 / viewBoxWidth);
        expect(
          renderedPx,
          `renderedPx on "${t.textContent}" at 290px width must be >= 12.0`,
        ).toBeGreaterThanOrEqual(12.0);
        if (fsAttr < minFontSize) minFontSize = fsAttr;
        if (renderedPx < minRenderedPx) minRenderedPx = renderedPx;

        // Zero 24-hour HH:MM tick labels inside the chart SVG
        expect(t.textContent ?? '').not.toMatch(/\b\d{2}:\d{2}\b/);
      }

      // Inspect X-axis tick labels specifically (located below the plot bottom line)
      const axisRect = chartSvg!.querySelector('rect[data-band-kind]');
      const plotBottom = axisRect
        ? Number(axisRect.getAttribute('y')) + Number(axisRect.getAttribute('height'))
        : 184;
      const xTickTexts = textEls
        .filter((t) => {
          const y = Number(t.getAttribute('y'));
          const txt = (t.textContent ?? '').trim();
          return y > plotBottom + 10 && !txt.startsWith('Local time');
        })
        .map((t) => (t.textContent ?? '').trim());

      expect(xTickTexts.length).toBeGreaterThanOrEqual(3);
      for (const tick of xTickTexts) {
        expect(tick, `X-axis tick "${tick}" must be 12-hour format`).toMatch(
          /^\d{1,2}\s*(am|pm)$/i,
        );
      }

      checkMetrics.push(
        `${date}:vbW=${viewBoxWidth},minFs=${minFontSize},minPx=${minRenderedPx.toFixed(2)},ticks=[${xTickTexts.join(',')}]`,
      );
      card.unmount();
    }

    console.info(`[verify 3B.8 mobile chart sizing] ${checkMetrics.join(' | ')}`);
  });

  it('3B.9 "estimated" wording in SunResultCard Details & docs/assumptions.md completeness', () => {
    const vegOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const vegOff: HorizonMask = { ...vegOn, leaf: 'off' };
    const fused = applyObservationsToMask(PICTON_SPOT.id, [], {
      lidarPrior: { leafOnMask: vegOn, leafOffMask: vegOff, datasetLabel: 'NRCAN-HRDEM-1m' },
    });
    const vm = buildSeasonViewModel(PICTON_SPOT, fused.leafOnMask, fused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-12-21',
      provenance: fused.provenance,
    });
    const card = renderResultCard(vm, '2026-12-21');
    const details = card.container.querySelector<HTMLDetailsElement>('details.analysis-details');
    expect(details).not.toBeNull();
    const detailsText = details!.textContent ?? '';

    // 1. Bare-branch transmission explicitly labeled estimated
    expect(detailsText).toMatch(/40% beam \/ 50% diffuse[^)]*estimated|estimated[^)]*40% beam \/ 50% diffuse/i);
    // 2. Typical cloudiness / DLI explicitly labeled estimated
    expect(detailsText).toMatch(/Typical day and plant light \(DLI\) figures are estimated/i);
    // 3. Leaf schedule explicitly labeled estimated
    expect(detailsText).toMatch(/Tree leaves schedule[^)]*estimated/i);
    // 4. Lidar tags & growth/crown margins explicitly labeled estimated
    expect(detailsText).toMatch(/Lidar tree\/structure tags and bare-branch light are estimated[^.]*0 m assumed growth\/crown margin/i);
    card.unmount();

    // Verify docs/assumptions.md exists and documents every required constant, where used, & calibration plan
    const assumptionsPath = resolve(process.cwd(), 'docs/assumptions.md');
    expect(existsSync(assumptionsPath)).toBe(true);
    const doc = readFileSync(assumptionsPath, 'utf8');
    for (const token of [
      'DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE',
      '0.40',
      'DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE',
      '0.50',
      'DEFAULT_STRUCTURE_MAX_RESIDUAL_M',
      '0.20',
      'DEFAULT_VEGETATION_MIN_RESIDUAL_M',
      '0.50',
      'buildingBufferM',
      '1.0 m',
      'NRCan Automatically Extracted Buildings',
      'OpenStreetMap',
      'diagnosticRoughnessOccluder',
      'diagnostic only',
      'measured directly from NRCan HRDEM DTM',
      'not assumed',
      'canopyThresholdM',
      '1.5',
      'assumedLeafOnCrownExtraM',
      'assumedGrowthSince2022M',
      'Where Used',
      'How We Will Calibrate It',
      'src/engine/mask.ts',
      'src/geodata/raymarch.ts',
      'estimateTauBeamFromLightMeter',
    ]) {
      expect(doc, `docs/assumptions.md must document "${token}"`).toContain(token);
    }

    console.info(`[verify 3B.9 details+assumptions] detailsBytes=${detailsText.length} assumptionsBytes=${doc.length}`);
  });

  it('3B.10 Filtered Dec 8–10 arrive/leave forecast & light-meter tau_beam calibration vs independent math', () => {
    const hhmmToMin = (t: string | null): number | null => {
      if (!t) return null;
      const [h, m] = t.split(':').map(Number);
      return h! * 60 + m!;
    };

    const independentFilteredWindow = (date: string, spot: Spot, mask: HorizonMask) => {
      if (mask.leaf !== 'off' || !mask.occluder?.includes('vegetation')) {
        return { arriveMin: null as number | null, leaveMin: null as number | null, filteredHours: 0 };
      }
      const centerMs = Date.parse(`${date}T00:00:00Z`);
      let filteredCount = 0;
      let firstActiveMin: number | null = null;
      let lastActiveEndMin: number | null = null;
      for (let tMs = centerMs - 12 * 3600_000; tMs < centerMs + 36 * 3600_000; tMs += 60_000) {
        const local = getLocalParts(tMs, spot.tz);
        if (local.date !== date) continue;
        const pos = noaaSunPosition(new Date(tMs).toISOString(), spot.lat, spot.lon, spot.elevM ?? 0);
        if (pos.elDegApparent <= 0) continue;
        const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
        const midEl = 0.5 * (mask.lo[bin]! + mask.hi[bin]!);
        const terrEl = Math.max(0, mask.terrainElDeg?.[bin] ?? 0);
        const isClear = pos.elDegApparent > midEl;
        const isFiltered =
          mask.occluder[bin] === 'vegetation' &&
          pos.elDegApparent > terrEl &&
          pos.elDegApparent <= midEl;
        if (isFiltered) filteredCount++;
        if (isFiltered || isClear) {
          if (firstActiveMin === null) firstActiveMin = local.minuteOfDay;
          lastActiveEndMin = local.minuteOfDay + 1;
        }
      }
      if (filteredCount === 0 || firstActiveMin === null || lastActiveEndMin === null) {
        return { arriveMin: null, leaveMin: null, filteredHours: 0 };
      }
      return {
        arriveMin: firstActiveMin,
        leaveMin: lastActiveEndMin,
        filteredHours: Number((filteredCount / 60).toFixed(2)),
      };
    };

    // (a) Pure-filtered Dec 8–10 leaf-off vegetation over 8° terrain
    const pureVegOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) =>
      az >= 120 && az <= 240
        ? { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 }
        : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
    );
    const pureRows = computeSevenDayForecast(PICTON_SPOT, pureVegOff, '2026-12-08', 3);
    expect(pureRows).toHaveLength(3);
    for (const row of pureRows) {
      const ind = independentFilteredWindow(row.date, PICTON_SPOT, pureVegOff);
      expect(row.predictedArrive).toBeNull();
      expect(row.filteredArrive).not.toBeNull();
      expect(row.filteredLeave).not.toBeNull();
      expect(Math.abs(hhmmToMin(row.filteredArrive)! - ind.arriveMin!)).toBeLessThanOrEqual(1);
      expect(Math.abs(hhmmToMin(row.filteredLeave)! - ind.leaveMin!)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.filteredHours - ind.filteredHours)).toBeLessThanOrEqual(0.04);
      expect(row.filteredHours).toBeGreaterThan(5.0);
    }

    // (b) Mixed clear + bare-branch shoulders Dec 8–10 (midday 16° gap gives clear sun, flanks 50° give filtered)
    const mixedVegOff = makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) => {
      if (az >= 165 && az <= 195) {
        return { lo: 16, hi: 16, occluder: 'vegetation', terrainElDeg: 8 };
      }
      if (az >= 120 && az <= 240) {
        return { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 };
      }
      return { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 };
    });
    const mixedRows = computeSevenDayForecast(PICTON_SPOT, mixedVegOff, '2026-12-08', 3);
    for (const row of mixedRows) {
      const ind = independentFilteredWindow(row.date, PICTON_SPOT, mixedVegOff);
      expect(row.predictedArrive).not.toBeNull();
      expect(hhmmToMin(row.filteredArrive)!).toBeLessThan(hhmmToMin(row.predictedArrive)!);
      expect(hhmmToMin(row.filteredLeave)!).toBeGreaterThan(hhmmToMin(row.predictedLeave)!);
      expect(Math.abs(hhmmToMin(row.filteredArrive)! - ind.arriveMin!)).toBeLessThanOrEqual(1);
      expect(Math.abs(hhmmToMin(row.filteredLeave)! - ind.leaveMin!)).toBeLessThanOrEqual(1);
      expect(Math.abs(row.filteredHours - ind.filteredHours)).toBeLessThanOrEqual(0.04);
    }

    // (c) 'structure', 'terrain', and leaf:'on' MUST report null/0 filtered window on Dec 8–10
    for (const opaqueMask of [
      makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) =>
        az >= 120 && az <= 240
          ? { lo: 50, hi: 50, occluder: 'structure', terrainElDeg: 8 }
          : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
      ),
      makeTypedHorizonMask(PICTON_SPOT.id, 'off', (az) =>
        az >= 120 && az <= 240
          ? { lo: 50, hi: 50, occluder: 'terrain', terrainElDeg: 8 }
          : { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 },
      ),
      { ...pureVegOff, leaf: 'on' as const },
    ]) {
      const rows = computeSevenDayForecast(PICTON_SPOT, opaqueMask, '2026-12-08', 3);
      for (const row of rows) {
        expect(row.filteredArrive).toBeNull();
        expect(row.filteredLeave).toBeNull();
        expect(row.filteredHours).toBe(0);
      }
    }

    // (d) Light-meter tau_beam calibration: diffuse-subtracted
    const diffSub = estimateTauBeamFromLightMeter({
      time: '12:15',
      unit: 'lux',
      openReading: 62000,
      underCanopyReading: 30000,
      ambientShadeReading: 10000,
    });
    const indDiffTau = (30000 - 10000) / (62000 - 10000);
    expect(diffSub.method).toBe('diffuse-subtracted');
    expect(Math.abs(diffSub.tauBeamEst - indDiffTau)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(diffSub.deltaVsDefault - (diffSub.tauBeamEst - 0.4))).toBeLessThanOrEqual(0.002);

    // Clamping checks for diffuse-subtracted
    const clampedZero = estimateTauBeamFromLightMeter({
      openReading: 50000,
      underCanopyReading: 8000,
      ambientShadeReading: 10000,
    });
    expect(clampedZero.tauBeamEst).toBe(0);
    expect(clampedZero.deltaVsDefault).toBeCloseTo(-0.4, 3);

    const clampedOne = estimateTauBeamFromLightMeter({
      openReading: 50000,
      underCanopyReading: 55000,
      ambientShadeReading: 10000,
    });
    expect(clampedOne.tauBeamEst).toBe(1);
    expect(clampedOne.deltaVsDefault).toBeCloseTo(0.6, 3);

    // (e) Light-meter tau_beam calibration: clear-sky-deconvolved vs independent NOAA + Ineichen
    const calTime = '12:00';
    const calDate = '2026-12-09';
    const calIso = '2026-12-09T12:00:00-05:00';
    const openLux = 50000;
    const underLux = 22500;
    const calPos = noaaSunPosition(calIso, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM ?? 0);
    const calIrr = independentIneichen(calIso, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM ?? 0);
    const indEffSvf = independentEffectiveSvf(pureVegOff, 0.5);
    const indDirectHoriz = calIrr.dni * Math.sin(calPos.elDegApparent * D2R);
    const indDeconvTau =
      ((underLux / openLux) * (indDirectHoriz + calIrr.dhi) - indEffSvf * calIrr.dhi) /
      indDirectHoriz;

    const deconv = estimateTauBeamFromLightMeter(
      { time: calTime, openReading: openLux, underCanopyReading: underLux },
      { spot: PICTON_SPOT, date: calDate, mask: pureVegOff },
    );
    expect(deconv.method).toBe('clear-sky-deconvolved');
    expect(Math.abs(deconv.tauBeamEst - indDeconvTau)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(deconv.deltaVsDefault - (deconv.tauBeamEst - 0.4))).toBeLessThanOrEqual(0.002);

    // (f) Validation rejections
    expect(() =>
      estimateTauBeamFromLightMeter({ openReading: 0, underCanopyReading: 100 }),
    ).toThrow();
    expect(() =>
      estimateTauBeamFromLightMeter({ openReading: -10, underCanopyReading: 100 }),
    ).toThrow();
    expect(() =>
      estimateTauBeamFromLightMeter({ openReading: 1000, underCanopyReading: -1 }),
    ).toThrow();
    expect(() =>
      estimateTauBeamFromLightMeter({
        openReading: 1000,
        underCanopyReading: 500,
        ambientShadeReading: 1000,
      }),
    ).toThrow();
    expect(() =>
      estimateTauBeamFromLightMeter({
        openReading: 1000,
        underCanopyReading: 500,
        ambientShadeReading: -5,
      }),
    ).toThrow();
    expect(() =>
      estimateTauBeamFromLightMeter({
        time: '25:00',
        openReading: 1000,
        underCanopyReading: 500,
      }),
    ).toThrow();

    // (g) Jun 21 leaf-on forecast MUST have filteredArrive: null, filteredLeave: null, filteredHours: 0
    const pureVegOn: HorizonMask = { ...pureVegOff, leaf: 'on' };
    const jun21Rows = computeSevenDayForecast(PICTON_SPOT, pureVegOn, '2026-06-21', 1);
    expect(jun21Rows).toHaveLength(1);
    expect(jun21Rows[0]!.date).toBe('2026-06-21');
    expect(jun21Rows[0]!.filteredArrive).toBeNull();
    expect(jun21Rows[0]!.filteredLeave).toBeNull();
    expect(jun21Rows[0]!.filteredHours).toBe(0);
    expect(jun21Rows[0]!.clearEnergyRangeKWhM2[0]).toBe(jun21Rows[0]!.clearEnergyRangeKWhM2[1]);

    // (h) Offset placement computePointFromKnownOffset (Cartesian & Polar) round-trip <= 0.05 m
    const cartOffset = computePointFromKnownOffset(PICTON_SPOT.lat, PICTON_SPOT.lon, {
      mode: 'cartesian',
      eastM: 18.4,
      northM: -12.7,
    });
    expect(cartOffset.eastM).toBeCloseTo(18.4, 3);
    expect(cartOffset.northM).toBeCloseTo(-12.7, 3);
    const cartRt = independentLatLonToEnu(
      cartOffset.lat,
      cartOffset.lon,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    const cartErrM = Math.hypot(cartRt.eastM - 18.4, cartRt.northM - -12.7);
    expect(cartErrM).toBeLessThanOrEqual(0.05);

    const polarOffset = computePointFromKnownOffset(PICTON_SPOT.lat, PICTON_SPOT.lon, {
      mode: 'polar',
      distanceM: 25.0,
      bearingDeg: 215.5,
    });
    const expPolarEast = 25.0 * Math.sin(215.5 * D2R);
    const expPolarNorth = 25.0 * Math.cos(215.5 * D2R);
    expect(Math.abs(polarOffset.eastM - expPolarEast)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(polarOffset.northM - expPolarNorth)).toBeLessThanOrEqual(0.01);
    const polarRt = independentLatLonToEnu(
      polarOffset.lat,
      polarOffset.lon,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );
    const polarErrM = Math.hypot(polarRt.eastM - expPolarEast, polarRt.northM - expPolarNorth);
    expect(polarErrM).toBeLessThanOrEqual(0.05);

    // (i) Live footprint report audit (data/geodata/reports/sanity-summary.json & *.mask.json)
    const reportsDir = resolve(process.cwd(), 'data/geodata/reports');
    let liveFootprintSource = 'absent';
    if (existsSync(reportsDir)) {
      const spotsPath = resolve(process.cwd(), 'data/test-spots.json');
      const secretSubstrings: string[] = [];
      if (existsSync(spotsPath)) {
        const parsedSpots = JSON.parse(readFileSync(spotsPath, 'utf8')) as {
          spots?: Array<{
            lat: number;
            lon: number;
            originalLat?: number;
            originalLon?: number;
          }>;
        };
        for (const s of parsedSpots.spots ?? []) {
          for (const v of [s.lat, s.lon, s.originalLat, s.originalLon]) {
            if (typeof v !== 'number' || !Number.isFinite(v)) continue;
            secretSubstrings.push(v.toFixed(3), v.toFixed(4), v.toFixed(5));
          }
        }
      }

      const summaryPath = join(reportsDir, 'sanity-summary.json');
      expect(existsSync(summaryPath)).toBe(true);
      const summaryText = readFileSync(summaryPath, 'utf8');
      for (let i = 0; i < secretSubstrings.length; i++) {
        expect(summaryText.includes(secretSubstrings[i]!)).toBe(false);
      }

      const summaryRows = JSON.parse(summaryText) as Array<{
        spotId: string;
        buildingFootprints?: { source: string; count: number; bufferM: number };
        occluderCounts?: Record<'terrain' | 'vegetation' | 'structure' | 'unknown', number>;
        diagnosticOccluderCounts?: Record<'terrain' | 'vegetation' | 'structure' | 'unknown', number>;
        sevenDayForecast?: Array<{ date: string }>;
        summerSolsticeForecast?: Array<{
          date: string;
          filteredArrive: string | null;
          filteredLeave: string | null;
          filteredHours: number;
        }>;
      }>;
      expect(summaryRows.length).toBeGreaterThanOrEqual(2);

      for (const row of summaryRows) {
        expect(row.buildingFootprints?.source).toBe('nrcan-aeb');
        expect(row.buildingFootprints?.count).toBeGreaterThan(0);
        expect(row.buildingFootprints?.bufferM).toBe(1);
        expect(row.occluderCounts).toBeDefined();
        expect(row.diagnosticOccluderCounts).toBeDefined();
        expect(row.occluderCounts!.unknown).toBe(0);
        const sumAfter =
          row.occluderCounts!.terrain +
          row.occluderCounts!.vegetation +
          row.occluderCounts!.structure +
          row.occluderCounts!.unknown;
        const sumBefore =
          row.diagnosticOccluderCounts!.terrain +
          row.diagnosticOccluderCounts!.vegetation +
          row.diagnosticOccluderCounts!.structure +
          row.diagnosticOccluderCounts!.unknown;
        expect(sumAfter).toBe(360);
        expect(sumBefore).toBe(360);
        expect(row.sevenDayForecast).toHaveLength(7);
        expect(row.summerSolsticeForecast?.some((r) => r.date === '2026-06-21')).toBe(true);
        const sol = row.summerSolsticeForecast!.find((r) => r.date === '2026-06-21')!;
        expect(sol.filteredArrive).toBeNull();
        expect(sol.filteredLeave).toBeNull();
        expect(sol.filteredHours).toBe(0);

        const maskPath = join(reportsDir, `${row.spotId}.mask.json`);
        const maskText = readFileSync(maskPath, 'utf8');
        for (let i = 0; i < secretSubstrings.length; i++) {
          expect(maskText.includes(secretSubstrings[i]!)).toBe(false);
        }
        const maskJson = JSON.parse(maskText) as {
          assumptions?: { buildingFootprintsSource?: string };
          buildingFootprints?: { source: string; count: number; bufferM: number };
          occluderCounts?: Record<string, number>;
          diagnosticOccluderCounts?: Record<string, number>;
          sevenDayForecast?: unknown[];
          summerSolsticeForecast?: Array<{ date: string }>;
        };
        expect(maskJson.assumptions?.buildingFootprintsSource).toBe('nrcan-aeb');
        expect(maskJson.buildingFootprints?.source).toBe('nrcan-aeb');
        expect(maskJson.occluderCounts?.unknown).toBe(0);
        expect(maskJson.diagnosticOccluderCounts).toBeDefined();
        expect(maskJson.sevenDayForecast).toHaveLength(7);
        expect(maskJson.summerSolsticeForecast?.some((r) => r.date === '2026-06-21')).toBe(true);
        liveFootprintSource = maskJson.assumptions!.buildingFootprintsSource!;
      }
    }

    console.info(
      `[verify 3B.10 dec8-10+jun21+offset+tau] dec9=${pureRows[1]!.filteredArrive}–${pureRows[1]!.filteredLeave}(${pureRows[1]!.filteredHours}h) jun21Filtered=${jun21Rows[0]!.filteredHours}h cartErr=${cartErrM.toFixed(4)}m polarErr=${polarErrM.toFixed(4)}m diffSub=${diffSub.tauBeamEst.toFixed(4)} deconv=${deconv.tauBeamEst.toFixed(4)} liveFootprints=${liveFootprintSource}`,
    );
  });

  it('3B.11 solveTwoDistanceTrilateration: 3-4-5 & rotated triangles, tangent case, opposite sides, residual <= 0.02 m, & invalid rejections', () => {
    const anchorA = { lat: PICTON_SPOT.lat, lon: PICTON_SPOT.lon };

    // 1. 3-4-5 right triangle (30 m, 40 m, 50 m due East baseline)
    const bEast = independentEnuToLatLon(50.0, 0.0, anchorA.lat, anchorA.lon);
    const tri1 = solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 30.0, bEast.lat, bEast.lon, 40.0);
    expect(tri1.ok).toBe(true);
    if (!tri1.ok) throw new Error('expected ok');
    expect(tri1.tangent).toBe(false);
    expect(Math.abs(tri1.baselineM - 50.0)).toBeLessThanOrEqual(0.02);

    const b1Enu = independentLatLonToEnu(bEast.lat, bEast.lon, anchorA.lat, anchorA.lon);
    const left1 = tri1.candidates.find((c) => c.side === 'left')!;
    const right1 = tri1.candidates.find((c) => c.side === 'right')!;
    expect(left1).toBeDefined();
    expect(right1).toBeDefined();

    for (const [cand, expectedSign, distAExp, distBExp] of [
      [left1, 1, 30.0, 40.0],
      [right1, -1, 30.0, 40.0],
    ] as const) {
      const pA = independentLatLonToEnu(cand.lat, cand.lon, anchorA.lat, anchorA.lon);
      const pB = independentLatLonToEnu(cand.lat, cand.lon, bEast.lat, bEast.lon);
      const dA = Math.hypot(pA.eastM, pA.northM);
      const dB = Math.hypot(pB.eastM, pB.northM);
      expect(Math.abs(dA - distAExp)).toBeLessThanOrEqual(0.02);
      expect(Math.abs(dB - distBExp)).toBeLessThanOrEqual(0.02);
      expect(cand.residualM).toBeLessThanOrEqual(0.02);
      const cross = b1Enu.eastM * pA.northM - b1Enu.northM * pA.eastM;
      expect(Math.sign(cross)).toBe(expectedSign);
    }

    // 2. Rotated arbitrary baseline (eastM = 37.5, northM = -28.0, distA = 31.2, distB = 29.5)
    const bRot = independentEnuToLatLon(37.5, -28.0, anchorA.lat, anchorA.lon);
    const tri2 = solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 31.2, bRot.lat, bRot.lon, 29.5);
    expect(tri2.ok).toBe(true);
    if (!tri2.ok) throw new Error('expected ok');
    expect(tri2.tangent).toBe(false);
    const b2Enu = independentLatLonToEnu(bRot.lat, bRot.lon, anchorA.lat, anchorA.lon);
    const left2 = tri2.candidates.find((c) => c.side === 'left')!;
    const right2 = tri2.candidates.find((c) => c.side === 'right')!;
    let maxErrM = 0;
    for (const [cand, expectedSign] of [
      [left2, 1],
      [right2, -1],
    ] as const) {
      const pA = independentLatLonToEnu(cand.lat, cand.lon, anchorA.lat, anchorA.lon);
      const pB = independentLatLonToEnu(cand.lat, cand.lon, bRot.lat, bRot.lon);
      const errA = Math.abs(Math.hypot(pA.eastM, pA.northM) - 31.2);
      const errB = Math.abs(Math.hypot(pB.eastM, pB.northM) - 29.5);
      maxErrM = Math.max(maxErrM, errA, errB, cand.residualM);
      expect(errA).toBeLessThanOrEqual(0.02);
      expect(errB).toBeLessThanOrEqual(0.02);
      expect(cand.residualM).toBeLessThanOrEqual(0.02);
      const cross = b2Enu.eastM * pA.northM - b2Enu.northM * pA.eastM;
      expect(Math.sign(cross)).toBe(expectedSign);
    }

    // 3. Tangent case: distAM + distBM === D (15.0 + 25.0 === 40.0)
    const bTan = independentEnuToLatLon(24.0, 32.0, anchorA.lat, anchorA.lon); // hypot(24, 32) = 40.0
    const tanRes = solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 15.0, bTan.lat, bTan.lon, 25.0);
    expect(tanRes.ok).toBe(true);
    if (!tanRes.ok) throw new Error('expected ok');
    expect(tanRes.tangent).toBe(true);
    const tanA0 = independentLatLonToEnu(tanRes.candidates[0].lat, tanRes.candidates[0].lon, anchorA.lat, anchorA.lon);
    const tanA1 = independentLatLonToEnu(tanRes.candidates[1].lat, tanRes.candidates[1].lon, anchorA.lat, anchorA.lon);
    const tanSepM = Math.hypot(tanA0.eastM - tanA1.eastM, tanA0.northM - tanA1.northM);
    expect(tanSepM).toBeLessThanOrEqual(0.01);
    expect(tanRes.candidates[0].residualM).toBeLessThanOrEqual(0.02);
    expect(tanRes.candidates[1].residualM).toBeLessThanOrEqual(0.02);

    // 4. Invalid / non-intersecting cases
    expect(solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 10, bEast.lat, bEast.lon, 15).ok).toBe(false);
    expect(solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 100, bEast.lat, bEast.lon, 10).ok).toBe(false);
    expect(solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 10, anchorA.lat, anchorA.lon, 10).ok).toBe(false);
    expect(solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 0, bEast.lat, bEast.lon, 50).ok).toBe(false);
    expect(solveTwoDistanceTrilateration(anchorA.lat, anchorA.lon, 30, bEast.lat, bEast.lon, -5).ok).toBe(false);

    console.info(
      `[verify 3B.11 trilateration] tri1Base=${tri1.baselineM.toFixed(3)}m maxErr=${maxErrM.toFixed(5)}m tanSep=${tanSepM.toFixed(5)}m`,
    );
  });

  it('3B.12 computeLocalTerrainTilt building exclusion: unfiltered localTiltRaw biased (>8°), excluded localTilt recovers flat (<0.5°) with excludedBuildingCells > 0', () => {
    const baseElev = 80;
    // Flat bare terrain everywhere EXCEPT a steep elevated building pad 3.5 m south of spot
    // (inside footprint e in [-4, 4], n in [-7, -3.5], buffered +1 m out to n = -2.5 m inside 5 m tilt radius)
    const biasedDtm = makeEnuGrid(20, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= -4.5 && e <= 4.5 && n >= -7.5 && n <= -2.5) {
        return baseElev + 3.0;
      }
      return baseElev;
    });
    const padFootprint = makeEnuFootprintBox(
      'building-pad-south',
      -4,
      4,
      -7,
      -3.5,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
    );

    const rawDirect = computeLocalTerrainTilt(PICTON_SPOT, biasedDtm, 5);
    const exclDirect = computeLocalTerrainTilt(PICTON_SPOT, biasedDtm, 5, {
      buildingFootprints: [padFootprint],
      buildingBufferM: 1.0,
    });
    const analysis = analyzeSurface(PICTON_SPOT, biasedDtm, biasedDtm, {
      buildingFootprints: [padFootprint],
      buildingBufferM: 1.0,
    });

    expect(rawDirect.slopeDeg).toBeGreaterThan(8);
    expect(analysis.localTiltRaw).toBeDefined();
    expect(analysis.localTiltRaw!.slopeDeg).toBeCloseTo(rawDirect.slopeDeg, 4);

    expect(exclDirect.slopeDeg).toBeLessThan(0.5);
    expect(exclDirect.excludedBuildingCells).toBeGreaterThan(0);
    expect(analysis.localTilt.slopeDeg).toBeLessThan(0.5);
    expect(analysis.localTilt.excludedBuildingCells).toBeGreaterThan(0);
    expect(analysis.localTilt.sampleCount + analysis.localTilt.excludedBuildingCells!).toBe(
      analysis.localTiltRaw!.sampleCount,
    );

    console.info(
      `[verify 3B.12 tiltExclusion] rawSlope=${analysis.localTiltRaw!.slopeDeg.toFixed(2)}° exclSlope=${analysis.localTilt.slopeDeg.toFixed(2)}° excludedCells=${analysis.localTilt.excludedBuildingCells}`,
    );
  });

  it('3B.13 Live corridor reports audit: localTilt vs localTiltRaw, seasonalBenchmarks (Mar 20 leaf-off, Jun 21, Sep 22), & zero coord leaks', () => {
    const reportsDir = resolve(process.cwd(), 'data/geodata/reports');
    const spotsPath = resolve(process.cwd(), 'data/test-spots.json');
    if (!existsSync(reportsDir) || !existsSync(spotsPath)) {
      console.info('[verify 3B.13 liveBenchmarks] skipped (reports/spots absent)');
      return;
    }

    const parsedSpots = JSON.parse(readFileSync(spotsPath, 'utf8')) as {
      spots?: Array<{
        id: string;
        tz?: string;
        lat: number;
        lon: number;
        originalLat?: number;
        originalLon?: number;
      }>;
    };
    const spotsList = parsedSpots.spots ?? [];
    expect(spotsList.length).toBeGreaterThanOrEqual(2);
    const spotsById = new Map(spotsList.map((s) => [s.id, s]));

    const secretSubstrings: string[] = [];
    for (const s of spotsList) {
      for (const v of [s.lat, s.lon, s.originalLat, s.originalLon]) {
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        secretSubstrings.push(v.toFixed(3), v.toFixed(4), v.toFixed(5));
      }
    }

    const checkNoLeaks = (text: string, label: string) => {
      for (let i = 0; i < secretSubstrings.length; i++) {
        expect(text.includes(secretSubstrings[i]!), `leak in ${label} (#${i})`).toBe(false);
      }
      expect(/(?:^|[\s(,\[":])-7[678]\.\d{3,}/.test(text), `lon regex leak in ${label}`).toBe(
        false,
      );
    };

    const summaryText = readFileSync(join(reportsDir, 'sanity-summary.json'), 'utf8');
    const reportMdText = readFileSync(join(reportsDir, 'sanity-report.md'), 'utf8');
    checkNoLeaks(summaryText, 'sanity-summary.json');
    checkNoLeaks(reportMdText, 'sanity-report.md');

    expect(reportMdText).toContain('2026-03-20');
    expect(reportMdText).toContain('2026-06-21');
    expect(reportMdText).toContain('2026-09-22');
    expect(reportMdText).toContain('Local 5 m tilt (building-excluded):');
    expect(reportMdText).toContain('Raw unfiltered:');

    type BenchmarkRow = {
      label: string;
      leaf: 'on' | 'off';
      row: {
        date: string;
        predictedArrive: string | null;
        predictedLeave: string | null;
        filteredArrive: string | null;
        filteredLeave: string | null;
        filteredHours: number;
      };
    };

    const summaryRows = JSON.parse(summaryText) as Array<{
      spotId: string;
      localTilt?: { slopeDeg: number; excludedBuildingCells?: number };
      localTiltRaw?: { slopeDeg: number };
      seasonalBenchmarks?: BenchmarkRow[];
    }>;
    expect(summaryRows).toHaveLength(spotsList.length);

    const hhmmToMin = (t: string | null): number | null => {
      if (!t) return null;
      const [h, m] = t.split(':').map(Number);
      return h! * 60 + m!;
    };

    const benchmarkLogs: string[] = [];

    for (const sumRow of summaryRows) {
      expect(sumRow.localTilt).toBeDefined();
      expect(typeof sumRow.localTilt!.excludedBuildingCells).toBe('number');
      expect(sumRow.localTiltRaw).toBeDefined();
      expect(sumRow.seasonalBenchmarks).toBeDefined();
      expect(sumRow.seasonalBenchmarks!.map((b) => b.row.date).sort()).toEqual([
        '2026-03-20',
        '2026-06-21',
        '2026-09-22',
      ]);

      const maskText = readFileSync(join(reportsDir, `${sumRow.spotId}.mask.json`), 'utf8');
      checkNoLeaks(maskText, `${sumRow.spotId}.mask.json`);
      const maskJson = JSON.parse(maskText) as {
        spotId: string;
        tz: string;
        hEyeM: number;
        spotGroundElevM: number;
        localTilt?: { slopeDeg: number; excludedBuildingCells?: number };
        localTiltRaw?: { slopeDeg: number };
        leafOnMask: HorizonMask;
        leafOffMask: HorizonMask;
        seasonalBenchmarks?: BenchmarkRow[];
      };

      expect(maskJson.localTilt).toBeDefined();
      expect(typeof maskJson.localTilt!.excludedBuildingCells).toBe('number');
      expect(maskJson.localTiltRaw).toBeDefined();
      expect(maskJson.seasonalBenchmarks).toHaveLength(3);

      const spotMeta = spotsById.get(sumRow.spotId)!;
      const spotObj: Spot = {
        id: sumRow.spotId,
        lat: spotMeta.lat,
        lon: spotMeta.lon,
        elevM: maskJson.spotGroundElevM,
        tz: maskJson.tz,
        heightAboveGroundM: maskJson.hEyeM,
      };

      for (const bench of maskJson.seasonalBenchmarks!) {
        const rawMask = bench.row.date === '2026-03-20' ? maskJson.leafOffMask : maskJson.leafOnMask;
        expect(bench.leaf).toBe(bench.row.date === '2026-03-20' ? 'off' : 'on');
        const midVals = rawMask.lo.map((lo, idx) => 0.5 * (lo + rawMask.hi[idx]!));
        const midMask: HorizonMask = {
          ...rawMask,
          lo: midVals,
          hi: midVals.slice(),
        };

        const evalRes = evaluateDay(bench.row.date, spotObj, midMask);
        const expArrive = evalRes.intervals.length > 0 ? evalRes.intervals[0]!.start : null;
        const expLeave =
          evalRes.intervals.length > 0 ? evalRes.intervals[evalRes.intervals.length - 1]!.end : null;
        expect(bench.row.predictedArrive).toBe(expArrive);
        expect(bench.row.predictedLeave).toBe(expLeave);

        if (bench.row.date === '2026-03-20') {
          expect(bench.row.filteredArrive).not.toBeNull();
          expect(bench.row.filteredLeave).not.toBeNull();
          expect(bench.row.filteredHours).toBeGreaterThan(0);

          // Independent 1-minute NOAA verification for Mar 20 filtered arrive/leave
          const centerMs = Date.parse('2026-03-20T00:00:00Z');
          let filtCount = 0;
          let firstMin: number | null = null;
          let lastEndMin: number | null = null;
          for (let tMs = centerMs - 12 * 3600_000; tMs < centerMs + 36 * 3600_000; tMs += 60_000) {
            const local = getLocalParts(tMs, spotObj.tz);
            if (local.date !== '2026-03-20') continue;
            const pos = noaaSunPosition(new Date(tMs).toISOString(), spotObj.lat, spotObj.lon, spotObj.elevM ?? 0);
            if (pos.elDegApparent <= 0) continue;
            const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
            const mEl = midMask.lo[bin]!;
            const tEl = Math.max(0, midMask.terrainElDeg?.[bin] ?? 0);
            const isClear = pos.elDegApparent > mEl;
            const isFilt =
              midMask.occluder?.[bin] === 'vegetation' &&
              pos.elDegApparent > tEl &&
              pos.elDegApparent <= mEl;
            if (isFilt) filtCount++;
            if (isFilt || isClear) {
              if (firstMin === null) firstMin = local.minuteOfDay;
              lastEndMin = local.minuteOfDay + 1;
            }
          }
          expect(Math.abs(hhmmToMin(bench.row.filteredArrive)! - firstMin!)).toBeLessThanOrEqual(1);
          expect(Math.abs(hhmmToMin(bench.row.filteredLeave)! - lastEndMin!)).toBeLessThanOrEqual(1);
          expect(Math.abs(bench.row.filteredHours - filtCount / 60)).toBeLessThanOrEqual(0.04);
          benchmarkLogs.push(
            `${sumRow.spotId}:mar20Filt=${bench.row.filteredArrive}–${bench.row.filteredLeave}(${bench.row.filteredHours}h)`,
          );
        } else {
          expect(bench.row.filteredArrive).toBeNull();
          expect(bench.row.filteredLeave).toBeNull();
          expect(bench.row.filteredHours).toBe(0);
          benchmarkLogs.push(
            `${sumRow.spotId}:${bench.row.date.slice(5)}=${bench.row.predictedArrive ?? 'none'}–${bench.row.predictedLeave ?? 'none'}`,
          );
        }
      }
    }

    console.info(
      `[verify 3B.13 liveBenchmarks] spots=${summaryRows.length} Leaks=0 ${benchmarkLogs.join(' ')}`,
    );
  });
});
