// @vitest-environment jsdom
import { execSync } from 'node:child_process';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Observation,
  type OccluderKind,
  type Spot,
} from '../../contracts/types';
import pictonRef from '../../contracts/fixtures/picton_reference.json';
import { classifySunRange } from '../../src/engine/day';
import {
  effectiveSvf,
  evaluateDay,
  sunPosition,
  svf,
} from '../../src/engine';
import {
  computeSunLockOffsetDeg,
  processSkyScan,
  type SkyScanSample,
} from '../../src/intake';
import {
  SunResultCard,
  SunSpotFlow,
  applyObservationsToMask,
  buildSeasonViewModel,
  type LeafScheduleConfig,
  type ParsedLidarPrior,
} from '../../src/analysis';
import {
  analyzeSurface,
  computeSevenDayForecast,
  renderCanopyOverviewSvg,
  renderHorizonMaskSvg,
  type BareAllYearSectorTag,
  type BareAllYearZone,
  type BuildingFootprint,
  type SurfaceGrid,
} from '../../src/geodata';
import { independentIneichen, noaaSunPosition } from './independentSolar';

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;
const WGS84_A = 6_378_137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

const PICTON_SPOT: Spot = {
  id: 'picton-4a-verify',
  lat: pictonRef.site.lat,
  lon: pictonRef.site.lon,
  elevM: pictonRef.site.elevation_m,
  tz: pictonRef.site.tz,
  heightAboveGroundM: 0,
};

// ============================================================================
// Independent Reference Helpers (zero shared code with builder tests/helpers)
// ============================================================================

function getLocalParts(ms: number, tz: string): { date: string; hhmm: string; minuteOfDay: number } {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const map = new Map(fmt.formatToParts(ms).map((p) => [p.type, p.value]));
  const hh = Number(map.get('hour') === '24' ? '00' : map.get('hour')!);
  const mm = Number(map.get('minute')!);
  return {
    date: `${map.get('year')!}-${map.get('month')!}-${map.get('day')!}`,
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    minuteOfDay: hh * 60 + mm,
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

function independentEffectiveSvf4A(mask: HorizonMask, tauDiff = 0.5): number {
  let acc = 0;
  for (let b = 0; b < HORIZON_MASK_BINS; b++) {
    const mid = Math.max(0, 0.5 * (mask.lo[b]! + mask.hi[b]!));
    const cM = Math.cos(mid * D2R);
    const cM2 = cM * cM;
    const occ = mask.occluder?.[b];
    const transmits = occ === 'bare_all_year' || (occ === 'vegetation' && mask.leaf === 'off');
    if (transmits) {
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

function independentEvaluateDay4A(
  date: string,
  spot: Spot,
  mask: HorizonMask,
  opts?: { tauBeam?: number; tauDiffuse?: number },
): {
  directSunH: [number, number];
  clearEnergyKWhM2: number;
  peakWM2: number;
  dliMol: number;
  effSvf: number;
} {
  const tauBeam = opts?.tauBeam ?? 0.4;
  const tauDiffuse = opts?.tauDiffuse ?? 0.5;
  const effSvf = independentEffectiveSvf4A(mask, tauDiffuse);
  const centerMs = Date.parse(`${date}T00:00:00Z`);

  let litTrueMin = 0;
  let litPossibleMin = 0;
  let sumWM2 = 0;
  let peakWM2 = 0;

  for (let tMs = centerMs - 24 * 3600_000; tMs < centerMs + 36 * 3600_000; tMs += 60_000) {
    const local = getLocalParts(tMs, spot.tz);
    if (local.date !== date) continue;
    const iso = new Date(tMs).toISOString();
    const pos = noaaSunPosition(iso, spot.lat, spot.lon, spot.elevM ?? 0);
    if (pos.elDegApparent <= 0) continue;

    const bin = ((Math.round(pos.azDeg) % 360) + 360) % 360;
    const lo = mask.lo[bin]!;
    const hi = mask.hi[bin]!;
    const mid = 0.5 * (lo + hi);

    // Approved A1: directSunH receives ZERO partial credit from filtered bare-branch beam
    if (pos.elDegApparent > hi) {
      litTrueMin++;
      litPossibleMin++;
    } else if (pos.elDegApparent > lo) {
      litPossibleMin++;
    }

    const irr = independentIneichen(iso, spot.lat, spot.lon, spot.elevM ?? 0);
    const occ = mask.occluder?.[bin];
    const transmits = occ === 'bare_all_year' || (occ === 'vegetation' && mask.leaf === 'off');

    let beamTrans = 0;
    if (pos.elDegApparent > mid) {
      beamTrans = 1;
    } else if (transmits && pos.elDegApparent > Math.max(0, mask.terrainElDeg?.[bin] ?? 0)) {
      beamTrans = tauBeam;
    }

    const cosZ = Math.sin(pos.elDegApparent * D2R);
    const wM2 = beamTrans * irr.dni * cosZ + irr.dhi * effSvf;
    sumWM2 += wM2;
    if (wM2 > peakWM2) peakWM2 = wM2;
  }

  const clearEnergyKWhM2 = sumWM2 / 60_000;
  return {
    directSunH: [litTrueMin / 60, litPossibleMin / 60],
    clearEnergyKWhM2,
    peakWM2,
    dliMol: clearEnergyKWhM2 * 7.2,
    effSvf,
  };
}

function wrap360Ind(deg: number): number {
  const r = ((deg % 360) + 360) % 360;
  return r >= 360 ? 0 : r;
}

function wrapSigned180Ind(deg: number): number {
  const r = wrap360Ind(deg);
  return r > 180 ? r - 360 : r;
}

function makeEnuGrid(
  halfSpanM: number,
  cellSizeM: number,
  anchorLat: number,
  anchorLon: number,
  heightFn: (eastM: number, northM: number) => number,
  datasetId = 'ind-4a-1m',
): SurfaceGrid {
  const size = Math.round((2 * halfSpanM) / cellSizeM) + 1;
  const originXM = -halfSpanM;
  const originYM = halfSpanM;
  const data = new Float32Array(size * size);
  for (let row = 0; row < size; row++) {
    const northM = originYM - row * cellSizeM;
    for (let col = 0; col < size; col++) {
      const eastM = originXM + col * cellSizeM;
      data[row * size + col] = heightFn(eastM, northM);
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
  const x = x0 - sinLon * eastM - sinLat * cosLon * northM;
  const y = y0 + cosLon * eastM - sinLat * sinLon * northM;
  const z = z0 + cosLat * northM;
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

function makeEnuBoxRing(
  minEastM: number,
  maxEastM: number,
  minNorthM: number,
  maxNorthM: number,
  anchorLat: number,
  anchorLon: number,
): Array<{ lat: number; lon: number }> {
  const p0 = independentEnuToLatLon(minEastM, minNorthM, anchorLat, anchorLon);
  const p1 = independentEnuToLatLon(maxEastM, minNorthM, anchorLat, anchorLon);
  const p2 = independentEnuToLatLon(maxEastM, maxNorthM, anchorLat, anchorLon);
  const p3 = independentEnuToLatLon(minEastM, maxNorthM, anchorLat, anchorLon);
  return [p0, p1, p2, p3, p0];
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
// Phase 4A Independent Verification Suite
// ============================================================================

describe('Independent Verification — Phase 4A', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('4A.1 bare_all_year year-round physics: Jun 21 (leaf=on) & Dec 21 (leaf=off) effectiveSvf + 1-min irradiance, terrainElDeg gating, & zero directSunH partial credit (Approved A1)', () => {
    const mixedOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az >= 100 && az <= 170) return { lo: 50, hi: 50, occluder: 'bare_all_year', terrainElDeg: 8 };
      if (az >= 171 && az <= 220) return { lo: 50, hi: 50, occluder: 'vegetation', terrainElDeg: 8 };
      if (az >= 221 && az <= 270) return { lo: 40, hi: 40, occluder: 'structure', terrainElDeg: 4 };
      if (az >= 60 && az < 100) return { lo: 25, hi: 25, occluder: 'unknown', terrainElDeg: 6 };
      return { lo: 8, hi: 8, occluder: 'terrain', terrainElDeg: 8 };
    });
    const mixedOff: HorizonMask = { ...mixedOn, leaf: 'off' };

    expect(Math.abs(effectiveSvf(mixedOn) - independentEffectiveSvf4A(mixedOn, 0.5))).toBeLessThan(1e-12);
    expect(Math.abs(effectiveSvf(mixedOff) - independentEffectiveSvf4A(mixedOff, 0.5))).toBeLessThan(1e-12);
    expect(effectiveSvf(mixedOn)).toBeGreaterThan(svf(mixedOn)); // bare_all_year transmits diffuse in summer!
    expect(effectiveSvf(mixedOff)).toBeGreaterThan(effectiveSvf(mixedOn)); // vegetation joins in winter!

    // Full 50° sky over 8° terrain across all 5 occluder classes
    const makeUniform = (occ: OccluderKind, leaf: 'on' | 'off'): HorizonMask =>
      makeTypedHorizonMask(PICTON_SPOT.id, leaf, () => ({
        lo: 50,
        hi: 50,
        occluder: occ,
        terrainElDeg: 8,
      }));

    // Jun 21 (leaf === 'on')
    const junBare = evaluateDay('2026-06-21', PICTON_SPOT, makeUniform('bare_all_year', 'on'));
    const junVeg = evaluateDay('2026-06-21', PICTON_SPOT, makeUniform('vegetation', 'on'));
    const junStruct = evaluateDay('2026-06-21', PICTON_SPOT, makeUniform('structure', 'on'));
    const junTerr = evaluateDay('2026-06-21', PICTON_SPOT, makeUniform('terrain', 'on'));
    const junUnk = evaluateDay('2026-06-21', PICTON_SPOT, makeUniform('unknown', 'on'));

    // In leaf='on', vegetation stays 100% opaque (identical to structure/terrain/unknown)
    expect(junVeg).toEqual(junStruct);
    expect(junTerr).toEqual(junStruct);
    expect(junUnk).toEqual(junStruct);

    // bare_all_year transmits in Jun 21 (leaf='on') matching independent 1-min math within <= 2%
    const indJunBare = independentEvaluateDay4A('2026-06-21', PICTON_SPOT, makeUniform('bare_all_year', 'on'));
    const junEnergyErrPct =
      (Math.abs(junBare.energyKWhM2.clear - indJunBare.clearEnergyKWhM2) / indJunBare.clearEnergyKWhM2) * 100;
    const junPeakErrPct =
      (Math.abs(junBare.peakWM2 - indJunBare.peakWM2) / indJunBare.peakWM2) * 100;
    expect(junEnergyErrPct).toBeLessThanOrEqual(2);
    expect(junPeakErrPct).toBeLessThanOrEqual(2);
    expect(junBare.energyKWhM2.clear).toBeGreaterThan(junVeg.energyKWhM2.clear + 0.5);

    // Approved A1: Jun 21 under 72° bare_all_year -> 0 directSunH, empty intervals, category === 'shade',
    // zero partial credit from filtered beam despite substantial filtered DLI!
    const junCanopyBare = makeTypedHorizonMask(PICTON_SPOT.id, 'on', () => ({
      lo: 72,
      hi: 72,
      occluder: 'bare_all_year',
      terrainElDeg: 8,
    }));
    const junCanopyRes = evaluateDay('2026-06-21', PICTON_SPOT, junCanopyBare);
    expect(junCanopyRes.directSunH).toEqual([0, 0]);
    expect(junCanopyRes.intervals).toEqual([]);
    expect(junCanopyRes.category).toBe('shade');
    expect(classifySunRange(junCanopyRes.directSunH)).toBe('shade');
    expect(junCanopyRes.dliMol ?? 0).toBeGreaterThan(10);

    // Partial clear window (az 150..210 at 50°) + bare_all_year flanks (72°): directSunH identical to 'structure'
    const partialBare = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 150 && az <= 210
        ? { lo: 50, hi: 50, occluder: 'terrain', terrainElDeg: 8 }
        : { lo: 72, hi: 72, occluder: 'bare_all_year', terrainElDeg: 8 },
    );
    const partialStruct = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) =>
      az >= 150 && az <= 210
        ? { lo: 50, hi: 50, occluder: 'terrain', terrainElDeg: 8 }
        : { lo: 72, hi: 72, occluder: 'structure', terrainElDeg: 8 },
    );
    const resPartialBare = evaluateDay('2026-06-21', PICTON_SPOT, partialBare);
    const resPartialStruct = evaluateDay('2026-06-21', PICTON_SPOT, partialStruct);
    expect(resPartialBare.directSunH).toEqual(resPartialStruct.directSunH);
    expect(resPartialBare.intervals).toEqual(resPartialStruct.intervals);
    expect(resPartialBare.category).toBe(resPartialStruct.category);
    expect(resPartialBare.energyKWhM2.clear).toBeGreaterThan(resPartialStruct.energyKWhM2.clear);

    // Dec 21 (leaf === 'off'): bare_all_year === vegetation, both exceed opaque classes
    const decBare = evaluateDay('2026-12-21', PICTON_SPOT, makeUniform('bare_all_year', 'off'));
    const decVeg = evaluateDay('2026-12-21', PICTON_SPOT, makeUniform('vegetation', 'off'));
    const decStruct = evaluateDay('2026-12-21', PICTON_SPOT, makeUniform('structure', 'off'));
    expect(decBare).toEqual(decVeg);
    expect(decBare.directSunH).toEqual([0, 0]);
    expect(decBare.category).toBe('shade');

    const indDecBare = independentEvaluateDay4A('2026-12-21', PICTON_SPOT, makeUniform('bare_all_year', 'off'));
    const decEnergyErrPct =
      (Math.abs(decBare.energyKWhM2.clear - indDecBare.clearEnergyKWhM2) / indDecBare.clearEnergyKWhM2) * 100;
    expect(decEnergyErrPct).toBeLessThanOrEqual(2);
    expect(decBare.energyKWhM2.clear).toBeGreaterThan(decStruct.energyKWhM2.clear);

    // TerrainElDeg gating in Jun 21 (05:45 EDT el < 8° vs 12:00 EDT el > 8°) and Dec 21 (08:15/15:35 EST < 8° vs 15:30 EST > 8°)
    const junBareMask = makeUniform('bare_all_year', 'on');
    const effSvfJunBare = independentEffectiveSvf4A(junBareMask, 0.5);
    const at0545 = sunPosition('2026-06-21T05:45:00-04:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(at0545.elDegApparent).toBeLessThan(8);
    const irr0545 = independentIneichen('2026-06-21T05:45:00-04:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(junBare.series.find((s) => s.t === '05:45')!.wM2).toBeCloseTo(irr0545.dhi * effSvfJunBare, 0);

    const effSvfDecBare = independentEffectiveSvf4A(makeUniform('bare_all_year', 'off'), 0.5);
    const irr1535 = independentIneichen('2026-12-21T15:35:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const irr1530 = independentIneichen('2026-12-21T15:30:00-05:00', PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(decBare.series.find((s) => s.t === '15:35')!.wM2).toBeCloseTo(irr1535.dhi * effSvfDecBare, 0);
    expect(decBare.series.find((s) => s.t === '15:30')!.wM2).toBeGreaterThan(irr1530.dhi * effSvfDecBare + 15);

    console.info(
      `[verify 4A.1 bare_all_year] junBareClear=${junBare.energyKWhM2.clear.toFixed(2)}(err=${junEnergyErrPct.toFixed(2)}%) junVegClear=${junVeg.energyKWhM2.clear.toFixed(2)} decBareClear=${decBare.energyKWhM2.clear.toFixed(2)}(err=${decEnergyErrPct.toFixed(2)}%) junCanopySunH=${junCanopyRes.directSunH.join('-')}h`,
    );
  });

  it('4A.2 Tier C sky-scan: <= 2.0° RMSE w/ +-2.5° jitter, <=10° interp vs >10° gap, 355->5° wrap, -12° decl, Sun Lock < 0.1°, +-30° nudge, full-circle [0,359] safety, & Observation[] contracts', () => {
    const truthEl = (az: number): number => {
      const a = wrap360Ind(az);
      if (a >= 350 || a <= 15) return 28; // wrap-around bare_all_year dead-ash stand
      if (a >= 160 && a <= 200) return 45; // steep south structure
      if (a >= 90 && a < 160) return 22;
      if (a > 200 && a <= 260) return 22;
      return 12;
    };

    // Deterministic PRNG (xorshift32) producing +/-2.5° pitch jitter across sweep
    let rng = 0x13579bdf;
    const nextJitter = () => {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      return (((rng >>> 0) / 0xffffffff) * 2 - 1) * 2.5;
    };

    // Sweep samples with +12° magnetic offset (so default -12° PEC declination recovers true azimuth!),
    // leaving small <= 10° gap at az 110..117 (8° gap) and large > 10° unmeasured gap at az 270..289 (20° gap).
    const samples: SkyScanSample[] = [];
    for (let az = 0; az < 360; az++) {
      if (az >= 110 && az <= 117) continue; // 8-bin gap <= 10° -> must interpolate
      if (az >= 270 && az <= 289) continue; // 20-bin gap > 10° -> must remain null!
      for (let k = 0; k < 3; k++) {
        samples.push({
          headingDeg: wrap360Ind(az + 12),
          pitchDeg: truthEl(az) + nextJitter(),
          timestampMs: 1_782_000_000_000 + az * 100 + k * 25,
        });
      }
    }

    const scanRes = processSkyScan({
      spotId: PICTON_SPOT.id,
      captureUtc: '2026-06-21T16:00:00Z',
      tz: PICTON_SPOT.tz,
      samples,
      spanTags: [
        { startAzDeg: 350, endAzDeg: 15, occluder: 'bare_all_year' },
        { startAzDeg: 160, endAzDeg: 200, occluder: 'structure' },
        { startAzDeg: 90, endAzDeg: 159, occluder: 'vegetation' },
        { startAzDeg: 201, endAzDeg: 260, occluder: 'vegetation' },
      ],
    });

    expect(scanRes.scanMethod).toBe('sweep');
    expect(scanRes.compassMethod).toBe('magnetic');
    expect(scanRes.effectiveOffsetDeg).toBe(-12);
    expect(scanRes.leaf).toBe('on');

    // Verify <= 10° gap populated & > 10° gap unmeasured
    for (let az = 110; az <= 117; az++) {
      expect(scanRes.bins[az]!.elDeg).not.toBeNull();
      expect(scanRes.bins[az]!.interpolated).toBe(true);
    }
    for (let az = 270; az <= 289; az++) {
      expect(scanRes.bins[az]!.elDeg).toBeNull();
      expect(scanRes.bins[az]!.interpolated).toBe(false);
    }

    // Verify wrap-around span tag (350..15) applied ONLY to 350..359, 0..15
    for (let az = 0; az < HORIZON_MASK_BINS; az++) {
      if (az >= 350 || az <= 15) {
        expect(scanRes.bins[az]!.occluder).toBe('bare_all_year');
        if (az >= 355 || az <= 5) {
          expect(Math.abs(scanRes.bins[az]!.elDeg! - 28)).toBeLessThanOrEqual(2.0);
        }
      } else {
        expect(scanRes.bins[az]!.occluder).not.toBe('bare_all_year');
      }
    }

    // RMSE across measured/interpolated plateau bins (excluding >10° gap & ±2° around sharp vertical steps)
    const sqErrors: number[] = [];
    const stepCenters = [15, 90, 160, 200, 260, 350];
    for (let az = 0; az < HORIZON_MASK_BINS; az++) {
      const el = scanRes.bins[az]!.elDeg;
      if (el === null) continue;
      const nearStep = stepCenters.some(
        (sc) => Math.min(Math.abs(az - sc), 360 - Math.abs(az - sc)) <= 2,
      );
      if (nearStep) continue;
      const err = el - truthEl(az);
      sqErrors.push(err * err);
    }
    const rmse = Math.sqrt(sqErrors.reduce((a, b) => a + b, 0) / sqErrors.length);
    expect(rmse).toBeLessThanOrEqual(2.0);

    // Observation[] contract compliance
    expect(scanRes.observations.length).toBeGreaterThan(0);
    for (const obs of scanRes.observations) {
      expect(obs.kind).toBe('skyScan');
      expect(obs.maskElHalfWidthDeg).toBe(2.0);
      expect(obs.confidence).toBeGreaterThanOrEqual(0.8);
      expect(obs.source.scanMethod).toBe('sweep');
      expect(obs.source.compassMethod).toBe('magnetic');
      expect(obs.azRangeDeg).toBeDefined();
    }

    // 1-tap Sun Lock calibration vs independent NOAA
    for (const tapUtc of ['2026-06-21T16:30:00Z', '2026-12-21T17:00:00Z'] as const) {
      const noaa = noaaSunPosition(tapUtc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM ?? 0);
      const observedHeading = wrap360Ind(noaa.azDeg + 14.5);
      const lock = computeSunLockOffsetDeg({
        observedSunHeadingDeg: observedHeading,
        tapUtc,
        lat: PICTON_SPOT.lat,
        lon: PICTON_SPOT.lon,
        elevM: PICTON_SPOT.elevM,
      });
      expect(Math.abs(lock.trueSunAzDeg - noaa.azDeg)).toBeLessThan(0.1);
      const expectedOffset = wrapSigned180Ind(noaa.azDeg - observedHeading);
      expect(Math.abs(lock.offsetDeg - expectedOffset)).toBeLessThan(0.1);
    }

    // +-30° heading nudge (plus clamp at +-30° when +-45° passed)
    const nudgePlus = processSkyScan({
      spotId: PICTON_SPOT.id,
      captureUtc: '2026-06-21T16:00:00Z',
      samples: [{ headingDeg: 180, pitchDeg: 25, timestampMs: 1 }],
      declinationDeg: 0,
      headingNudgeDeg: 30,
    });
    expect(nudgePlus.effectiveOffsetDeg).toBe(30);
    expect(nudgePlus.bins[210]!.elDeg).toBe(25);

    const nudgeClamped = processSkyScan({
      spotId: PICTON_SPOT.id,
      captureUtc: '2026-06-21T16:00:00Z',
      samples: [{ headingDeg: 180, pitchDeg: 25, timestampMs: 1 }],
      declinationDeg: 0,
      headingNudgeDeg: -45,
    });
    expect(nudgeClamped.effectiveOffsetDeg).toBe(-30);
    expect(nudgeClamped.bins[150]!.elDeg).toBe(25);

    // Full-circle [0, 359] safety: constant elevation across all 360 bins must NOT collapse to 1 bin!
    const fullCircleSamples: SkyScanSample[] = Array.from({ length: 360 }, (_, az) => ({
      headingDeg: az,
      pitchDeg: 18,
      timestampMs: 1_782_000_000_000 + az * 10,
    }));
    const fullCircleRes = processSkyScan({
      spotId: PICTON_SPOT.id,
      captureUtc: '2026-06-21T16:00:00Z',
      samples: fullCircleSamples,
      declinationDeg: 0,
      spanTags: [{ startAzDeg: 0, endAzDeg: 359, occluder: 'bare_all_year' }],
    });
    expect(fullCircleRes.totalMeasuredBins).toBe(360);
    const fullApplied = applyObservationsToMask(PICTON_SPOT.id, fullCircleRes.observations);
    expect(fullApplied.provenance.skyScanBins).toBe(360);
    expect(fullApplied.leafOnMask.lo.every((v) => v === 16)).toBe(true);
    expect(fullApplied.leafOnMask.hi.every((v) => v === 20)).toBe(true);
    expect(fullApplied.leafOnMask.occluder?.every((o) => o === 'bare_all_year')).toBe(true);

    console.info(
      `[verify 4A.2 skyScan] rmse=${rmse.toFixed(3)}° obs=${scanRes.observations.length} fullCircleSkyScanBins=${fullApplied.provenance.skyScanBins}`,
    );
  });

  it('4A.3 Unconditional skyScan override across overlapping & disjoint intervals on both masks + structure-only alignment check', () => {
    const priorOn = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az >= 150 && az <= 170) return { lo: 20, hi: 24, occluder: 'structure', terrainElDeg: 4 };
      if (az >= 180 && az <= 210) return { lo: 25, hi: 30, occluder: 'vegetation', terrainElDeg: 5 };
      return { lo: 8, hi: 10, occluder: 'terrain', terrainElDeg: 8 };
    });
    const priorOff: HorizonMask = { ...priorOn, leaf: 'off' };

    // Overlapping skyScan on 150..170 (el=22 -> [20, 24] overlapping lidar [20, 24], changes occluder structure -> bare_all_year)
    // AND Disjoint skyScan on 180..210 (el=45 -> [43, 47] disjoint from lidar [25, 30], changes occluder vegetation -> structure)
    const skyObs: Observation[] = [
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T16:00:00Z',
        sunAzDeg: 160,
        sunElDeg: 22,
        kind: 'skyScan',
        maskElDeg: 22,
        maskElHalfWidthDeg: 2,
        azRangeDeg: [150, 170],
        confidence: 0.9,
        leaf: 'on',
        occluder: 'bare_all_year',
        source: { scanMethod: 'sweep', compassMethod: 'sun-lock' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T16:00:00Z',
        sunAzDeg: 195,
        sunElDeg: 45,
        kind: 'skyScan',
        maskElDeg: 45,
        maskElHalfWidthDeg: 2,
        azRangeDeg: [180, 210],
        confidence: 0.9,
        leaf: 'on',
        occluder: 'structure',
        source: { scanMethod: 'sweep', compassMethod: 'sun-lock' },
      },
    ];

    const fused = applyObservationsToMask(PICTON_SPOT.id, skyObs, {
      lidarPrior: { leafOnMask: priorOn, leafOffMask: priorOff, datasetLabel: 'HRDEM-2022' },
    });

    // Overlapping 150..170: replaced on BOTH leafOnMask and leafOffMask with provenance 'skyscan'
    for (let b = 150; b <= 170; b++) {
      expect(fused.leafOnMask.lo[b]).toBe(20);
      expect(fused.leafOnMask.hi[b]).toBe(24);
      expect(fused.leafOffMask.lo[b]).toBe(20);
      expect(fused.leafOffMask.hi[b]).toBe(24);
      expect(fused.leafOnMask.occluder?.[b]).toBe('bare_all_year');
      expect(fused.leafOffMask.occluder?.[b]).toBe('bare_all_year');
      expect(fused.provenance.on[b]).toBe('skyscan');
      expect(fused.provenance.off[b]).toBe('skyscan');
    }

    // Disjoint 180..210: replaced on BOTH leafOnMask and leafOffMask with provenance 'skyscan'
    for (let b = 180; b <= 210; b++) {
      expect(fused.leafOnMask.lo[b]).toBe(43);
      expect(fused.leafOnMask.hi[b]).toBe(47);
      expect(fused.leafOffMask.lo[b]).toBe(43);
      expect(fused.leafOffMask.hi[b]).toBe(47);
      expect(fused.leafOnMask.occluder?.[b]).toBe('structure');
      expect(fused.leafOffMask.occluder?.[b]).toBe('structure');
      expect(fused.provenance.on[b]).toBe('skyscan');
      expect(fused.provenance.off[b]).toBe('skyscan');
    }

    // Untouched lidar bin 100 remains 'lidar'
    expect(fused.provenance.on[100]).toBe('lidar');
    expect(fused.provenance.skyScanBins).toBe(21 + 31);
    expect(fused.provenance.lidarOnlyBins).toBe(360 - (21 + 31));
    expect(fused.provenance.onCounts.skyScanBins).toBe(52);
    expect(fused.provenance.offCounts.skyScanBins).toBe(52);

    // Structure-only alignment check:
    // Case A: > 5.0° disagreement on lidar 'structure' bins -> needsAlignmentCheck === true
    const structDisagreeHigh = applyObservationsToMask(
      PICTON_SPOT.id,
      [
        {
          spotId: PICTON_SPOT.id,
          utc: '2026-06-21T16:00:00Z',
          sunAzDeg: 160,
          sunElDeg: 28.5,
          kind: 'skyScan',
          maskElDeg: 28.5, // lidar mid is 22° -> diff 6.5° > 5.0°
          maskElHalfWidthDeg: 2,
          azRangeDeg: [155, 165],
          confidence: 0.85,
          leaf: 'on',
          occluder: 'structure',
          source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
        },
      ],
      { lidarPrior: { leafOnMask: priorOn, leafOffMask: priorOff } },
    );
    expect(structDisagreeHigh.structureAlignmentCheck?.needsAlignmentCheck).toBe(true);
    expect(structDisagreeHigh.structureAlignmentCheck?.comparedBins).toBe(11);
    expect(structDisagreeHigh.structureAlignmentCheck?.maxAbsDiffDeg).toBeCloseTo(6.5, 4);

    // Case B: <= 5.0° disagreement on lidar 'structure' bins -> needsAlignmentCheck === false
    const structDisagreeOk = applyObservationsToMask(
      PICTON_SPOT.id,
      [
        {
          spotId: PICTON_SPOT.id,
          utc: '2026-06-21T16:00:00Z',
          sunAzDeg: 160,
          sunElDeg: 27.0,
          kind: 'skyScan',
          maskElDeg: 27.0, // lidar mid is 22° -> diff 5.0° <= 5.0°
          maskElHalfWidthDeg: 2,
          azRangeDeg: [155, 165],
          confidence: 0.85,
          leaf: 'on',
          occluder: 'structure',
          source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
        },
      ],
      { lidarPrior: { leafOnMask: priorOn, leafOffMask: priorOff } },
    );
    expect(structDisagreeOk.structureAlignmentCheck?.needsAlignmentCheck).toBe(false);
    expect(structDisagreeOk.structureAlignmentCheck?.maxAbsDiffDeg).toBeCloseTo(5.0, 4);

    // Case C: 30° disagreement on lidar 'vegetation' bins -> needsAlignmentCheck === false
    const vegDisagree30 = applyObservationsToMask(
      PICTON_SPOT.id,
      [
        {
          spotId: PICTON_SPOT.id,
          utc: '2026-06-21T16:00:00Z',
          sunAzDeg: 195,
          sunElDeg: 57.5,
          kind: 'skyScan',
          maskElDeg: 57.5, // lidar vegetation mid is 27.5° -> diff 30.0°, NEVER triggers alignment check!
          maskElHalfWidthDeg: 2,
          azRangeDeg: [180, 210],
          confidence: 0.9,
          leaf: 'on',
          occluder: 'vegetation',
          source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
        },
      ],
      { lidarPrior: { leafOnMask: priorOn, leafOffMask: priorOff } },
    );
    expect(vegDisagree30.structureAlignmentCheck?.needsAlignmentCheck).toBe(false);
    expect(vegDisagree30.structureAlignmentCheck?.comparedBins).toBe(0);

    console.info(
      `[verify 4A.3 override+align] skyScanBins=${fused.provenance.skyScanBins} structDiff6.5=${structDisagreeHigh.structureAlignmentCheck?.needsAlignmentCheck} structDiff5.0=${structDisagreeOk.structureAlignmentCheck?.needsAlignmentCheck} vegDiff30=${vegDisagree30.structureAlignmentCheck?.needsAlignmentCheck}`,
    );
  });

  it('4A.4 Borderline verdicts (6h / 3h / >2h), summer bare_all_year chart band, 2022 survey notice, & zero jargon outside <details>', () => {
    // 1a. Borderline: full sun / part sun (season directSunH straddles 6 h with <= 2 h span)
    // Open east/morning + narrow south window with small uncertain edge so May-Sep spans ~5.5–6.5 h
    const borderline6Mask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az >= 120 && az <= 135) return { lo: 30, hi: 65, occluder: 'vegetation', terrainElDeg: 0 };
      if (az > 135 && az <= 265) return { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 };
      return { lo: 85, hi: 85, occluder: 'structure', terrainElDeg: 0 };
    });
    const vmBorder6 = buildSeasonViewModel(PICTON_SPOT, borderline6Mask, borderline6Mask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(vmBorder6.season.directSunH[0]).toBeGreaterThanOrEqual(3);
    expect(vmBorder6.season.directSunH[0]).toBeLessThan(6);
    expect(vmBorder6.season.directSunH[1]).toBeGreaterThanOrEqual(6);
    expect(vmBorder6.isSeasonTooUncertain).toBe(false);
    expect(vmBorder6.plantAnswerTitle).toBe('Borderline: full sun / part sun');
    const cardB6 = renderResultCard(vmBorder6, '2026-06-21');
    expect(cardB6.container.textContent).toContain('Borderline: full sun / part sun');
    cardB6.unmount();

    // 1b. Borderline: part sun / shade (season directSunH straddles 3 h with <= 2 h span)
    const borderline3Mask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az >= 145 && az <= 164) return { lo: 30, hi: 75, occluder: 'vegetation', terrainElDeg: 0 };
      if (az >= 165 && az <= 212) return { lo: 0, hi: 0, occluder: 'terrain', terrainElDeg: 0 };
      return { lo: 85, hi: 85, occluder: 'structure', terrainElDeg: 0 };
    });
    const vmBorder3 = buildSeasonViewModel(PICTON_SPOT, borderline3Mask, borderline3Mask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(vmBorder3.season.directSunH[0]).toBeLessThan(3);
    expect(vmBorder3.season.directSunH[1]).toBeGreaterThanOrEqual(3);
    expect(vmBorder3.season.directSunH[1]).toBeLessThan(6);
    expect(vmBorder3.isSeasonTooUncertain).toBe(false);
    expect(vmBorder3.plantAnswerTitle).toBe('Borderline: part sun / shade');
    const cardB3 = renderResultCard(vmBorder3, '2026-06-21');
    expect(cardB3.container.textContent).toContain('Borderline: part sun / shade');
    cardB3.unmount();

    // 1c. Wide > 2 h uncertainty preserves "Not enough photos yet: between ..."
    const wideEmptyMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', () => ({
      lo: 0,
      hi: 90,
      occluder: 'unknown',
      terrainElDeg: 0,
    }));
    const vmWide = buildSeasonViewModel(PICTON_SPOT, wideEmptyMask, wideEmptyMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(vmWide.isSeasonTooUncertain).toBe(true);
    expect(vmWide.plantAnswerTitle).toMatch(/^Not enough photos yet: between /);

    // 2. Summer Jun 21 (leaf='on') 'bare_all_year' renders Filtered band, dual curves, 0.000 px overlap, & summer DLI/energy range
    const summerBareMask = makeTypedHorizonMask(PICTON_SPOT.id, 'on', (az) => {
      if (az >= 120 && az <= 174) return { lo: 72, hi: 72, occluder: 'bare_all_year', terrainElDeg: 8 };
      if (az >= 175 && az <= 190) return { lo: 35, hi: 72, occluder: 'unknown', terrainElDeg: 8 };
      if (az >= 191 && az <= 240) return { lo: 72, hi: 72, occluder: 'bare_all_year', terrainElDeg: 8 };
      return { lo: 72, hi: 72, occluder: 'bare_all_year', terrainElDeg: 8 };
    });
    const vmJunBare = buildSeasonViewModel(
      PICTON_SPOT,
      summerBareMask,
      { ...summerBareMask, leaf: 'off' },
      { year: 2026, representativeDate: '2026-06-21', currentDate: '2026-06-21' },
    );
    expect(vmJunBare.hasLeafOffVegetationRange).toBe(true);
    expect(vmJunBare.dayMax.energyKWhM2.clear).toBeGreaterThan(vmJunBare.dayMin.energyKWhM2.clear);
    expect(vmJunBare.dayMax.dliMol ?? 0).toBeGreaterThan(vmJunBare.dayMin.dliMol ?? 0);

    const junCard = renderResultCard(vmJunBare, '2026-06-21');
    const filteredBands = Array.from(
      junCard.container.querySelectorAll<SVGRectElement>('rect[data-band-kind="filtered"]'),
    ).map((el) => ({
      start: Number(el.getAttribute('data-x-start')),
      end: Number(el.getAttribute('data-x-end')),
    }));
    const uncertainBands = Array.from(
      junCard.container.querySelectorAll<SVGRectElement>('rect[data-band-kind="uncertain"]'),
    ).map((el) => ({
      start: Number(el.getAttribute('data-x-start')),
      end: Number(el.getAttribute('data-x-end')),
    }));
    let maxOv = 0;
    for (const f of filteredBands) {
      for (const u of uncertainBands) {
        maxOv = Math.max(maxOv, Math.max(0, Math.min(f.end, u.end) - Math.max(f.start, u.start)));
      }
    }
    expect(filteredBands.length).toBeGreaterThanOrEqual(2);
    expect(uncertainBands.length).toBeGreaterThanOrEqual(1);
    expect(maxOv).toBe(0);
    expect(
      junCard.container.querySelectorAll('path[data-segment-kind="filtered-high"]').length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      junCard.container.querySelectorAll('path[data-segment-kind="filtered-low"]').length,
    ).toBeGreaterThanOrEqual(2);
    expect(junCard.container.querySelector('.analysis-chart-legend')?.textContent).toContain(
      'Filtered (bare branches)',
    );
    expect(junCard.container.textContent).toContain('Clear day (min–max range)');
    junCard.unmount();

    // 3. Plain-language 2022 aerial survey notice & clearing after skyScan + zero jargon outside <details>
    const lidarOnlyPrior = makeTypedHorizonMask(PICTON_SPOT.id, 'on', () => ({
      lo: 20,
      hi: 22,
      occluder: 'vegetation',
      terrainElDeg: 6,
    }));
    const lidarFused = applyObservationsToMask(PICTON_SPOT.id, [], {
      lidarPrior: {
        leafOnMask: lidarOnlyPrior,
        leafOffMask: { ...lidarOnlyPrior, leaf: 'off' },
        datasetLabel: 'HRDEM-2022',
      },
    });
    const vmSurvey = buildSeasonViewModel(PICTON_SPOT, lidarFused.leafOnMask, lidarFused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
      provenance: lidarFused.provenance,
    });
    expect(vmSurvey.uses2022SurveyOnSunPath).toBe(true);
    expect(vmSurvey.surveyNoticeText).toContain('2022 aerial survey');

    const surveyCard = renderResultCard(vmSurvey, '2026-06-21');
    const surveyMain = surveyCard.container.cloneNode(true) as HTMLElement;
    surveyMain.querySelector('details.analysis-details')?.remove();
    const surveyMainText = surveyMain.textContent ?? '';
    expect(surveyMainText).toContain('2022 aerial survey');
    expect(surveyMainText).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI|HRDEM|DSM|DTM|EPSG|lidar)\b/i,
    );
    surveyCard.unmount();

    // Apply skyScan covering full sun path -> notice clears completely
    const fullScanObs = processSkyScan({
      spotId: PICTON_SPOT.id,
      captureUtc: '2026-06-21T16:00:00Z',
      samples: Array.from({ length: 360 }, (_, az) => ({
        headingDeg: az,
        pitchDeg: 20,
        timestampMs: 1_782_000_000_000 + az * 10,
      })),
      declinationDeg: 0,
      spanTags: [{ startAzDeg: 0, endAzDeg: 359, occluder: 'vegetation' }],
    }).observations;
    const scannedFused = applyObservationsToMask(PICTON_SPOT.id, fullScanObs, {
      lidarPrior: {
        leafOnMask: lidarOnlyPrior,
        leafOffMask: { ...lidarOnlyPrior, leaf: 'off' },
        datasetLabel: 'HRDEM-2022',
      },
    });
    const vmCleared = buildSeasonViewModel(
      PICTON_SPOT,
      scannedFused.leafOnMask,
      scannedFused.leafOffMask,
      {
        year: 2026,
        representativeDate: '2026-06-21',
        currentDate: '2026-06-21',
        provenance: scannedFused.provenance,
      },
    );
    expect(vmCleared.uses2022SurveyOnSunPath).toBe(false);
    expect(vmCleared.surveyNoticeText).toBeUndefined();

    const clearedCard = renderResultCard(vmCleared, '2026-06-21');
    const clearedMain = clearedCard.container.cloneNode(true) as HTMLElement;
    clearedMain.querySelector('details.analysis-details')?.remove();
    expect(clearedMain.textContent ?? '').not.toContain('2022 aerial survey');
    expect(clearedMain.textContent ?? '').not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI|HRDEM|DSM|DTM|EPSG|lidar)\b/i,
    );
    clearedCard.unmount();

    // Also render SunSpotFlow Screen 1 + Result Card via initialLidarPrior and check zero jargon outside <details>
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    const flowRootEl = document.createElement('div');
    document.body.appendChild(flowRootEl);
    const flowRoot = createRoot(flowRootEl);
    const parsedPrior: ParsedLidarPrior = {
      spotId: PICTON_SPOT.id,
      tz: PICTON_SPOT.tz,
      leafOnMask: lidarOnlyPrior,
      leafOffMask: { ...lidarOnlyPrior, leaf: 'off' },
      datasetLabel: 'HRDEM-2022',
    };
    act(() => {
      flowRoot.render(
        createElement(SunSpotFlow, {
          initialSpot: { lat: PICTON_SPOT.lat, lon: PICTON_SPOT.lon, tz: PICTON_SPOT.tz },
          initialLidarPrior: parsedPrior,
        }),
      );
    });
    const flowClone = flowRootEl.cloneNode(true) as HTMLElement;
    flowClone.querySelector('details.analysis-details')?.remove();
    const flowText = flowClone.textContent ?? '';
    expect(flowText).toContain('Scan skyline (here now)');
    expect(flowText).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI|HRDEM|DSM|DTM|EPSG|lidar)\b/i,
    );
    act(() => {
      flowRoot.unmount();
    });

    console.info(
      `[verify 4A.4 verdicts+summer+notice] b6=[${vmBorder6.season.directSunH.map((n) => n.toFixed(2)).join(',')}]h b3=[${vmBorder3.season.directSunH.map((n) => n.toFixed(2)).join(',')}]h junBareOverlap=${maxOv.toFixed(3)}px surveyCleared=${!vmCleared.uses2022SurveyOnSunPath}`,
    );
  });

  it('4A.5 Geodata bare_all_year zones & wrap-around sectors (Zone 1 & Zone 2), structure/terrain precedence, Jun 21 filteredHours > 0, zero coord leaks in SVGs, & empty git data/', () => {
    const baseElev = 80;
    const dtm = makeEnuGrid(120, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => baseElev);
    const dsm = makeEnuGrid(120, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      // Zone 1 (d ~ 6..12 m) due South (az ~ 180°): tall dead tree (> 70° el so Jun 21 sun is filtered!)
      if (e >= -8 && e <= 8 && n >= -12 && n <= -6) return baseElev + 26;
      // Zone 1 due East (az ~ 90°): house
      if (e >= 18 && e <= 28 && n >= -5 && n <= 5) return baseElev + 9;
      // Zone 2 (using radiusM = 50, so d = 65..85 m is Zone 2!) across wrap-around North (356°..20°)
      // Note: leave 350°..354° as bare earth so we can test bare terrain precedence inside bareAllYearSector!
      if (e >= -3 && e <= 28 && n >= 65 && n <= 82) return baseElev + 24;
      return baseElev;
    });

    // House footprint due East
    const houseFootprint: BuildingFootprint = {
      id: 'east-house',
      source: 'synthetic',
      rings: [makeEnuBoxRing(18, 28, -5, 5, PICTON_SPOT.lat, PICTON_SPOT.lon)],
    };

    // Dead-tree polygon covering South dead tree AND intentionally overlapping half of East house!
    const deadTreeZone: BareAllYearZone = {
      id: 'south-dead-ash',
      label: 'Dead ash + east overlap',
      ring: makeEnuBoxRing(-8, 30, -30, 8, PICTON_SPOT.lat, PICTON_SPOT.lon),
    };

    // Wrap-around azimuth sector 350° -> 20° (crosses 0°/360°!)
    const northWrapSector: BareAllYearSectorTag = {
      spotId: PICTON_SPOT.id,
      startAzDeg: 350,
      endAzDeg: 20,
      label: 'North dead treeline',
    };

    const analysis = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 50,
      terrainRadiusM: 110,
      farDsm: dsm,
      farDtm: dtm,
      buildingFootprints: [houseFootprint],
      buildingBufferM: 1.0,
      bareAllYearZones: [deadTreeZone],
      bareAllYearSectors: [northWrapSector],
    });

    // 1. Zone 1 dead tree due South (175..185°) -> 'bare_all_year'
    for (let az = 175; az <= 185; az++) {
      expect(analysis.bins[az]!.dominantZone).toBe('dsm-100m');
      expect(analysis.bins[az]!.occluder).toBe('bare_all_year');
    }

    // 2. Overlapping buffered 'structure' footprint due East (82..98°) MUST remain 'structure' (never 'bare_all_year')
    for (let az = 82; az <= 98; az++) {
      expect(analysis.bins[az]!.occluder).toBe('structure');
    }

    // 3. Zone 2 wrap-around sector across 358°..359° -> 0°..18° -> 'bare_all_year' in dsm-2km
    for (const az of [358, 359, 0, 1, 2, 5, 10, 15, 18]) {
      expect(analysis.bins[az]!.dominantZone).toBe('dsm-2km');
      expect(analysis.bins[az]!.occluder).toBe('bare_all_year');
    }

    // 4. Bare earth inside bareAllYearSector (350..352°) & inside bareAllYearZone (111..114°) MUST remain 'terrain'
    for (const bareAz of [350, 351, 352, 111, 114]) {
      expect(analysis.bins[bareAz]!.occluder).toBe('terrain');
    }

    // 5. Jun 21 computeSevenDayForecast reports filteredHours > 0 for 'bare_all_year' (leaf='on')
    const junForecast = computeSevenDayForecast(PICTON_SPOT, analysis.leafOnMask, '2026-06-21', 1);
    expect(junForecast).toHaveLength(1);
    expect(junForecast[0]!.filteredHours).toBeGreaterThan(0);
    expect(junForecast[0]!.filteredArrive).not.toBeNull();
    expect(junForecast[0]!.filteredLeave).not.toBeNull();

    // 6. SVG privacy checks (zero raw lat/lon coordinate leaks in renderCanopyOverviewSvg & renderHorizonMaskSvg)
    const canopySvg = renderCanopyOverviewSvg(dsm, dtm, [{ ...PICTON_SPOT, label: 'Test Spot' }], {
      buildingFootprints: [houseFootprint],
      bareAllYearZones: [deadTreeZone],
    });
    const horizonSvg = renderHorizonMaskSvg('Test Spot', analysis.bins);
    const forbiddenCoordRegex = /(?:^|[\s(,\[":])(?:4[345]\.\d{3,}|-7[678]\.\d{3,})/;
    const latFrag = PICTON_SPOT.lat.toFixed(3);
    const lonFrag = PICTON_SPOT.lon.toFixed(3);
    for (const [label, svg] of [
      ['canopyOverviewSvg', canopySvg],
      ['horizonMaskSvg', horizonSvg],
    ] as const) {
      expect(svg).toContain('<svg');
      expect(svg.includes(latFrag), `${label} must not leak lat`).toBe(false);
      expect(svg.includes(lonFrag), `${label} must not leak lon`).toBe(false);
      expect(forbiddenCoordRegex.test(svg), `${label} coord regex leak`).toBe(false);
    }

    // 7. git ls-files data/ is empty
    const trackedData = execSync('git ls-files data/', { encoding: 'utf8' }).trim();
    expect(trackedData).toBe('');

    console.info(
      `[verify 4A.5 geodata bare_all_year] southZone1=${analysis.bins[180]!.occluder} eastOverlap=${analysis.bins[90]!.occluder} northZone2=${analysis.bins[10]!.occluder} bareTerrain=${analysis.bins[351]!.occluder} jun21Filtered=${junForecast[0]!.filteredHours}h`,
    );
  });
});
