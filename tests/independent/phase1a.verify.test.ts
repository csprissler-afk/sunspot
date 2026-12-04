import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Spot,
} from '../../contracts/types';
import pictonRef from '../../contracts/fixtures/picton_reference.json';
import {
  azToBin,
  classifyLit,
  clearSky,
  evaluateDay,
  seasonSummary,
  sunPosition,
  svf,
} from '../../src/engine';
import {
  bruteForceEvaluateDay,
  independentIneichen,
  independentSvf,
  noaaSunPosition,
} from './independentSolar';

const PICTON_SPOT: Spot = {
  id: 'picton-verify',
  lat: pictonRef.site.lat,
  lon: pictonRef.site.lon,
  elevM: pictonRef.site.elevation_m,
  tz: pictonRef.site.tz,
  heightAboveGroundM: 0,
};

function makeConstantMask(loVal: number, hiVal: number, spotId = PICTON_SPOT.id): HorizonMask {
  return {
    spotId,
    leaf: 'on',
    binDeg: 1,
    lo: Array.from({ length: HORIZON_MASK_BINS }, () => loVal),
    hi: Array.from({ length: HORIZON_MASK_BINS }, () => hiVal),
  };
}

function makeScenarioMask(heightM: number, distM: number, centerAzDeg: number): {
  mask: HorizonMask;
  degArr: number[];
} {
  const degArr: number[] = [];
  for (let a = 0; a < 360; a++) {
    const diff = Math.abs(a - centerAzDeg);
    const deg =
      diff < 90
        ? (Math.atan((heightM * Math.cos((diff * Math.PI) / 180)) / distM) * 180) / Math.PI
        : 0;
    degArr.push(deg);
  }
  return {
    mask: {
      spotId: PICTON_SPOT.id,
      leaf: 'on',
      binDeg: 1,
      lo: [...degArr],
      hi: [...degArr],
    },
    degArr,
  };
}

function azDiffDeg(a: number, b: number): number {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return d;
}

function hhmmToMin(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

describe('Independent Verification — Phase 1a (Solar Engine)', () => {
  it('1a.1 sunPosition matches all 11 picton_reference points and independent NOAA (±0.05° el, ±0.1° az)', () => {
    let maxRefElErr = 0;
    let maxRefAzErr = 0;
    let maxNoaaElErr = 0;
    let maxNoaaAzErr = 0;

    for (const pt of pictonRef.solar_position) {
      const got = sunPosition(pt.utc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
      const noaa = noaaSunPosition(pt.utc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);

      const refElErr = Math.abs(got.elDegApparent - pt.apparent_elevation_deg);
      const refAzErr = azDiffDeg(got.azDeg, pt.azimuth_deg);
      const noaaElErr = Math.abs(got.elDegApparent - noaa.elDegApparent);
      const noaaAzErr = azDiffDeg(got.azDeg, noaa.azDeg);

      maxRefElErr = Math.max(maxRefElErr, refElErr);
      maxRefAzErr = Math.max(maxRefAzErr, refAzErr);
      maxNoaaElErr = Math.max(maxNoaaElErr, noaaElErr);
      maxNoaaAzErr = Math.max(maxNoaaAzErr, noaaAzErr);

      expect(refElErr, `ref el err at ${pt.utc}`).toBeLessThanOrEqual(0.05);
      expect(refAzErr, `ref az err at ${pt.utc}`).toBeLessThanOrEqual(0.1);
      expect(noaaElErr, `NOAA el err at ${pt.utc}`).toBeLessThanOrEqual(0.05);
      expect(noaaAzErr, `NOAA az err at ${pt.utc}`).toBeLessThanOrEqual(0.1);
    }

    // Extra independent cross-checks: DST dates, offset designators, high-lat & southern hemisphere
    const extraChecks = [
      { utc: '2026-03-08T17:00:00Z', lat: 44.0084, lon: -77.1406, elevM: 80 },
      { utc: '2026-11-01T17:00:00-05:00', lat: 44.0084, lon: -77.1406, elevM: 80 },
      { utc: '2026-06-21T02:00:00+02:00', lat: 68.0, lon: 20.0, elevM: 300 },
      { utc: '2026-12-21T01:00:00Z', lat: -33.8688, lon: 151.2093, elevM: 20 },
    ];
    for (const ex of extraChecks) {
      const got = sunPosition(ex.utc, ex.lat, ex.lon, ex.elevM);
      const noaa = noaaSunPosition(ex.utc, ex.lat, ex.lon, ex.elevM);
      const elErr = Math.abs(got.elDegApparent - noaa.elDegApparent);
      const azErr = azDiffDeg(got.azDeg, noaa.azDeg);
      maxNoaaElErr = Math.max(maxNoaaElErr, elErr);
      maxNoaaAzErr = Math.max(maxNoaaAzErr, azErr);
      expect(elErr, `NOAA extra el err at ${ex.utc}`).toBeLessThanOrEqual(0.05);
      expect(azErr, `NOAA extra az err at ${ex.utc}`).toBeLessThanOrEqual(0.1);
    }

    console.info(
      `[verify 1a.1 sunPosition] vsRef: maxEl=${maxRefElErr.toFixed(4)}°, maxAz=${maxRefAzErr.toFixed(4)}° | vsNOAA: maxEl=${maxNoaaElErr.toFixed(4)}°, maxAz=${maxNoaaAzErr.toFixed(4)}°`,
    );
  });

  it('1a.2 clearSky matches all 11 picton_reference points within ±5% and independent Ineichen/Haurwitz', () => {
    let maxGhiPct = 0;
    let maxDniPct = 0;
    let maxDhiPct = 0;
    let maxIndGhiPct = 0;
    let maxHaurwitzHighSunPct = 0;

    for (const pt of pictonRef.solar_position) {
      const got = clearSky(pt.utc, {
        lat: PICTON_SPOT.lat,
        lon: PICTON_SPOT.lon,
        elevM: PICTON_SPOT.elevM,
      });
      const ind = independentIneichen(
        pt.utc,
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        PICTON_SPOT.elevM,
      );
      const ref = pt.clearsky_ineichen_W_m2;

      const ghiPct = (Math.abs(got.ghi - ref.ghi) / ref.ghi) * 100;
      const dniPct = (Math.abs(got.dni - ref.dni) / ref.dni) * 100;
      const dhiPct = (Math.abs(got.dhi - ref.dhi) / ref.dhi) * 100;
      const indGhiPct = (Math.abs(got.ghi - ind.ghi) / ind.ghi) * 100;

      maxGhiPct = Math.max(maxGhiPct, ghiPct);
      maxDniPct = Math.max(maxDniPct, dniPct);
      maxDhiPct = Math.max(maxDhiPct, dhiPct);
      maxIndGhiPct = Math.max(maxIndGhiPct, indGhiPct);

      expect(ghiPct, `GHI pct at ${pt.utc}`).toBeLessThanOrEqual(5);
      expect(dniPct, `DNI pct at ${pt.utc}`).toBeLessThanOrEqual(5);
      expect(dhiPct, `DHI pct at ${pt.utc}`).toBeLessThanOrEqual(5);
      expect(indGhiPct, `ind Ineichen GHI pct at ${pt.utc}`).toBeLessThanOrEqual(2);

      // Haurwitz lacks turbidity/altitude terms; compare sanity at high sun (el > 30°)
      if (pt.apparent_elevation_deg > 30) {
        const hPct = (Math.abs(got.ghi - ind.haurwitzGhi) / got.ghi) * 100;
        maxHaurwitzHighSunPct = Math.max(maxHaurwitzHighSunPct, hPct);
        expect(hPct, `Haurwitz GHI sanity at ${pt.utc}`).toBeLessThanOrEqual(15);
      }
    }

    console.info(
      `[verify 1a.2 clearSky] vsRef: GHI=${maxGhiPct.toFixed(2)}%, DNI=${maxDniPct.toFixed(2)}%, DHI=${maxDhiPct.toFixed(2)}% | vsIndIneichen=${maxIndGhiPct.toFixed(3)}% | vsHaurwitz(el>30°)=${maxHaurwitzHighSunPct.toFixed(2)}%`,
    );
  });

  it('1a.3 evaluateDay matches all 3 daily fixture rows (±1 min sunrise/sunset, ±5% GHI) & brute-force loop', () => {
    const openMask = makeConstantMask(0, 0);
    const openArr = Array.from({ length: 360 }, () => 0);

    for (const row of pictonRef.daily) {
      const got = evaluateDay(row.date, PICTON_SPOT, openMask);
      const bf = bruteForceEvaluateDay(
        row.date,
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        PICTON_SPOT.elevM ?? 0,
        PICTON_SPOT.tz,
        openArr,
      );

      expect(got.intervals).toHaveLength(1);
      const gotSunrise = got.intervals[0]!.start;
      const gotSunset = got.intervals[0]!.end;

      const srErr = Math.abs(hhmmToMin(gotSunrise) - hhmmToMin(row.sunrise));
      const ssErr = Math.abs(hhmmToMin(gotSunset) - hhmmToMin(row.sunset));
      const bfSrErr = Math.abs(hhmmToMin(gotSunrise) - hhmmToMin(bf.sunrise!));
      const bfSsErr = Math.abs(hhmmToMin(gotSunset) - hhmmToMin(bf.sunset!));
      const ghiErrPct =
        (Math.abs(got.energyKWhM2.clear - row.clear_day_ghi_kWh_m2) /
          row.clear_day_ghi_kWh_m2) *
        100;
      const bfGhiErrPct =
        (Math.abs(got.energyKWhM2.clear - bf.clearEnergyKWhM2) / bf.clearEnergyKWhM2) * 100;

      expect(srErr, `sunrise err ${row.date}`).toBeLessThanOrEqual(1);
      expect(ssErr, `sunset err ${row.date}`).toBeLessThanOrEqual(1);
      expect(bfSrErr, `bf sunrise err ${row.date}`).toBeLessThanOrEqual(1);
      expect(bfSsErr, `bf sunset err ${row.date}`).toBeLessThanOrEqual(1);
      expect(ghiErrPct, `clear GHI err ${row.date}`).toBeLessThanOrEqual(5);
      expect(bfGhiErrPct, `bf clear GHI err ${row.date}`).toBeLessThanOrEqual(1);
      expect(Math.abs(hhmmToMin(got.peakAt) - hhmmToMin(row.solar_noon))).toBeLessThanOrEqual(2);
      expect(got.directSunH[0]).toBeCloseTo(bf.directSunH, 2);

      console.info(
        `[verify 1a.3 daily ${row.date}] sunrise=${gotSunrise}(ref=${row.sunrise},bf=${bf.sunrise}) sunset=${gotSunset}(ref=${row.sunset},bf=${bf.sunset}) GHI=${got.energyKWhM2.clear.toFixed(3)}(ref=${row.clear_day_ghi_kWh_m2},bf=${bf.clearEnergyKWhM2.toFixed(3)})`,
      );
    }
  });

  it('1a.4 West-wall & South-treeline scenarios match fixtures (±0.05 h / ±2 min, SVF) and brute-force loop', () => {
    const west = makeScenarioMask(7, 8, 270);
    const south = makeScenarioMask(10, 8, 180);

    const westRef = pictonRef.scenarios[0]!;
    const southRef = pictonRef.scenarios[1]!;

    const gotWestSvf = svf(west.mask);
    const indWestSvf = independentSvf(west.degArr);
    const gotSouthSvf = svf(south.mask);
    const indSouthSvf = independentSvf(south.degArr);

    expect(Math.abs(gotWestSvf - westRef.svf)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(gotWestSvf - indWestSvf)).toBeLessThan(1e-12);
    expect(Math.abs(gotSouthSvf - southRef.svf)).toBeLessThanOrEqual(0.002);
    expect(Math.abs(gotSouthSvf - indSouthSvf)).toBeLessThan(1e-12);

    // West wall Jun 21 & Sep 22
    for (const date of ['2026-06-21', '2026-09-22'] as const) {
      const exp = westRef.expect[date]!;
      const got = evaluateDay(date, PICTON_SPOT, west.mask);
      const bf = bruteForceEvaluateDay(
        date,
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        PICTON_SPOT.elevM ?? 0,
        PICTON_SPOT.tz,
        west.degArr,
      );
      const gotLeaves = got.intervals[0]!.end;
      const bfLeaves = bf.intervals[0]!.end;

      expect(Math.abs(got.directSunH[0] - exp.direct_sun_h)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(got.directSunH[0] - bf.directSunH)).toBeLessThanOrEqual(0.02);
      expect(
        Math.abs(hhmmToMin(gotLeaves) - hhmmToMin(exp.sun_leaves!)),
      ).toBeLessThanOrEqual(2);
      expect(Math.abs(hhmmToMin(gotLeaves) - hhmmToMin(bfLeaves))).toBeLessThanOrEqual(1);

      console.info(
        `[verify 1a.4 west ${date}] svf=${gotWestSvf.toFixed(4)} sunH=${got.directSunH[0].toFixed(2)}(ref=${exp.direct_sun_h},bf=${bf.directSunH.toFixed(2)}) leaves=${gotLeaves}(ref=${exp.sun_leaves},bf=${bfLeaves})`,
      );
    }

    // South treeline Jun 21 & Sep 22
    for (const date of ['2026-06-21', '2026-09-22'] as const) {
      const exp = southRef.expect[date]!;
      const got = evaluateDay(date, PICTON_SPOT, south.mask);
      const bf = bruteForceEvaluateDay(
        date,
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        PICTON_SPOT.elevM ?? 0,
        PICTON_SPOT.tz,
        south.degArr,
      );

      expect(Math.abs(got.directSunH[0] - exp.direct_sun_h)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(got.directSunH[0] - bf.directSunH)).toBeLessThanOrEqual(0.02);

      console.info(
        `[verify 1a.4 south ${date}] svf=${gotSouthSvf.toFixed(4)} sunH=${got.directSunH[0].toFixed(2)}(ref=${exp.direct_sun_h},bf=${bf.directSunH.toFixed(2)})`,
      );
    }
  });

  it('1a.5 Edge cases: DST transitions (Mar 8 & Nov 1 2026), low winter sun, 0°/360° wrap, el===mask, [0,90] mask', () => {
    const openMask = makeConstantMask(0, 0);
    const openArr = Array.from({ length: 360 }, () => 0);

    // 1. DST spring-forward 2026-03-08 (23h day -> 276 5-min samples, skips 02:xx)
    const dstSpring = evaluateDay('2026-03-08', PICTON_SPOT, openMask);
    const bfSpring = bruteForceEvaluateDay(
      '2026-03-08',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM ?? 0,
      PICTON_SPOT.tz,
      openArr,
    );
    expect(bfSpring.minuteCount).toBe(23 * 60);
    expect(dstSpring.series).toHaveLength(276);
    expect(dstSpring.series.some((s) => s.t.startsWith('02:'))).toBe(false);
    expect(Math.abs(dstSpring.directSunH[0] - bfSpring.directSunH)).toBeLessThanOrEqual(0.02);
    expect(
      Math.abs(hhmmToMin(dstSpring.intervals[0]!.start) - hhmmToMin(bfSpring.sunrise!)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(hhmmToMin(dstSpring.intervals[0]!.end) - hhmmToMin(bfSpring.sunset!)),
    ).toBeLessThanOrEqual(1);

    // 2. DST fall-back 2026-11-01 (25h day -> 300 5-min samples, repeats 01:00..01:55)
    const dstFall = evaluateDay('2026-11-01', PICTON_SPOT, openMask);
    const bfFall = bruteForceEvaluateDay(
      '2026-11-01',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM ?? 0,
      PICTON_SPOT.tz,
      openArr,
    );
    expect(bfFall.minuteCount).toBe(25 * 60);
    expect(dstFall.series).toHaveLength(300);
    expect(dstFall.series.filter((s) => s.t === '01:30')).toHaveLength(2);
    expect(Math.abs(dstFall.directSunH[0] - bfFall.directSunH)).toBeLessThanOrEqual(0.02);
    expect(
      Math.abs(hhmmToMin(dstFall.intervals[0]!.start) - hhmmToMin(bfFall.sunrise!)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(hhmmToMin(dstFall.intervals[0]!.end) - hhmmToMin(bfFall.sunset!)),
    ).toBeLessThanOrEqual(1);

    // 3. Polar-ish / low winter sun: Dec 21 15:30 EST + Reykjavik 64.15°N Dec 21
    const lowDec = sunPosition(
      '2026-12-21T15:30:00-05:00',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM,
    );
    const lowDecNoaa = noaaSunPosition(
      '2026-12-21T15:30:00-05:00',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM,
    );
    expect(Math.abs(lowDec.elDegApparent - 8.196)).toBeLessThanOrEqual(0.05);
    expect(azDiffDeg(lowDec.azDeg, 225.902)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(lowDec.elDegApparent - lowDecNoaa.elDegApparent)).toBeLessThanOrEqual(0.05);

    const polarSpot: Spot = {
      id: 'reykjavik',
      lat: 64.1466,
      lon: -21.9426,
      elevM: 15,
      tz: 'Atlantic/Reykjavik',
      heightAboveGroundM: 0,
    };
    const polarDay = evaluateDay('2026-12-21', polarSpot, makeConstantMask(0, 0, polarSpot.id));
    const bfPolar = bruteForceEvaluateDay(
      '2026-12-21',
      polarSpot.lat,
      polarSpot.lon,
      polarSpot.elevM ?? 0,
      polarSpot.tz,
      openArr,
    );
    expect(polarDay.directSunH[0]).toBeGreaterThan(3);
    expect(polarDay.directSunH[0]).toBeLessThan(5);
    expect(Math.abs(polarDay.directSunH[0] - bfPolar.directSunH)).toBeLessThanOrEqual(0.04);

    // 4. Azimuth wrap at 0°/360° (bin helper + midnight sun crossing 0°/360° above horizon at 68°N)
    expect(azToBin(359.7)).toBe(0);
    expect(azToBin(360.0)).toBe(0);
    expect(azToBin(-0.2)).toBe(0);
    expect(azToBin(359.5)).toBe(0);
    expect(azToBin(359.4)).toBe(359);
    expect(azToBin(-0.6)).toBe(359);

    const arcticSpot: Spot = {
      id: 'kiruna-68n',
      lat: 68.0,
      lon: 20.0,
      elevM: 300,
      tz: 'Europe/Stockholm',
      heightAboveGroundM: 0,
    };
    const arcticOpen = evaluateDay('2026-06-21', arcticSpot, makeConstantMask(0, 0, arcticSpot.id));
    const maskBin0Only = makeConstantMask(0, 0, arcticSpot.id);
    maskBin0Only.lo[0] = 40;
    maskBin0Only.hi[0] = 40;
    const arcticBin0Blocked = evaluateDay('2026-06-21', arcticSpot, maskBin0Only);
    const bfArcticBlocked = bruteForceEvaluateDay(
      '2026-06-21',
      arcticSpot.lat,
      arcticSpot.lon,
      arcticSpot.elevM ?? 0,
      arcticSpot.tz,
      maskBin0Only.lo,
    );
    expect(arcticOpen.directSunH[0]).toBe(24);
    expect(arcticBin0Blocked.directSunH[0]).toBeLessThan(24);
    expect(Math.abs(arcticBin0Blocked.directSunH[0] - bfArcticBlocked.directSunH)).toBeLessThanOrEqual(
      0.04,
    );

    // 5. Mask bin strictly equal to sun elevation (`el === lo === hi` and `lo < el === hi`)
    const knotTimeUtc = '2026-06-21T17:00:00Z'; // 13:00 EDT (exact 15-min knot)
    const knotPos = sunPosition(knotTimeUtc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    expect(classifyLit(knotPos.elDegApparent, knotPos.elDegApparent, knotPos.elDegApparent)).toBe(
      false,
    );
    expect(
      classifyLit(knotPos.elDegApparent, knotPos.elDegApparent - 1, knotPos.elDegApparent),
    ).toBe(null);
    expect(
      classifyLit(knotPos.elDegApparent + 0.0001, knotPos.elDegApparent, knotPos.elDegApparent),
    ).toBe(true);

    const exactMask = makeConstantMask(0, 0);
    const knotBin = azToBin(knotPos.azDeg);
    exactMask.lo[knotBin] = knotPos.elDegApparent;
    exactMask.hi[knotBin] = knotPos.elDegApparent;
    const exactDay = evaluateDay('2026-06-21', PICTON_SPOT, exactMask);
    const pt1300 = exactDay.series.find((s) => s.t === '13:00');
    expect(pt1300?.lit).toBe(false);

    const halfUncertainMask = makeConstantMask(0, 0);
    halfUncertainMask.lo[knotBin] = knotPos.elDegApparent - 1;
    halfUncertainMask.hi[knotBin] = knotPos.elDegApparent;
    const halfUncertainDay = evaluateDay('2026-06-21', PICTON_SPOT, halfUncertainMask);
    expect(halfUncertainDay.series.find((s) => s.t === '13:00')?.lit).toBe(null);

    // Also probe non-knot 13:10 EDT (minute 790) for 15-min interpolation boundary precision
    const nonKnotPos = sunPosition(
      '2026-06-21T17:10:00Z',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM,
    );
    const nonKnotBin = azToBin(nonKnotPos.azDeg);
    const nonKnotMask = makeConstantMask(0, 0);
    nonKnotMask.lo[nonKnotBin] = nonKnotPos.elDegApparent;
    nonKnotMask.hi[nonKnotBin] = nonKnotPos.elDegApparent;
    const nonKnotDay = evaluateDay('2026-06-21', PICTON_SPOT, nonKnotMask);
    const pt1310Lit = nonKnotDay.series.find((s) => s.t === '13:10')?.lit;
    console.info(
      `[verify 1a.5 edge] DST-spring=${dstSpring.directSunH[0].toFixed(2)}h(276pts) DST-fall=${dstFall.directSunH[0].toFixed(2)}h(300pts) polar=${polarDay.directSunH[0].toFixed(2)}h arcticBin0=${arcticBin0Blocked.directSunH[0].toFixed(2)}h knot13:00=${String(pt1300?.lit)} nonKnot13:10=${String(pt1310Lit)}`,
    );

    // 6. Completely uncertain mask [0, 90]
    const uncertainMask = makeConstantMask(0, 90);
    expect(svf(uncertainMask)).toBeCloseTo(0.5, 10);
    const uncertainDay = evaluateDay('2026-06-21', PICTON_SPOT, uncertainMask);
    expect(uncertainDay.directSunH[0]).toBe(0);
    expect(uncertainDay.directSunH[1]).toBeGreaterThan(15);
    expect(uncertainDay.category).toBe('uncertain');
    expect(uncertainDay.series.some((s) => s.lit === true)).toBe(false);
    expect(uncertainDay.series.some((s) => s.lit === null)).toBe(true);
  });

  it('1a.6 May–Sep seasonSummary envelope is functionally correct, bench.ts exports runSeasonBench, /src/engine is framework-free, and picton_reference.json & core contracts are intact', () => {
    const west = makeScenarioMask(7, 8, 270);
    const season = seasonSummary(PICTON_SPOT, west.mask, '2026-05-01', '2026-09-30');

    expect(season.weeks).toHaveLength(22);
    expect(season.weeks[0]?.weekStart).toBe('2026-05-01');
    expect(season.weeks[21]?.weekStart).toBe('2026-09-25');
    expect(season.directSunH[0]).toBeLessThanOrEqual(season.directSunH[1]);

    // Independent 153-day loop checking weekly & overall min/max envelope against evaluateDay
    const startUtcMs = Date.UTC(2026, 4, 1); // 2026-05-01
    const endUtcMs = Date.UTC(2026, 8, 30); // 2026-09-30
    const dailyMin: number[] = [];
    const dailyMax: number[] = [];
    for (let ms = startUtcMs; ms <= endUtcMs; ms += 86_400_000) {
      const dateStr = new Date(ms).toISOString().slice(0, 10);
      const dayRes = evaluateDay(dateStr, PICTON_SPOT, west.mask);
      dailyMin.push(dayRes.directSunH[0]);
      dailyMax.push(dayRes.directSunH[1]);
    }
    expect(dailyMin).toHaveLength(153);

    for (let w = 0; w < 22; w++) {
      const sliceMin = dailyMin.slice(w * 7, w * 7 + 7);
      const sliceMax = dailyMax.slice(w * 7, w * 7 + 7);
      const expWeekMin = Math.min(...sliceMin);
      const expWeekMax = Math.max(...sliceMax);
      expect(season.weeks[w]!.directSunH[0]).toBeCloseTo(expWeekMin, 10);
      expect(season.weeks[w]!.directSunH[1]).toBeCloseTo(expWeekMax, 10);
    }

    const expectedSeasonMin = Math.min(...dailyMin);
    const expectedSeasonMax = Math.max(...dailyMax);
    expect(season.directSunH[0]).toBeCloseTo(expectedSeasonMin, 10);
    expect(season.directSunH[1]).toBeCloseTo(expectedSeasonMax, 10);

    // Cross-check key dates against independent NOAA 1-minute brute-force integrator
    const bfSamples = ['2026-05-01', '2026-06-21', '2026-08-01', '2026-09-22', '2026-09-30'].map(
      (d) =>
        bruteForceEvaluateDay(
          d,
          PICTON_SPOT.lat,
          PICTON_SPOT.lon,
          PICTON_SPOT.elevM ?? 0,
          PICTON_SPOT.tz,
          west.degArr,
        ).directSunH,
    );
    expect(season.directSunH[0]).toBeLessThanOrEqual(Math.min(...bfSamples) + 0.03);
    expect(season.directSunH[1]).toBeGreaterThanOrEqual(Math.max(...bfSamples) - 0.03);

    // Verify dedicated standalone benchmark exists & exports runSeasonBench (without triggering it under parallel Vitest)
    const engineDir = resolve(process.cwd(), 'src/engine');
    const allEngineEntries = readdirSync(engineDir);
    expect(allEngineEntries).toContain('bench.ts');
    const benchSrc = readFileSync(join(engineDir, 'bench.ts'), 'utf8');
    expect(benchSrc).toMatch(/export\s+function\s+runSeasonBench\b/);
    const pkgJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkgJson.scripts?.bench).toContain('src/engine/bench.ts');

    // Verify /src/engine source files are framework-free (no react/DOM/network/external imports)
    const engineFiles = allEngineEntries.filter(
      (f: string) => f.endsWith('.ts') && !f.endsWith('.test.ts'),
    );
    expect(engineFiles.length).toBeGreaterThan(0);
    const forbidden =
      /\b(from\s+['"]react|from\s+['"]react-dom|window\.|document\.|fetch\(|XMLHttpRequest|navigator\.|localStorage)\b/;
    for (const file of engineFiles) {
      const content = readFileSync(join(engineDir, file), 'utf8');
      expect(content, `${file} must remain pure & framework-free`).not.toMatch(forbidden);
    }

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

    console.info(
      `[verify 1a.6 functional & contracts] weeks=${season.weeks.length} range=[${season.directSunH[0].toFixed(2)}, ${season.directSunH[1].toFixed(2)}]h engineFiles=${engineFiles.length} changedContracts=${changedContractFiles.length}`,
    );
  }, 20_000);
});
