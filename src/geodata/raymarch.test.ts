import { describe, expect, it } from 'vitest';
import type { Spot } from '../../contracts/types.ts';
import { evaluateDay } from '../engine/index.ts';
import { enuToEpsg3979, enuToLatLon, epsg3979ToEnu } from './crs.ts';
import {
  analyzeSurface,
  computeLocalTerrainTilt,
  findNearestLowCanopySpot,
  indexFootprintsEnu,
  maskFromSurface,
  pointInBufferedFootprintsEnu,
  tiltedBeamIrradianceFactor,
} from './raymarch.ts';
import type {
  BareAllYearSectorTag,
  BareAllYearZone,
  BuildingFootprint,
  SurfaceGrid,
} from './types.ts';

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

function makeEnuFootprint(
  id: string,
  outerEnu: Array<[number, number]>,
  anchorLat = PICTON_SPOT.lat,
  anchorLon = PICTON_SPOT.lon,
  holesEnu: Array<Array<[number, number]>> = [],
): BuildingFootprint {
  const toRing = (pts: Array<[number, number]>) =>
    pts.map(([e, n]) => {
      const p = enuToLatLon(e, n, anchorLat, anchorLon);
      return { lat: p.latDeg, lon: p.lonDeg };
    });
  return {
    id,
    source: 'synthetic',
    rings: [toRing(outerEnu), ...holesEnu.map(toRing)],
  };
}

describe('Phase 3B building-footprint occluder classifier, roughness diagnostic & dual leaf seeding', () => {
  it('classifies houses inside buffered footprints (+1.0 m eave tolerance) as structure and retains roughness diagnostics', () => {
    // 10 m x 12 m flat-roof house 8 m due East (e in [8, 17], n in [-5, 6], roof 8 m above DTM = 80 m)
    const dtm = makeEnuGrid(40, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const dsm = makeEnuGrid(40, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      e >= 8 && e <= 17 && n >= -5 && n <= 6 ? 88 : 80,
    );
    // Footprint covers building walls [8..17, -5..6]; 1 m grid outer pixel halves extend 0.5–0.71 m past wall edges (+1.0 m buffer covers them!)
    const houseFp = makeEnuFootprint('house-east', [
      [8, -5],
      [17, -5],
      [17, 6],
      [8, 6],
      [8, -5],
    ]);

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 35,
      terrainRadiusM: 35,
      spotErrorM: 2,
      pixelSizeM: 1,
      buildingFootprints: [houseFp],
      buildingBufferM: 1.0,
      buildingFootprintsSource: 'synthetic',
    });

    expect(res.bins[90]!.combinedElDeg).toBeGreaterThan(35);
    expect(res.bins[90]!.occluder).toBe('structure');
    expect(res.bins[90]!.diagnosticRoughnessOccluder).toBe('structure');
    expect(res.bins[90]!.dsmRoughnessM).toBeCloseTo(0, 3);
    expect(res.observations[90]!.occluder).toBe('structure');
    expect(res.observations[90]!.terrainElDeg).toBe(0);
    expect(res.assumptions.buildingBufferM).toBe(1.0);
    expect(res.assumptions.buildingFootprintsSource).toBe('synthetic');
    expect(res.assumptions.buildingFootprintCount).toBe(1);

    for (let az = 50; az <= 130; az++) {
      expect(res.bins[az]!.occluder).not.toBe('vegetation');
      expect(res.bins[az]!.diagnosticRoughnessOccluder).not.toBe('vegetation');
    }

    // Without footprints, footprint classifier treats elevated obstacles as vegetation while diagnostic keeps 'structure'
    const noFpRes = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 35,
      terrainRadiusM: 35,
      spotErrorM: 2,
    });
    expect(noFpRes.bins[90]!.occluder).toBe('vegetation');
    expect(noFpRes.bins[90]!.diagnosticRoughnessOccluder).toBe('structure');
    expect(noFpRes.assumptions.buildingFootprintsSource).toBe('none');
    expect(noFpRes.assumptions.buildingFootprintCount).toBe(0);
  });

  it('handles polygon holes and 1.0 m boundary buffers in ENU and classifies smooth trees outside footprints as vegetation', () => {
    // Donut courtyard building footprint: outer [-10..10] x [10..30], inner courtyard hole [-4..4] x [16..24]
    const donut = makeEnuFootprint(
      'courtyard-bldg',
      [
        [-10, 10],
        [10, 10],
        [10, 30],
        [-10, 30],
        [-10, 10],
      ],
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      [
        [
          [-4, 16],
          [4, 16],
          [4, 24],
          [-4, 24],
          [-4, 16],
        ],
      ],
    );
    const indexed = indexFootprintsEnu([donut], PICTON_SPOT.lat, PICTON_SPOT.lon);
    // Point inside building wall ring -> true
    expect(pointInBufferedFootprintsEnu(-7, 20, indexed, 1.0)).toBe(true);
    // Point within 0.8 m outside outer wall -> inside 1.0 m buffer -> true
    expect(pointInBufferedFootprintsEnu(0, 9.2, indexed, 1.0)).toBe(true);
    // Point within 0.8 m inside courtyard wall -> edge buffer -> true
    expect(pointInBufferedFootprintsEnu(0, 16.8, indexed, 1.0)).toBe(true);
    // Center of courtyard hole (4 m from hole walls) -> false
    expect(pointInBufferedFootprintsEnu(0, 20, indexed, 1.0)).toBe(false);
    // Outside 1.0 m buffer -> false
    expect(pointInBufferedFootprintsEnu(0, 8.5, indexed, 1.0)).toBe(false);

    // Smooth flat-topped leaf-on tree crown to the West (e in [-20, -10], |n| <= 5) OUTSIDE house footprint,
    // and gable house to the East (e in [12, 22], |n| <= 6) INSIDE house footprint.
    const dtm = makeEnuGrid(45, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const dsm = makeEnuGrid(45, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 12 && e <= 22 && Math.abs(n) <= 6) {
        return 92 - 1.2 * Math.abs(e - 17); // steep gable house
      }
      if (e <= -10 && e >= -20 && Math.abs(n) <= 5) {
        return 92; // smooth leaf-on deciduous crown (zero roughness!)
      }
      return 80;
    });

    const eastHouseFp = makeEnuFootprint('east-gable', [
      [12, -6],
      [22, -6],
      [22, 6],
      [12, 6],
      [12, -6],
    ]);

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 40,
      terrainRadiusM: 40,
      spotErrorM: 1,
      buildingFootprints: [eastHouseFp],
    });

    // East gable inside footprint -> 'structure'
    expect(res.bins[90]!.occluder).toBe('structure');
    expect(res.bins[90]!.diagnosticRoughnessOccluder).toBe('structure');

    // Smooth tree outside footprint -> 'vegetation' (fixes roughness false-'structure' failure mode!)
    expect(res.bins[270]!.occluder).toBe('vegetation');
    expect(res.bins[270]!.diagnosticRoughnessOccluder).toBe('structure');
    expect(res.leafOffMask.occluder![270]).toBe('vegetation');
  });

  it('classifies a jagged tree crown outside footprints as vegetation and tracks underlying bare-earth terrainElDeg', () => {
    const dtm = makeEnuGrid(50, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (_e, n) => {
      if (n <= -20 && n >= -36) {
        const t = Math.min(1, (-20 - n) / 10);
        return 80 + 6 * t;
      }
      return 80;
    });
    const dsm = makeEnuGrid(50, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      const baseDtm =
        n <= -20 && n >= -36 ? 80 + 6 * Math.min(1, (-20 - n) / 10) : 80;
      if (n <= -22 && n >= -32 && Math.abs(e) <= 6) {
        const canopyRough =
          1.7 * Math.sin(1.9 * e + 0.7 * n) + 1.5 * Math.cos(2.3 * n - 1.1 * e);
        return baseDtm + 12 + canopyRough;
      }
      return baseDtm;
    });

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 45,
      terrainRadiusM: 45,
      spotErrorM: 1,
    });

    const southBin = res.bins[180]!;
    expect(southBin.occluder).toBe('vegetation');
    expect(southBin.diagnosticRoughnessOccluder).toBe('vegetation');
    expect(southBin.dsmRoughnessM).not.toBeNull();
    expect(southBin.dsmRoughnessM!).toBeGreaterThanOrEqual(0.5);
    expect(southBin.terrainElDeg).toBeGreaterThan(8);
    expect(southBin.terrainElDeg).toBeLessThan(15);
    expect(southBin.combinedElDeg).toBeGreaterThan(southBin.terrainElDeg + 10);

    expect(res.observations[180]!.occluder).toBe('vegetation');
    expect(res.observations[180]!.terrainElDeg).toBeCloseTo(southBin.terrainElDeg, 6);
    expect(res.leafOffMask.occluder![180]).toBe('vegetation');
    expect(res.leafOffMask.terrainElDeg![180]).toBeCloseTo(southBin.terrainElDeg, 6);
  });

  it('records intermediate-roughness and <7-cell features in diagnosticRoughnessOccluder while keeping terrain-driven bins terrain', () => {
    const dtm = makeEnuGrid(45, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 20 && Math.abs(n) <= 25) return 92; // bare escarpment East
      return 80;
    });
    const dsm = makeEnuGrid(45, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 20 && Math.abs(n) <= 25) return 92;
      // North: checkerboard obstacle (diagnostic = 'unknown', non-footprint occluder = 'vegetation')
      if (n >= 15 && n <= 25 && Math.abs(e) <= 6) {
        const ripple = 0.35 * ((Math.round(e) + Math.round(n)) & 1 ? 1 : -1);
        return 88 + ripple;
      }
      // West: low 1.0 m shrub (< 1.5 m canopyThresholdM -> 'terrain')
      if (e <= -10 && e >= -14 && Math.abs(n) <= 5) return 81;
      return 80;
    });

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 40,
      terrainRadiusM: 40,
      spotErrorM: 0,
    });

    expect(res.bins[0]!.occluder).toBe('vegetation');
    expect(res.bins[0]!.diagnosticRoughnessOccluder).toBe('unknown');
    expect(res.bins[0]!.dsmRoughnessM!).toBeGreaterThan(0.2);
    expect(res.bins[0]!.dsmRoughnessM!).toBeLessThan(0.5);

    expect(res.bins[90]!.occluder).toBe('terrain');
    expect(res.bins[90]!.diagnosticRoughnessOccluder).toBe('terrain');
    expect(res.bins[90]!.dsmRoughnessM).toBeNull();

    expect(res.bins[270]!.occluder).toBe('terrain');
    expect(res.bins[270]!.diagnosticRoughnessOccluder).toBe('terrain');
    expect(res.bins[180]!.occluder).toBe('terrain');
    expect(res.bins[180]!.combinedElDeg).toBe(0);
  });

  it('emits dual leafOnMask & leafOffMask with length-360 occluder + terrainElDeg using footprints', () => {
    const dtm = makeEnuGrid(45, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const dsm = makeEnuGrid(45, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (n >= 15 && n <= 25 && Math.abs(e) <= 5) {
        return 92 + 1.8 * Math.sin(1.9 * e + 0.7 * n) + 1.5 * Math.cos(2.1 * n);
      }
      if (n <= -15 && n >= -25 && Math.abs(e) <= 5) {
        return 89;
      }
      return 80;
    });

    const southHouseFp = makeEnuFootprint('south-house', [
      [-5, -25],
      [5, -25],
      [5, -15],
      [-5, -15],
      [-5, -25],
    ]);

    const res = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 40,
      terrainRadiusM: 40,
      buildingFootprints: [southHouseFp],
    });

    expect(res.leafOnMask.leaf).toBe('on');
    expect(res.leafOffMask.leaf).toBe('off');
    expect(res.leafOnMask.occluder).toHaveLength(360);
    expect(res.leafOnMask.terrainElDeg).toHaveLength(360);
    expect(res.leafOffMask.occluder).toHaveLength(360);
    expect(res.leafOffMask.terrainElDeg).toHaveLength(360);
    expect(res.terrainMask.occluder!.every((o) => o === 'terrain')).toBe(true);
    expect(res.leafOnMask.lo).not.toBe(res.leafOffMask.lo);
    expect(res.leafOnMask.occluder).not.toBe(res.leafOffMask.occluder);

    for (let az = 0; az < 360; az++) {
      expect(res.observations[az]!.leaf).toBe('unknown');
      expect(res.observations[az]!.occluder).toBe(res.bins[az]!.occluder);
      expect(res.observations[az]!.terrainElDeg).toBe(res.bins[az]!.terrainElDeg);
      expect(res.leafOnMask.occluder![az]).toBe(res.bins[az]!.occluder);
      expect(res.leafOffMask.occluder![az]).toBe(res.bins[az]!.occluder);
    }

    expect(res.leafOffMask.occluder![0]).toBe('vegetation');
    expect(res.leafOffMask.occluder![180]).toBe('structure');
    expect(res.leafOffMask.occluder![90]).toBe('terrain');

    const strictRes = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 40,
      terrainRadiusM: 40,
      vegetationMinResidualM: 5.0,
      buildingFootprints: [southHouseFp],
    });
    expect(strictRes.bins[0]!.diagnosticRoughnessOccluder).toBe('unknown');
    expect(strictRes.bins[0]!.occluder).toBe('vegetation');
    expect(strictRes.bins[180]!.occluder).toBe('structure');
  });

  it('classifies Zone 2 (farDsm/farDtm) warehouse footprint as structure, forest as vegetation, terrain hill as terrain, and handles EPSG:3979 grids', () => {
    const dsm1m = makeEnuGrid(105, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const dtm1m = makeEnuGrid(105, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);

    const farDtm = makeEnuGrid(450, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (n <= -260 && n >= -400 && Math.abs(e) <= 120) return 115;
      return 80;
    });
    const farDsm = makeEnuGrid(450, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (n >= 220 && n <= 340 && Math.abs(e) <= 80) return 110;
      if (e >= 220 && e <= 340 && Math.abs(n) <= 80) {
        return 110 + 2.5 * Math.sin(0.11 * e + 0.07 * n) + 2.2 * Math.cos(0.13 * n);
      }
      if (n <= -260 && n >= -400 && Math.abs(e) <= 120) return 115;
      return 80;
    });
    const warehouseFp = makeEnuFootprint('far-warehouse', [
      [-80, 220],
      [80, 220],
      [80, 340],
      [-80, 340],
      [-80, 220],
    ]);

    const farRes = analyzeSurface(PICTON_SPOT, dsm1m, dtm1m, {
      radiusM: 100,
      terrainRadiusM: 420,
      farDsm,
      farDtm,
      dtmStepM: 10,
      spotErrorM: 2,
      buildingFootprints: [warehouseFp],
    });

    expect(farRes.bins[0]!.dominantZone).toBe('dsm-2km');
    expect(farRes.bins[0]!.occluder).toBe('structure');
    expect(farRes.bins[90]!.dominantZone).toBe('dsm-2km');
    expect(farRes.bins[90]!.occluder).toBe('vegetation');
    expect(farRes.bins[180]!.occluder).toBe('terrain');

    const anchorLat = 44.05;
    const anchorLon = -77.08;
    const spot3979: Spot = { ...PICTON_SPOT, id: 'pec-3979-occl', lat: anchorLat, lon: anchorLon };
    const center = enuToEpsg3979(0, 0, anchorLat, anchorLon);
    const halfM = 40;
    const size = 81;
    const originXM = Math.round(center.xM) - halfM;
    const originYM = Math.round(center.yM) + halfM;
    const dtmData = new Float32Array(size * size).fill(80);
    const dsmData = new Float32Array(size * size).fill(80);

    for (let r = 0; r < size; r++) {
      const y = originYM - r;
      for (let c = 0; c < size; c++) {
        const x = originXM + c;
        const { eastM, northM } = epsg3979ToEnu(x, y, anchorLat, anchorLon);
        if (northM >= 12 && northM <= 22 && Math.abs(eastM) <= 6) {
          dsmData[r * size + c] = 89;
        } else if (eastM >= 12 && eastM <= 22 && Math.abs(northM) <= 6) {
          dsmData[r * size + c] =
            91 + 1.8 * Math.sin(1.9 * eastM + 0.7 * northM) + 1.5 * Math.cos(2.3 * northM);
        }
      }
    }

    const grid3979Dsm: SurfaceGrid = {
      width: size,
      height: size,
      cellSizeM: 1,
      originXM,
      originYM,
      anchorLat,
      anchorLon,
      crs: 'epsg3979',
      data: dsmData,
    };
    const grid3979Dtm: SurfaceGrid = { ...grid3979Dsm, data: dtmData };
    const northHouse3979 = makeEnuFootprint(
      'north-3979-house',
      [
        [-6, 12],
        [6, 12],
        [6, 22],
        [-6, 22],
        [-6, 12],
      ],
      anchorLat,
      anchorLon,
    );

    const res3979 = analyzeSurface(spot3979, grid3979Dsm, grid3979Dtm, {
      radiusM: 35,
      terrainRadiusM: 35,
      spotErrorM: 1,
      buildingFootprints: [northHouse3979],
    });
    expect(res3979.bins[0]!.occluder).toBe('structure');
    expect(res3979.bins[90]!.occluder).toBe('vegetation');
    expect(res3979.bins[180]!.occluder).toBe('terrain');
  });

  it('excludes buffered building footprints from computeLocalTerrainTilt and records localTiltRaw vs localTilt in analyzeSurface', () => {
    // Yard DTM is flat at 80 m except for an artificial +0.8 m/m pad slope starting at e = 1 (0.5 m outside wall e = 1.5, well within +1.0 m buffer)
    const dtm = makeEnuGrid(25, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 1 && e <= 10 && Math.abs(n) <= 6) {
        return 80 + 0.8 * e;
      }
      return 80;
    });
    const dsm = makeEnuGrid(25, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      e >= 1.5 && e <= 10 && Math.abs(n) <= 6 ? 89 : 80,
    );
    const bldgFp = makeEnuFootprint('adj-house', [
      [1.5, -6],
      [10, -6],
      [10, 6],
      [1.5, 6],
      [1.5, -6],
    ]);

    const rawTilt = computeLocalTerrainTilt(PICTON_SPOT, dtm, 5);
    expect(rawTilt.slopeDeg).toBeGreaterThan(10);
    expect(rawTilt.excludedBuildingCells).toBeUndefined();

    const cleanTilt = computeLocalTerrainTilt(PICTON_SPOT, dtm, 5, {
      buildingFootprints: [bldgFp],
      buildingBufferM: 1.0,
    });
    expect(cleanTilt.excludedBuildingCells).toBeGreaterThan(0);
    expect(cleanTilt.sampleCount).toBeLessThan(rawTilt.sampleCount);
    expect(cleanTilt.slopeDeg).toBeCloseTo(0, 3);

    const analysis = analyzeSurface(PICTON_SPOT, dsm, dtm, {
      radiusM: 20,
      terrainRadiusM: 20,
      tiltRadiusM: 5,
      buildingFootprints: [bldgFp],
      buildingBufferM: 1.0,
    });
    expect(analysis.localTiltRaw!.slopeDeg).toBeCloseTo(rawTilt.slopeDeg, 2);
    expect(analysis.localTilt.slopeDeg).toBeCloseTo(0, 3);
    expect(analysis.localTilt.excludedBuildingCells).toBeGreaterThan(0);

    // Fallback when < 6 valid ground cells remain outside a surrounding footprint
    const hugeFp = makeEnuFootprint('huge-bldg', [
      [-10, -10],
      [10, -10],
      [10, 10],
      [-10, 10],
      [-10, -10],
    ]);
    const fallbackTilt = computeLocalTerrainTilt(PICTON_SPOT, dtm, 5, {
      buildingFootprints: [hugeFp],
      buildingBufferM: 1.0,
    });
    expect(fallbackTilt.sampleCount).toBe(rawTilt.sampleCount);
    expect(fallbackTilt.slopeDeg).toBeCloseTo(rawTilt.slopeDeg, 3);
    expect(fallbackTilt.excludedBuildingCells).toBe(0);
  });

  it('tags bare_all_year via polygons and wrap-safe azimuth sectors across Zone 1 & Zone 2 while keeping structure and terrain opaque', () => {
    // Zone 1 (0..45 m):
    // - North/NNE [-8..8, 12..22]: live trees (DSM = 93 m), covered by wrap-around sector 350°..15° -> 'bare_all_year'
    // - East [12..22, -6..6]: standing dead trees (DSM = 94 m), inside BareAllYearZone polygon -> 'bare_all_year'
    // - South [-6..6, -22..-12]: house footprint (DSM = 89 m) overlapped by dead-tree polygon + sector -> MUST STAY 'structure'!
    // - West [-22..-12, -6..6]: live trees (DSM = 92 m), untagged -> 'vegetation'
    // - SE [12..20, -20..-12]: bare terrain ridge (DTM = DSM = 86 m) overlapped by sector -> MUST STAY 'terrain'!
    const dtm1 = makeEnuGrid(55, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 12 && e <= 20 && n <= -12 && n >= -20) return 86;
      return 80;
    });
    const dsm1 = makeEnuGrid(55, 1, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) => {
      if (e >= 12 && e <= 20 && n <= -12 && n >= -20) return 86;
      if (n >= 12 && n <= 22 && Math.abs(e) <= 8) return 93;
      if (e >= 12 && e <= 22 && Math.abs(n) <= 6) return 94;
      if (n <= -12 && n >= -22 && Math.abs(e) <= 6) return 89;
      if (e <= -12 && e >= -22 && Math.abs(n) <= 6) return 92;
      return 80;
    });

    // Zone 2 (20 m grid): NE [200..300, 200..300] elevated trees tagged via polygon
    const farDtm = makeEnuGrid(420, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, () => 80);
    const farDsm = makeEnuGrid(420, 20, PICTON_SPOT.lat, PICTON_SPOT.lon, (e, n) =>
      e >= 200 && e <= 300 && n >= 200 && n <= 300 ? 120 : 80,
    );

    const southHouse = makeEnuFootprint('south-house', [
      [-6, -22],
      [6, -22],
      [6, -12],
      [-6, -12],
      [-6, -22],
    ]);

    const toRing = (pts: Array<[number, number]>) =>
      pts.map(([e, n]) => {
        const ll = enuToLatLon(e, n, PICTON_SPOT.lat, PICTON_SPOT.lon);
        return { lat: ll.latDeg, lon: ll.lonDeg };
      });

    const zones: BareAllYearZone[] = [
      {
        id: 'dead-east',
        label: 'East Dead Ash',
        ring: toRing([
          [11, -7],
          [23, -7],
          [23, 7],
          [11, 7],
          [11, -7],
        ]),
      },
      {
        id: 'overlap-house-and-far-ne',
        label: 'Wide Overlap Zone',
        ring: toRing([
          [-10, -25],
          [10, -25],
          [10, -10],
          [-10, -10],
          [-10, -25],
        ]),
      },
      {
        id: 'dead-far-ne',
        label: 'Zone 2 Dead Pines',
        ring: toRing([
          [180, 180],
          [320, 180],
          [320, 320],
          [180, 320],
          [180, 180],
        ]),
      },
    ];

    const sectors: BareAllYearSectorTag[] = [
      // Wrap-around across North (350°..15°) covering live trees
      { spotId: PICTON_SPOT.id, startAzDeg: 350, endAzDeg: 15, label: 'North wrap' },
      // Sector overlapping SE bare terrain + South house -> must NOT override 'terrain' or 'structure'
      { spotId: PICTON_SPOT.id, startAzDeg: 130, endAzDeg: 190, label: 'South overlap' },
      // Sector belonging to ANOTHER spot -> ignored for PICTON_SPOT
      { spotId: 'other-spot', startAzDeg: 260, endAzDeg: 280, label: 'Other spot' },
    ];

    const res = analyzeSurface(PICTON_SPOT, dsm1, dtm1, {
      radiusM: 45,
      terrainRadiusM: 400,
      farDsm,
      farDtm,
      dtmStepM: 10,
      spotErrorM: 1,
      buildingFootprints: [southHouse],
      bareAllYearZones: zones,
      bareAllYearSectors: sectors,
    });

    // Zone 1 wrap sector -> 'bare_all_year' on 355°, 0°, 10° across leafOnMask, leafOffMask, observations
    for (const az of [355, 0, 10]) {
      expect(res.bins[az]!.occluder).toBe('bare_all_year');
      expect(res.leafOnMask.occluder![az]).toBe('bare_all_year');
      expect(res.leafOffMask.occluder![az]).toBe('bare_all_year');
      expect(res.observations[az]!.occluder).toBe('bare_all_year');
    }
    // Zone 1 polygon East -> 'bare_all_year'
    expect(res.bins[90]!.occluder).toBe('bare_all_year');
    // Zone 2 (farDsm) polygon NE (az = 45°) -> 'bare_all_year'
    expect(res.bins[45]!.dominantZone).toBe('dsm-2km');
    expect(res.bins[45]!.occluder).toBe('bare_all_year');

    // Hard invariant: building footprint stays 'structure' even though overlapped by BOTH zone & sector!
    expect(res.bins[180]!.occluder).toBe('structure');
    expect(res.leafOnMask.occluder![180]).toBe('structure');
    // Hard invariant: bare terrain ridge stays 'terrain' even inside sector 130..190°!
    expect(res.bins[135]!.occluder).toBe('terrain');
    // West untagged trees stay 'vegetation' (other-spot sector ignored)
    expect(res.bins[270]!.occluder).toBe('vegetation');
    expect(res.assumptions.bareAllYearZoneCount).toBe(3);
    expect(res.assumptions.bareAllYearSectorCount).toBe(2);
  });
});
