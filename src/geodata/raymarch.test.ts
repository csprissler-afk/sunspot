import { describe, expect, it } from 'vitest';
import type { Spot } from '../../contracts/types.ts';
import { evaluateDay } from '../engine/index.ts';
import { enuToEpsg3979 } from './crs.ts';
import {
  analyzeSurface,
  computeLocalTerrainTilt,
  findNearestLowCanopySpot,
  maskFromSurface,
  tiltedBeamIrradianceFactor,
} from './raymarch.ts';
import type { SurfaceGrid } from './types.ts';

function makeEnuGrid(
  halfSpanM: number,
  cellSizeM: number,
  anchorLat: number,
  anchorLon: number,
  fillFn: (eastM: number, northM: number) => number,
): SurfaceGrid {
  const width = Math.round((2 * halfSpanM) / cellSizeM) + 1;
  const height = width;
  const data = new Float32Array(width * height);
  const originXM = -halfSpanM;
  const originYM = halfSpanM;
  for (let r = 0; r < height; r++) {
    const n = originYM - r * cellSizeM;
    for (let c = 0; c < width; c++) {
      const e = originXM + c * cellSizeM;
      data[r * width + c] = fillFn(e, n);
    }
  }
  return {
    width,
    height,
    cellSizeM,
    originXM,
    originYM,
    anchorLat,
    anchorLon,
    crs: 'local-enu',
    data,
    datasetId: 'synthetic-test',
  };
}

const PICTON_SPOT: Spot = {
  id: 'synthetic-picton',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

describe('raymarch (maskFromSurface & analyzeSurface)', () => {
  it('returns 0° flat horizon across all 360 bins on flat ground', () => {
    const dsm = makeEnuGrid(120, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 100);
    const dtm = makeEnuGrid(120, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 100);

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 100,
      terrainRadiusM: 100,
    });

    expect(res.observations).toHaveLength(360);
    for (let az = 0; az < 360; az++) {
      expect(res.bins[az]!.combinedElDeg).toBe(0);
      expect(res.bins[az]!.terrainElDeg).toBe(0);
      expect(res.bins[az]!.loDeg).toBe(0);
      expect(res.bins[az]!.hiDeg).toBe(0);
      expect(res.observations[az]!.kind).toBe('geodata');
      expect(res.observations[az]!.leaf).toBe('unknown');
    }
  });

  it('computes exact atan(H / d) with hEyeM = 0.4 default, explicit overrides, and Picton west-wall timing', () => {
    // 7 m tall infinite-ish wall 8 m due West (east <= -8 m) + 10 m wall 8 m due South
    const dsm = makeEnuGrid(115, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e <= -8 && Math.abs(n) <= 80) return 87;
      if (n <= -8 && Math.abs(e) <= 80 && e > -8) return 90;
      return 80;
    });
    const dtm = makeEnuGrid(115, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);

    // Default hEyeM = 0.4 m even when spot.heightAboveGroundM === 0
    const resDefaultEye = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 100,
      terrainRadiusM: 100,
      spotErrorM: 0,
      pixelSizeM: 0,
      dsmVerticalErrorM: 0,
    });
    expect(resDefaultEye.hEyeM).toBe(0.4);
    expect(resDefaultEye.bins[180]!.combinedElDeg).toBeCloseTo(
      (Math.atan2(10 - 0.4, 8) * 180) / Math.PI,
      0,
    );

    const obsDefaultEye = maskFromSurface(PICTON_SPOT, dsm, dtm, 100);
    expect(obsDefaultEye[180]!.maskElDeg!).toBeLessThan(55);

    // Explicit hEyeM = 0 gives exact ground-level atan(7/8) and atan(10/8)
    const resZeroEye = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      hEyeM: 0,
      radiusM: 100,
      terrainRadiusM: 100,
      spotErrorM: 0,
      pixelSizeM: 0,
      dsmVerticalErrorM: 0,
    });

    const expectedWest = (Math.atan2(7, 8) * 180) / Math.PI; // 41.186°
    const expectedSouth = (Math.atan2(10, 8) * 180) / Math.PI; // 51.340°
    expect(resZeroEye.bins[270]!.combinedElDeg).toBeCloseTo(expectedWest, 0);
    expect(resZeroEye.bins[180]!.combinedElDeg).toBeCloseTo(expectedSouth, 0);
    expect(resZeroEye.bins[90]!.combinedElDeg).toBe(0);

    // Raising eye height by 1.5 m lowers south-wall angle to atan((10 - 1.5) / 8)
    const obsElevated = maskFromSurface(PICTON_SPOT, dsm, dtm, 100, 1.5, {
      terrainRadiusM: 100,
      spotErrorM: 0,
      pixelSizeM: 0,
      dsmVerticalErrorM: 0,
    });
    const expectedSouthEye = (Math.atan2(8.5, 8) * 180) / Math.PI; // 46.736°
    expect(obsElevated[180]!.maskElDeg).toBeCloseTo(expectedSouthEye, 0);

    // Cross-check 7 m West wall scenario in engine evaluateDay (Jun 21 sunset behind west wall ~16:50)
    const westOnlyDsm = makeEnuGrid(115, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e) =>
      e <= -8 ? 87 : 80,
    );
    const westRes = analyzeSurface(PICTON_SPOT, westOnlyDsm, dtm, {
      hEyeM: 0,
      radiusM: 100,
      terrainRadiusM: 100,
      spotErrorM: 0,
      pixelSizeM: 1,
      dsmVerticalErrorM: 0,
    });
    const minSunMask = {
      ...westRes.combinedMask,
      lo: westRes.combinedMask.hi.slice(),
      hi: westRes.combinedMask.hi.slice(),
    };
    const maxSunMask = {
      ...westRes.combinedMask,
      lo: westRes.combinedMask.lo.slice(),
      hi: westRes.combinedMask.lo.slice(),
    };
    const earliestEnd = evaluateDay('2026-06-21', PICTON_SPOT, minSunMask).intervals[0]!.end;
    const latestEnd = evaluateDay('2026-06-21', PICTON_SPOT, maxSunMask).intervals[0]!.end;
    expect(earliestEnd <= '16:50' && latestEnd >= '16:50').toBe(true);
  });

  it('computes 3x3 DTM mean ground height, skips DTM < 3 m, and filters DSM < 3 m by canopy >= 1.5 m', () => {
    // 3x3 center spike: center pixel (0, 0) = 89 m, 8 surrounding cells = 80 m -> 3x3 mean = 81 m
    // Plus 10 m DTM bump at d = 2 m South (< 3 m, skipped for terrainMask) and 10 m DTM bump at d = 5 m West
    // Plus DSM < 3 m test: 1.0 m low bush at 2 m North (ignored < 1.5 m), 2.5 m fence at 2 m East (counted >= 1.5 m)
    const dtm = makeEnuGrid(30, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (Math.round(e) === 0 && Math.round(n) === 0) return 89;
      if (Math.hypot(e, n + 2) <= 0.6) return 90; // < 3 m South DTM bump
      if (Math.hypot(e + 5, n) <= 0.6) return 86; // 5 m West DTM bump
      return 80;
    });
    const dsm = makeEnuGrid(30, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      const base =
        Math.round(e) === 0 && Math.round(n) === 0
          ? 80
          : Math.hypot(e, n + 2) <= 0.6
            ? 90
            : Math.hypot(e + 5, n) <= 0.6
              ? 86
              : 80;
      if (Math.hypot(e, n - 2) <= 0.6) return base + 1.0; // < 1.5 m CHM at 2 m North
      if (Math.hypot(e - 2, n) <= 0.6) return base + 2.5; // >= 1.5 m CHM at 2 m East
      return base;
    });

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 25,
      terrainRadiusM: 25,
      spotErrorM: 0,
      pixelSizeM: 0,
      dsmVerticalErrorM: 0,
      dtmVerticalErrorM: 0,
    });

    // 3x3 mean: (8 * 80 + 89) / 9 = 81.0 m
    expect(res.spotGroundSampleCount).toBe(9);
    expect(res.spotGroundElevM).toBeCloseTo(81.0, 2);

    // Terrain-only skips < 3 m South bump (0°), sees >= 3 m West bump (atan((86 - 81.4)/5) = 42.6°)
    expect(res.bins[180]!.terrainElDeg).toBe(0);
    expect(res.bins[270]!.terrainElDeg).toBeGreaterThan(35);

    // DSM < 3 m ignores 1.0 m North bush (< 1.5 m), counts 2.5 m East fence (>= 1.5 m)
    expect(res.bins[0]!.dsmLocalElDeg).toBe(0);
    expect(res.bins[90]!.dsmLocalElDeg).toBeGreaterThan(25);
  });

  it('fits 5 m least-squares terrain tilt (slope & downhill aspect) and computes tilted beam factor', () => {
    // South-facing slope: z(E, N) = 100 + 0.2 * N -> uphill North, downhill South (aspect = 180°, slope = atan(0.2) = 11.31°)
    const southSlopeDtm = makeEnuGrid(15, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (_e, n) => 100 + 0.2 * n);
    const tilt = computeLocalTerrainTilt(PICTON_SPOT, southSlopeDtm, 5);
    expect(tilt.sampleCount).toBeGreaterThan(70);
    expect(tilt.slopeDeg).toBeCloseTo((Math.atan(0.2) * 180) / Math.PI, 1);
    expect(tilt.aspectDeg).toBeCloseTo(180, 1);

    // East-facing slope: z(E, N) = 100 - 0.1 * E -> downhill East (aspect = 90°)
    const eastSlopeDtm = makeEnuGrid(15, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e) => 100 - 0.1 * e);
    const eastTilt = computeLocalTerrainTilt(PICTON_SPOT, eastSlopeDtm, 5);
    expect(eastTilt.aspectDeg).toBeCloseTo(90, 1);

    // Tilted irradiance multiplier on winter noon sun (az=180°, el=22.6°)
    const flatFactor = tiltedBeamIrradianceFactor(180, 22.6, 0, 180);
    const southBoost = tiltedBeamIrradianceFactor(180, 22.6, 11.31, 180);
    const northDrop = tiltedBeamIrradianceFactor(180, 22.6, 11.31, 0);
    expect(flatFactor).toBeCloseTo(1.0, 4);
    expect(southBoost).toBeGreaterThan(1.35);
    expect(northDrop).toBeLessThan(0.6);
    expect(tiltedBeamIrradianceFactor(180, -2, 11.31, 180)).toBe(0);
  });

  it('finds nearest low-canopy corridor center within 6 m while avoiding canopy edges', () => {
    // Spot sits under 12 m trees; open 5 m-wide corridor (CHM = 0.4 m) runs N-S centered at East = +4 m (E in [2, 6])
    const dtm = makeEnuGrid(15, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const dsm = makeEnuGrid(15, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e) =>
      e >= 2 && e <= 6 ? 80.4 : 92,
    );

    const snap = findNearestLowCanopySpot(PICTON_SPOT, dsm, dtm, {
      maxSearchM: 6,
      maxCanopyM: 1.5,
    });

    expect(snap.found).toBe(true);
    expect(snap.canopyBeforeM).toBeCloseTo(12, 1);
    expect(snap.canopyAfterM).toBeCloseTo(0.4, 1);
    expect(snap.snappedEastM).toBeGreaterThanOrEqual(3);
    expect(snap.snappedEastM).toBeLessThanOrEqual(4.5);
    expect(snap.directionCompass).toBe('E');
    expect(snap.lowCellsWithin5m).toBeGreaterThan(10);
  });

  it('corrects the ~16.14° EPSG:3979 grid convergence when ray-marching native EPSG:3979 grids', () => {
    const anchorLat = 44.05;
    const anchorLon = -77.08;
    const spot: Spot = {
      id: 'pec-3979',
      lat: anchorLat,
      lon: anchorLon,
      elevM: 100,
      tz: 'America/Toronto',
      heightAboveGroundM: 0,
    };

    const centerEpsg = enuToEpsg3979(0, 0, anchorLat, anchorLon);
    // Place three isolated towers in true-north ENU, mapped into EPSG:3979 grid coordinates:
    // - True North (az 0°): 20 m tall at 20 m -> 45.0°
    // - True East (az 90°): 15 m tall at 30 m -> 26.57°
    // - True South (az 180°): 12 m tall at 24 m -> 26.57°
    const towers = [
      { az: 0, dist: 20, h: 20 },
      { az: 90, dist: 30, h: 15 },
      { az: 180, dist: 24, h: 12 },
    ].map((t) => {
      const rad = (t.az * Math.PI) / 180;
      const p = enuToEpsg3979(
        t.dist * Math.sin(rad),
        t.dist * Math.cos(rad),
        anchorLat,
        anchorLon,
      );
      return { ...t, xM: p.xM, yM: p.yM };
    });

    const halfM = 80;
    const width = 161;
    const height = 161;
    const originXM = Math.round(centerEpsg.xM) - halfM;
    const originYM = Math.round(centerEpsg.yM) + halfM;
    const dsmData = new Float32Array(width * height).fill(100);
    const dtmData = new Float32Array(width * height).fill(100);

    for (let r = 0; r < height; r++) {
      const y = originYM - r;
      for (let c = 0; c < width; c++) {
        const x = originXM + c;
        for (const tw of towers) {
          if (Math.hypot(x - tw.xM, y - tw.yM) <= 1.6) {
            dsmData[r * width + c] = 100 + tw.h;
          }
        }
      }
    }

    const dsm3979: SurfaceGrid = {
      width,
      height,
      cellSizeM: 1,
      originXM,
      originYM,
      anchorLat,
      anchorLon,
      crs: 'epsg3979',
      data: dsmData,
    };
    const dtm3979: SurfaceGrid = {
      width,
      height,
      cellSizeM: 1,
      originXM,
      originYM,
      anchorLat,
      anchorLon,
      crs: 'epsg3979',
      data: dtmData,
    };

    const obs = maskFromSurface(spot, dsm3979, dtm3979, 70, 0, {
      terrainRadiusM: 70,
      spotErrorM: 0,
      pixelSizeM: 0,
      dsmVerticalErrorM: 0,
    });

    // Must peak at True North (0°), True East (90°), True South (180°) — NOT shifted by ±16.14°
    expect(obs[0]!.maskElDeg!).toBeGreaterThan(40);
    expect(obs[16]!.maskElDeg!).toBeLessThan(2);
    expect(obs[344]!.maskElDeg!).toBeLessThan(2);

    expect(obs[90]!.maskElDeg!).toBeGreaterThan(22);
    expect(obs[74]!.maskElDeg!).toBeLessThan(2);
    expect(obs[106]!.maskElDeg!).toBeLessThan(2);

    expect(obs[180]!.maskElDeg!).toBeGreaterThan(22);
    expect(obs[164]!.maskElDeg!).toBeLessThan(2);
  });

  it('merges Zone 1 (1 m DSM 100 m) + Zone 2 (2 m mosaic DSM 2 km) and separates DTM-only terrain', () => {
    // Zone 1 (100 m): 12 m tree at 25 m due North (atan(12/25) = 25.64°)
    const dsm1m = makeEnuGrid(110, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      Math.hypot(e, n - 25) <= 2 ? 92 : 80,
    );
    const dtm1m = makeEnuGrid(110, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);

    // Zone 2 (2 km @ 20 m cells for fast synthetic test):
    // - 30 m treeline at 300 m due East in farDsm only -> atan(30/300) = 5.71°
    // - 70 m bluff at 1500 m due South in BOTH farDsm and farDtm -> atan(70/1500) = 2.67°
    const farDsm = makeEnuGrid(1700, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 290 && e <= 330 && Math.abs(n) <= 80) return 110;
      if (n <= -1480 && n >= -1600 && Math.abs(e) <= 300) return 150;
      return 80;
    });
    const farDtm = makeEnuGrid(1700, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (n <= -1480 && n >= -1600 && Math.abs(e) <= 300) return 150;
      return 80;
    });

    const res = analyzeSurface(PICTON_SPOT, dsm1m, dtm1m, {
      radiusM: 100,
      terrainRadiusM: 1650,
      farDsm,
      farDtm,
      dtmStepM: 10,
      spotErrorM: 2,
      pixelSizeM: 1,
    });

    // North: dominated by Zone 1 1 m DSM tree (r=2m centered at 25m -> front edge 23m, hEyeM=0.4 -> atan(11.6/23)=26.76°), terrain-only is 0°
    expect(res.bins[0]!.combinedElDeg).toBeCloseTo(
      (Math.atan2(12 - 0.4, 23) * 180) / Math.PI,
      1,
    );
    expect(res.bins[0]!.dominantZone).toBe('dsm-100m');
    expect(res.bins[0]!.terrainElDeg).toBe(0);

    // East: dominated by Zone 2 2 m mosaic DSM (~5.7°), terrain-only is 0°
    expect(res.bins[90]!.combinedElDeg).toBeCloseTo(5.7, 0);
    expect(res.bins[90]!.dominantZone).toBe('dsm-2km');
    expect(res.bins[90]!.terrainElDeg).toBe(0);

    // South: distant bluff captured in BOTH combined and terrain-only DTM (~2.5-2.7°)
    expect(res.bins[180]!.combinedElDeg).toBeGreaterThan(2.3);
    expect(res.bins[180]!.combinedElDeg).toBeLessThan(3.0);
    expect(res.bins[180]!.terrainElDeg).toBeGreaterThan(2.3);
    expect(res.bins[180]!.terrainElDeg).toBeLessThan(3.0);

    // Canopy histogram within 100 m should detect the northern woody pixels
    expect(res.canopySummary.maxM).toBeCloseTo(12, 0);
    expect(res.canopySummary.woodyFractionPct).toBeGreaterThan(0);
    const totalCount = res.canopySummary.bins.reduce((acc, b) => acc + b.count, 0);
    expect(totalCount).toBe(res.canopySummary.sampleCount);
  });

  it('propagates 1 m pixel + ±2 m spot error wider for close obstacles than distant bluffs', () => {
    // 10 m wall at 8 m due South; 70 m bluff at 1500 m due West
    const dsm1m = makeEnuGrid(110, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      n <= -8 && Math.abs(e) <= 50 ? 90 : 80,
    );
    const dtm1m = makeEnuGrid(110, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const farDsm = makeEnuGrid(1700, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      e <= -1480 && e >= -1600 && Math.abs(n) <= 250 ? 150 : 80,
    );
    const farDtm = farDsm;

    const res = analyzeSurface(PICTON_SPOT, dsm1m, dtm1m, {
      radiusM: 100,
      terrainRadiusM: 1650,
      farDsm,
      farDtm,
      dtmStepM: 10,
      spotErrorM: 2,
      pixelSizeM: 1,
    });

    const closeWidth = res.bins[180]!.hiDeg - res.bins[180]!.loDeg;
    const farWidth = res.bins[270]!.hiDeg - res.bins[270]!.loDeg;
    expect(closeWidth).toBeGreaterThan(10); // ~atan(10/10) vs ~atan(10/6)
    expect(farWidth).toBeLessThan(0.5);
    expect(res.bins[180]!.loDeg).toBeLessThanOrEqual(res.bins[180]!.combinedElDeg);
    expect(res.bins[180]!.hiDeg).toBeGreaterThanOrEqual(res.bins[180]!.combinedElDeg);
    expect(res.observations[180]!.confidence).toBeGreaterThanOrEqual(0.5);
  });

  it('tags leaf: "unknown" by default and keeps growth/crown assumptions isolated', () => {
    const dsm = makeEnuGrid(50, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      n <= -15 && Math.abs(e) <= 20 ? 90 : 80,
    );
    const dtm = makeEnuGrid(50, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 40,
      terrainRadiusM: 40,
      assumptions: {
        assumedLeafOnCrownExtraM: 1.0,
        assumedGrowthSince2022M: 1.5,
      },
    });

    expect(res.assumptions.leafState).toBe('unknown');
    expect(res.observations[180]!.leaf).toBe('unknown');
    expect(res.assumedLeafOnMask).toBeDefined();
    expect(res.assumedLeafOnMask!.assumptionsApplied).toBe(true);
    expect(res.assumedLeafOnMask!.hi[180]!).toBeGreaterThan(res.combinedMask.hi[180]!);
  });
});
