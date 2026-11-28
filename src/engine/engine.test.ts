import { describe, expect, it } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Spot,
} from '../../contracts/types';
import pictonFixture from '../../contracts/fixtures/picton_reference.json';
import {
  azToBin,
  classifyLit,
  clearSky,
  evaluateDay,
  seasonSummary,
  sunPosition,
  svf,
} from './index';

const PICTON_SPOT: Spot = {
  id: 'picton-ref',
  lat: pictonFixture.site.lat,
  lon: pictonFixture.site.lon,
  elevM: pictonFixture.site.elevation_m,
  tz: pictonFixture.site.tz,
  heightAboveGroundM: 0,
};

function makeConstantMask(spotId: string, loDeg: number, hiDeg: number): HorizonMask {
  return {
    spotId,
    leaf: 'on',
    binDeg: 1,
    lo: Array.from({ length: HORIZON_MASK_BINS }, () => loDeg),
    hi: Array.from({ length: HORIZON_MASK_BINS }, () => hiDeg),
  };
}

function makeWallMask(
  spotId: string,
  heightM: number,
  distanceM: number,
  centerAzDeg: number,
): HorizonMask {
  const vals = Array.from({ length: HORIZON_MASK_BINS }, (_, a) => {
    const deltaDeg = ((a - centerAzDeg + 540) % 360) - 180;
    if (Math.abs(deltaDeg) >= 90) return 0;
    const rad = (deltaDeg * Math.PI) / 180;
    return (Math.atan((heightM * Math.cos(rad)) / distanceM) * 180) / Math.PI;
  });
  return {
    spotId,
    leaf: 'on',
    binDeg: 1,
    lo: vals,
    hi: [...vals],
  };
}

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

function circularAzDiffDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

describe('Phase 1a Solar Engine — Picton reference fixtures', () => {
  it('matches all solar_position entries within ±0.05° elevation and ±0.1° azimuth', () => {
    let maxElErr = 0;
    let maxAzErr = 0;

    for (const entry of pictonFixture.solar_position) {
      const pos = sunPosition(
        entry.utc,
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        PICTON_SPOT.elevM,
      );
      const elErr = Math.abs(pos.elDegApparent - entry.apparent_elevation_deg);
      const azErr = circularAzDiffDeg(pos.azDeg, entry.azimuth_deg);

      maxElErr = Math.max(maxElErr, elErr);
      maxAzErr = Math.max(maxAzErr, azErr);

      expect(elErr).toBeLessThanOrEqual(pictonFixture.tolerances.elevation_deg);
      expect(azErr).toBeLessThanOrEqual(pictonFixture.tolerances.azimuth_deg);
    }

    console.info(
      `[fixture solar_position] maxElErr=${maxElErr.toFixed(4)}° (limit ${pictonFixture.tolerances.elevation_deg}°), maxAzErr=${maxAzErr.toFixed(4)}° (limit ${pictonFixture.tolerances.azimuth_deg}°)`,
    );
  });

  it('matches all Ineichen clear-sky GHI/DNI/DHI fixture entries within ±5%', () => {
    let maxGhiPct = 0;
    let maxDniPct = 0;
    let maxDhiPct = 0;

    for (const entry of pictonFixture.solar_position) {
      const irr = clearSky(entry.utc, PICTON_SPOT);
      const ref = entry.clearsky_ineichen_W_m2;

      const ghiPct = (Math.abs(irr.ghi - ref.ghi) / ref.ghi) * 100;
      const dniPct = (Math.abs(irr.dni - ref.dni) / ref.dni) * 100;
      const dhiPct = (Math.abs(irr.dhi - ref.dhi) / ref.dhi) * 100;

      maxGhiPct = Math.max(maxGhiPct, ghiPct);
      maxDniPct = Math.max(maxDniPct, dniPct);
      maxDhiPct = Math.max(maxDhiPct, dhiPct);

      expect(ghiPct).toBeLessThanOrEqual(pictonFixture.tolerances.irradiance_pct);
      expect(dniPct).toBeLessThanOrEqual(pictonFixture.tolerances.irradiance_pct);
      expect(dhiPct).toBeLessThanOrEqual(pictonFixture.tolerances.irradiance_pct);
    }

    console.info(
      `[fixture clearSky] maxGhiErr=${maxGhiPct.toFixed(2)}%, maxDniErr=${maxDniPct.toFixed(2)}%, maxDhiErr=${maxDhiPct.toFixed(2)}% (limit ${pictonFixture.tolerances.irradiance_pct}%)`,
    );
  });

  it('matches daily sunrise/sunset (±1 min) and clear-day GHI (±5%) across solstices & equinox', () => {
    const openMask = makeConstantMask(PICTON_SPOT.id, 0, 0);
    expect(svf(openMask)).toBeCloseTo(1, 10);

    for (const d of pictonFixture.daily) {
      const res = evaluateDay(d.date, PICTON_SPOT, openMask);
      expect(res.intervals).toHaveLength(1);

      const sunriseDiffMin = Math.abs(
        hhmmToMinutes(res.intervals[0]!.start) - hhmmToMinutes(d.sunrise),
      );
      const sunsetDiffMin = Math.abs(
        hhmmToMinutes(res.intervals[0]!.end) - hhmmToMinutes(d.sunset),
      );
      const noonDiffMin = Math.abs(
        hhmmToMinutes(res.peakAt) - hhmmToMinutes(d.solar_noon),
      );
      const ghiPct =
        (Math.abs(res.energyKWhM2.clear - d.clear_day_ghi_kWh_m2) /
          d.clear_day_ghi_kWh_m2) *
        100;

      expect(sunriseDiffMin).toBeLessThanOrEqual(pictonFixture.tolerances.sunrise_sunset_min);
      expect(sunsetDiffMin).toBeLessThanOrEqual(pictonFixture.tolerances.sunrise_sunset_min);
      expect(noonDiffMin).toBeLessThanOrEqual(2);
      expect(ghiPct).toBeLessThanOrEqual(pictonFixture.tolerances.irradiance_pct);
      expect(res.dliMol).toBeCloseTo(res.energyKWhM2.clear * 7.2, 6);

      console.info(
        `[daily ${d.date}] sunrise=${res.intervals[0]!.start} (ref ${d.sunrise}), sunset=${res.intervals[0]!.end} (ref ${d.sunset}), peak=${res.peakWM2.toFixed(1)} W/m² @ ${res.peakAt} (ref noon ${d.solar_noon}), clear=${res.energyKWhM2.clear.toFixed(3)} kWh/m² (ref ${d.clear_day_ghi_kWh_m2}, err ${ghiPct.toFixed(2)}%)`,
      );
    }
  });
});

describe('Phase 1a Solar Engine — Reference scenarios', () => {
  it('reproduces the 7 m West Wall scenario (8 m due west) within ±0.05 h / ±2 min and SVF ≈ 0.876', () => {
    const westWallMask = makeWallMask(PICTON_SPOT.id, 7, 8, 270);
    const westRef = pictonFixture.scenarios[0]!;
    const computedSvf = svf(westWallMask);
    expect(computedSvf).toBeCloseTo(westRef.svf, 3);

    const jun21 = evaluateDay('2026-06-21', PICTON_SPOT, westWallMask);
    expect(jun21.directSunH[0]).toBeCloseTo(jun21.directSunH[1], 10);
    expect(Math.abs(jun21.directSunH[0] - westRef.expect['2026-06-21'].direct_sun_h)).toBeLessThanOrEqual(0.05);
    expect(jun21.intervals).toHaveLength(1);
    expect(
      Math.abs(
        hhmmToMinutes(jun21.intervals[0]!.end) -
          hhmmToMinutes(westRef.expect['2026-06-21'].sun_leaves!),
      ),
    ).toBeLessThanOrEqual(2);

    const sep22 = evaluateDay('2026-09-22', PICTON_SPOT, westWallMask);
    expect(sep22.directSunH[0]).toBeCloseTo(sep22.directSunH[1], 10);
    expect(Math.abs(sep22.directSunH[0] - westRef.expect['2026-09-22'].direct_sun_h)).toBeLessThanOrEqual(0.05);
    expect(sep22.intervals).toHaveLength(1);
    expect(
      Math.abs(
        hhmmToMinutes(sep22.intervals[0]!.end) -
          hhmmToMinutes(westRef.expect['2026-09-22'].sun_leaves!),
      ),
    ).toBeLessThanOrEqual(2);

    console.info(
      `[scenario west-wall] svf=${computedSvf.toFixed(4)} (ref ${westRef.svf}); Jun21=${jun21.directSunH[0].toFixed(2)} h leaves ${jun21.intervals[0]!.end}; Sep22=${sep22.directSunH[0].toFixed(2)} h leaves ${sep22.intervals[0]!.end}`,
    );
  });

  it('reproduces the 10 m South Treeline scenario (8 m due south) within ±0.05 h and SVF ≈ 0.812', () => {
    const southMask = makeWallMask(PICTON_SPOT.id, 10, 8, 180);
    const southRef = pictonFixture.scenarios[1]!;
    const computedSvf = svf(southMask);
    expect(computedSvf).toBeCloseTo(southRef.svf, 3);

    const jun21 = evaluateDay('2026-06-21', PICTON_SPOT, southMask);
    expect(Math.abs(jun21.directSunH[0] - southRef.expect['2026-06-21'].direct_sun_h)).toBeLessThanOrEqual(0.05);

    const sep22 = evaluateDay('2026-09-22', PICTON_SPOT, southMask);
    expect(Math.abs(sep22.directSunH[0] - southRef.expect['2026-09-22'].direct_sun_h)).toBeLessThanOrEqual(0.05);
    expect(sep22.category).toBe('shade');

    console.info(
      `[scenario south-treeline] svf=${computedSvf.toFixed(4)} (ref ${southRef.svf}); Jun21=${jun21.directSunH[0].toFixed(2)} h; Sep22=${sep22.directSunH[0].toFixed(2)} h`,
    );
  });
});

describe('Phase 1a Solar Engine — Edge cases & DST handling', () => {
  it('handles DST spring-forward (2026-03-08) and fall-back (2026-11-01) cleanly', () => {
    const openMask = makeConstantMask(PICTON_SPOT.id, 0, 0);

    const spring = evaluateDay('2026-03-08', PICTON_SPOT, openMask);
    expect(spring.series).toHaveLength(276); // 23 h * 12 steps/h
    expect(spring.series.some((p) => p.t.startsWith('02:'))).toBe(false);
    const idx0155 = spring.series.findIndex((p) => p.t === '01:55');
    expect(idx0155).toBeGreaterThanOrEqual(0);
    expect(spring.series[idx0155 + 1]?.t).toBe('03:00');
    // After 02:00 EST -> 03:00 EDT spring-forward, sunrise & sunset are in EDT (07:xx / 19:xx)
    expect(spring.intervals[0]!.start.startsWith('07:')).toBe(true);
    expect(spring.intervals[0]!.end.startsWith('19:')).toBe(true);
    const springNoonPos = sunPosition(
      `2026-03-08T${spring.peakAt}:00-04:00`,
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM,
    );
    expect(Math.abs(springNoonPos.azDeg - 180)).toBeLessThan(1.0);

    const fall = evaluateDay('2026-11-01', PICTON_SPOT, openMask);
    expect(fall.series).toHaveLength(300); // 25 h * 12 steps/h
    const oneAmCount = fall.series.filter((p) => p.t === '01:00').length;
    expect(oneAmCount).toBe(2);
    // After 02:00 EDT -> 01:00 EST fall-back, sunrise & sunset are in EST (06:xx / 16:xx)
    expect(fall.intervals[0]!.start.startsWith('06:')).toBe(true);
    expect(fall.intervals[0]!.end.startsWith('16:')).toBe(true);

    // Vernal equinox (Mar 20) crosses RA 360° -> 0°; verify interpolation consistency vs direct sunPosition
    const mar20 = evaluateDay('2026-03-20', PICTON_SPOT, openMask);
    const mar20Noon = mar20.series.find((p) => p.t === '13:10');
    const mar20Direct = clearSky('2026-03-20T13:10:00-04:00', PICTON_SPOT);
    expect(mar20Noon?.wM2).toBeCloseTo(mar20Direct.ghi, 0);
  });

  it('wraps azimuth 0°/360° cleanly in binning and across solar noon in the southern hemisphere', () => {
    expect(azToBin(0)).toBe(0);
    expect(azToBin(360)).toBe(0);
    expect(azToBin(359.7)).toBe(0);
    expect(azToBin(359.4)).toBe(359);
    expect(azToBin(-0.2)).toBe(0);

    // Sydney solar noon in June passes due north (azimuth wrapping 359° -> 0° -> 1°)
    const sydney: Spot = {
      id: 'sydney-north-post',
      lat: -33.8688,
      lon: 151.2093,
      elevM: 10,
      tz: 'Australia/Sydney',
      heightAboveGroundM: 0,
    };
    const northMask = makeConstantMask(sydney.id, 0, 0);
    for (const bin of [358, 359, 0, 1, 2]) {
      northMask.lo[bin] = 60;
      northMask.hi[bin] = 60;
    }
    const res = evaluateDay('2026-06-21', sydney, northMask);
    // Sun max elevation in Sydney on Jun 21 is ~32.7° < 60°, so midday around 11:45–12:15 is split by shade!
    expect(res.intervals.length).toBeGreaterThanOrEqual(2);
  });

  it('applies tri-state lit boundary conditions for el === mask and uncertain intervals', () => {
    expect(classifyLit(30, 30, 30)).toBe(false);
    expect(classifyLit(30, 20, 30)).toBeNull();
    expect(classifyLit(20, 20, 30)).toBe(false);
    expect(classifyLit(30.0001, 20, 30)).toBe(true);
    expect(classifyLit(0, -10, 10)).toBe(false);

    const unknownMask = makeConstantMask(PICTON_SPOT.id, 0, 90);
    expect(svf(unknownMask)).toBeCloseTo(0.5, 10);

    const jun21 = evaluateDay('2026-06-21', PICTON_SPOT, unknownMask);
    expect(jun21.directSunH[0]).toBe(0);
    expect(jun21.directSunH[1]).toBeGreaterThan(15);
    expect(jun21.intervals).toEqual([]);
    expect(jun21.category).toBe('uncertain');
    const noonPoint = jun21.series.find((p) => p.t === '13:10');
    expect(noonPoint?.lit).toBeNull();
    expect(noonPoint?.wM2).toBeGreaterThan(800);
  });

  it('classifies categories properly across full sun, part sun, shade, and uncertain bands', () => {
    const shadeMask = makeConstantMask(PICTON_SPOT.id, 75, 75);
    const shadeDay = evaluateDay('2026-06-21', PICTON_SPOT, shadeMask);
    expect(shadeDay.directSunH).toEqual([0, 0]);
    expect(shadeDay.category).toBe('shade');
    expect(shadeDay.peakAt).toBe('13:10'); // diffuse sky peaks at noon

    const partBandMask = makeConstantMask(PICTON_SPOT.id, 52, 55);
    const partDay = evaluateDay('2026-06-21', PICTON_SPOT, partBandMask);
    expect(partDay.directSunH[0]).toBeGreaterThanOrEqual(3);
    expect(partDay.directSunH[1]).toBeLessThan(6);
    expect(partDay.category).toBe('part sun');

    const fullBandMask = makeConstantMask(PICTON_SPOT.id, 30, 40);
    const fullDay = evaluateDay('2026-06-21', PICTON_SPOT, fullBandMask);
    expect(fullDay.directSunH[0]).toBeGreaterThanOrEqual(6);
    expect(fullDay.category).toBe('full sun');
  });

  it('validates invalid UTC strings, dates, coordinates, and horizon masks deterministically', () => {
    expect(() => sunPosition('2026-06-21T12:00:00', 44, -77)).toThrow();
    expect(() => sunPosition('2026-02-30T12:00:00Z', 44, -77)).toThrow();
    expect(() => sunPosition('2026-06-21T12:00:00Z', 95, -77)).toThrow();
    expect(() => clearSky('2026-06-21T12:00:00Z', { lat: 44, lon: 200 })).toThrow();

    const badMask = makeConstantMask(PICTON_SPOT.id, 40, 20);
    expect(() => svf(badMask)).toThrow();
    expect(() => evaluateDay('2026-02-30', PICTON_SPOT, makeConstantMask('x', 0, 0))).toThrow();
    expect(() =>
      seasonSummary(PICTON_SPOT, makeConstantMask('x', 0, 0), '2026-09-01', '2026-05-01'),
    ).toThrow();
  });
});

describe('Phase 1a Solar Engine — Season summary & performance', () => {
  it('computes May–Sep seasonSummary in < 200 ms with consistent week & season envelopes', () => {
    const southMask = makeWallMask(PICTON_SPOT.id, 10, 8, 180);

    // Measure cold + warm May–Sep season evaluations.
    const tCold0 = performance.now();
    seasonSummary(PICTON_SPOT, southMask, '2026-05-01', '2026-09-30');
    const coldMs = performance.now() - tCold0;

    const t0 = performance.now();
    const season = seasonSummary(PICTON_SPOT, southMask, '2026-05-01', '2026-09-30');
    const elapsedMs = performance.now() - t0;

    expect(season.spotId).toBe(PICTON_SPOT.id);
    expect(season.fromDate).toBe('2026-05-01');
    expect(season.toDate).toBe('2026-09-30');
    expect(season.weeks).toHaveLength(22); // 153 days -> 21 * 7 + 6
    expect(season.weeks[0]?.weekStart).toBe('2026-05-01');
    expect(season.weeks[21]?.weekStart).toBe('2026-09-25');

    const minFromWeeks = Math.min(...season.weeks.map((w) => w.directSunH[0]));
    const maxFromWeeks = Math.max(...season.weeks.map((w) => w.directSunH[1]));
    expect(season.directSunH[0]).toBe(minFromWeeks);
    expect(season.directSunH[1]).toBe(maxFromWeeks);

    // SPEC §5: 10 m treeline 8 m due south swings from ~0.5 h in late Sep to ~15.4 h in Jun
    expect(season.directSunH[0]).toBeLessThanOrEqual(0.55);
    expect(season.directSunH[1]).toBeGreaterThanOrEqual(15.35);

    expect(coldMs).toBeLessThan(200);
    expect(elapsedMs).toBeLessThan(200);
    console.info(
      `[season May–Sep] cold=${coldMs.toFixed(2)} ms, warm=${elapsedMs.toFixed(2)} ms (limit 200 ms), range=[${season.directSunH[0].toFixed(2)}, ${season.directSunH[1].toFixed(2)}] h, weeks=${season.weeks.length}`,
    );
  });
});
