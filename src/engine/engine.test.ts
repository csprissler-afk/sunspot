import { describe, expect, it } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type OccluderKind,
  type Spot,
} from '../../contracts/types';
import pictonFixture from '../../contracts/fixtures/picton_reference.json';
import {
  azToBin,
  classifyLit,
  clearSky,
  DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE,
  DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE,
  effectiveSvf,
  evaluateDay,
  hasTransmittingOccluder,
  hasVegetationOccluder,
  isTransmittingOccluder,
  seasonSummary,
  sunPosition,
  svf,
  tiltedBeamCosIncidence,
  validateHorizonMask,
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

describe('Phase 1a Solar Engine — Season summary correctness', () => {
  it('computes May–Sep seasonSummary with consistent week & season envelopes', () => {
    const southMask = makeWallMask(PICTON_SPOT.id, 10, 8, 180);
    const season = seasonSummary(PICTON_SPOT, southMask, '2026-05-01', '2026-09-30');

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

    console.info(
      `[season May–Sep] range=[${season.directSunH[0].toFixed(2)}, ${season.directSunH[1].toFixed(2)}] h, weeks=${season.weeks.length}`,
    );
  });
});

function makeTypedMask(
  spotId: string,
  leaf: 'on' | 'off',
  loDeg: number,
  hiDeg: number,
  occluderKind?: OccluderKind,
  terrainElDeg?: number,
): HorizonMask {
  const mask: HorizonMask = {
    spotId,
    leaf,
    binDeg: 1,
    lo: Array.from({ length: HORIZON_MASK_BINS }, () => loDeg),
    hi: Array.from({ length: HORIZON_MASK_BINS }, () => hiDeg),
  };
  if (occluderKind !== undefined) {
    mask.occluder = Array.from({ length: HORIZON_MASK_BINS }, () => occluderKind);
  }
  if (terrainElDeg !== undefined) {
    mask.terrainElDeg = Array.from({ length: HORIZON_MASK_BINS }, () => terrainElDeg);
  }
  return mask;
}

describe('Phase 3B Solar Engine — Leaf-off vegetation transmission', () => {
  it('validates optional occluder and terrainElDeg arrays and transmittance options', () => {
    expect(DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE).toBe(0.4);
    expect(DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE).toBe(0.5);

    const shortOccluder = makeTypedMask(PICTON_SPOT.id, 'off', 40, 40, 'vegetation', 5);
    shortOccluder.occluder = shortOccluder.occluder!.slice(0, 359);
    expect(() => validateHorizonMask(shortOccluder)).toThrow();

    const badKind = makeTypedMask(PICTON_SPOT.id, 'off', 40, 40, 'vegetation', 5);
    (badKind.occluder as string[])[10] = 'building';
    expect(() => validateHorizonMask(badKind)).toThrow();

    const shortTerrain = makeTypedMask(PICTON_SPOT.id, 'off', 40, 40, 'vegetation', 5);
    shortTerrain.terrainElDeg = shortTerrain.terrainElDeg!.slice(0, 100);
    expect(() => validateHorizonMask(shortTerrain)).toThrow();

    const outOfRangeTerrain = makeTypedMask(PICTON_SPOT.id, 'off', 40, 40, 'vegetation', 5);
    outOfRangeTerrain.terrainElDeg![180] = 95;
    expect(() => validateHorizonMask(outOfRangeTerrain)).toThrow();

    const validVeg = makeTypedMask(PICTON_SPOT.id, 'off', 40, 40, 'vegetation', 5);
    expect(() => effectiveSvf(validVeg, { leafOffDiffuseTransmittance: -0.1 })).toThrow();
    expect(() => effectiveSvf(validVeg, { leafOffDiffuseTransmittance: 1.01 })).toThrow();
    expect(() => effectiveSvf(validVeg, { leafOffDiffuseTransmittance: Number.NaN })).toThrow();
    expect(() =>
      evaluateDay('2026-12-21', PICTON_SPOT, validVeg, { leafOffBeamTransmittance: 1.2 }),
    ).toThrow();
    expect(() =>
      evaluateDay('2026-12-21', PICTON_SPOT, validVeg, { leafOffDiffuseTransmittance: -0.05 }),
    ).toThrow();
    expect(() =>
      evaluateDay('2026-12-21', PICTON_SPOT, validVeg, { groundAlbedo: 1.5 }),
    ).toThrow();
  });

  it('keeps geometric svf() unchanged while effectiveSvf() transmits diffuse sky only for leaf-off vegetation', () => {
    const vegLeafOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'vegetation', 8);
    const vegLeafOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'vegetation', 8);
    const noOccluder = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50);
    const houseOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'structure', 8);
    const terrainOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'terrain', 8);
    const unknownOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'unknown', 8);

    const deg2rad = Math.PI / 180;
    const cos50Sq = Math.cos(50 * deg2rad) ** 2;
    const cos8Sq = Math.cos(8 * deg2rad) ** 2;

    expect(svf(vegLeafOff)).toBeCloseTo(cos50Sq, 12);
    expect(effectiveSvf(vegLeafOn)).toBe(svf(vegLeafOn));
    expect(effectiveSvf(noOccluder)).toBe(svf(noOccluder));
    expect(effectiveSvf(houseOff)).toBe(svf(houseOff));
    expect(effectiveSvf(terrainOff)).toBe(svf(terrainOff));
    expect(effectiveSvf(unknownOff)).toBe(svf(unknownOff));
    expect(effectiveSvf(vegLeafOff, { leafOffDiffuseTransmittance: 0 })).toBe(svf(vegLeafOff));

    const expectedEff = cos50Sq + 0.5 * (cos8Sq - cos50Sq);
    expect(effectiveSvf(vegLeafOff)).toBeCloseTo(expectedEff, 12);

    expect(hasVegetationOccluder(vegLeafOff)).toBe(true);
    expect(hasVegetationOccluder(houseOff)).toBe(false);
    expect(hasVegetationOccluder(noOccluder)).toBe(false);
  });

  it('transmits leaf-off vegetation while keeping structure, terrain, unknown, and leaf-on strictly opaque', () => {
    const vegOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'vegetation', 0);
    const vegOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'vegetation', 0);
    const houseOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'structure', 0);
    const terrainOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'terrain', 0);
    const unknownOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'unknown', 0);
    const bareOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50);

    const resVegOff = evaluateDay('2026-12-21', PICTON_SPOT, vegOff);
    const resVegOn = evaluateDay('2026-12-21', PICTON_SPOT, vegOn);
    const resHouse = evaluateDay('2026-12-21', PICTON_SPOT, houseOff);
    const resTerrain = evaluateDay('2026-12-21', PICTON_SPOT, terrainOff);
    const resUnknown = evaluateDay('2026-12-21', PICTON_SPOT, unknownOff);
    const resBare = evaluateDay('2026-12-21', PICTON_SPOT, bareOff);

    // Direct unobstructed sun stays strictly 0 h / shade for all 50° masks on Dec 21 (max el 22.6°)
    expect(resVegOff.directSunH).toEqual([0, 0]);
    expect(resVegOff.intervals).toEqual([]);
    expect(resVegOff.category).toBe('shade');
    expect(resVegOff.series.every((pt) => pt.lit === false)).toBe(true);

    // Structure (house), terrain, unknown, and leaf:'on' remain bit-for-bit identical to opaque baseline
    expect(resHouse).toEqual(resBare);
    expect(resTerrain).toEqual(resBare);
    expect(resUnknown).toEqual(resBare);
    expect(resVegOn).toEqual(resBare);

    // Leaf-off vegetation passes partial beam + diffuse irradiance
    expect(resVegOff.energyKWhM2.clear).toBeGreaterThan(resHouse.energyKWhM2.clear * 3);
    expect(resVegOff.peakWM2).toBeGreaterThan(resHouse.peakWM2 * 3);

    // Uncertain bin [15°, 50°]: midpoint 32.5° > Dec 21 max el 22.6°, so midpoint-obstructed
    const uncertainVeg = makeTypedMask(PICTON_SPOT.id, 'off', 15, 50, 'vegetation', 5);
    const resUncertainVeg = evaluateDay('2026-12-21', PICTON_SPOT, uncertainVeg);
    const resUncertainEvergreen = evaluateDay('2026-12-21', PICTON_SPOT, uncertainVeg, {
      leafOffBeamTransmittance: 0,
      leafOffDiffuseTransmittance: 0,
    });
    expect(resUncertainVeg.directSunH[0]).toBe(0);
    expect(resUncertainVeg.directSunH[1]).toBeGreaterThan(2);
    expect(resUncertainVeg.energyKWhM2.clear).toBeGreaterThan(
      resUncertainEvergreen.energyKWhM2.clear,
    );
  });

  it('computes clear-day December DLI range under a 50° wooded canopy over 8° terrain and blocks beam below terrainElDeg', () => {
    const woodedMask = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'vegetation', 8);

    // Condition (3) range: opaque/evergreen low end (τ = 0) vs deciduous high end (τ = 0.40/0.50)
    const evergreenRes = evaluateDay('2026-12-21', PICTON_SPOT, woodedMask, {
      leafOffBeamTransmittance: 0,
      leafOffDiffuseTransmittance: 0,
    });
    const deciduousRes = evaluateDay('2026-12-21', PICTON_SPOT, woodedMask);
    const leafOnBaseline = evaluateDay(
      '2026-12-21',
      PICTON_SPOT,
      makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'vegetation', 8),
    );

    const clearDayDecemberDliLow = evergreenRes.dliMol!;
    const clearDayDecemberDliHigh = deciduousRes.dliMol!;

    expect(evergreenRes).toEqual(leafOnBaseline);
    expect(clearDayDecemberDliLow).toBeGreaterThan(0.5);
    expect(clearDayDecemberDliLow).toBeLessThan(2.5);
    expect(clearDayDecemberDliHigh).toBeGreaterThan(clearDayDecemberDliLow * 3);
    expect(clearDayDecemberDliHigh).toBeLessThan(8.0);

    // Verify zero beam transmission below terrainElDeg (8°):
    // At 15:30 EST on Dec 21, sun el = 8.20° (> 8° terrain), whereas at 15:35 EST sun el < 8° terrain.
    // Check a point clearly below 8° (08:15 EST: el ~ 4.7°) vs solar noon (12:07 EST: el ~ 22.6°).
    const morningLowSun = sunPosition(
      '2026-12-21T08:15:00-05:00',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM,
    );
    expect(morningLowSun.elDegApparent).toBeGreaterThan(0);
    expect(morningLowSun.elDegApparent).toBeLessThan(8);

    const morningClear = clearSky('2026-12-21T08:15:00-05:00', PICTON_SPOT);
    const morningPt = deciduousRes.series.find((p) => p.t === '08:15')!;
    const effSvfVal = effectiveSvf(woodedMask);
    // Below terrainElDeg=8°, beamTrans MUST be 0, leaving only diffuse sky irradiance
    expect(morningPt.wM2).toBeCloseTo(morningClear.dhi * effSvfVal, 1);

    // If bare-earth terrain itself reaches 25° (above Dec 21 max el 22.6°), beam transmission is 0 all day
    const highTerrainUnderTrees = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'vegetation', 25);
    const highTerrainRes = evaluateDay('2026-12-21', PICTON_SPOT, highTerrainUnderTrees);
    const highTerrainNoBeam = evaluateDay('2026-12-21', PICTON_SPOT, highTerrainUnderTrees, {
      leafOffBeamTransmittance: 0,
    });
    expect(highTerrainRes).toEqual(highTerrainNoBeam);

    console.info(
      `[clear-day December DLI] wooded 50°/8° evergreen=${clearDayDecemberDliLow.toFixed(2)} mol/m²/day, deciduous=${clearDayDecemberDliHigh.toFixed(2)} mol/m²/day`,
    );
  });
});

describe('Phase 3B Solar Engine — Local terrain tilt & Condition (4) guard', () => {
  it('computes tiltedBeamCosIncidence accurately and enforces domain validation', () => {
    // Dec 21 noon-like geometry: sun el=22.6°, az=180° (due south)
    const flatCos = tiltedBeamCosIncidence(22.6, 180, 0, 180);
    const south15Cos = tiltedBeamCosIncidence(22.6, 180, 15, 180);
    const north15Cos = tiltedBeamCosIncidence(22.6, 180, 15, 0);
    const north30SelfShaded = tiltedBeamCosIncidence(22.6, 180, 30, 0);

    expect(flatCos).toBeCloseTo(Math.sin((22.6 * Math.PI) / 180), 12);
    expect(south15Cos).toBeCloseTo(Math.sin(((22.6 + 15) * Math.PI) / 180), 12);
    expect(north15Cos).toBeCloseTo(Math.sin(((22.6 - 15) * Math.PI) / 180), 12);
    expect(north30SelfShaded).toBe(0);
    expect(tiltedBeamCosIncidence(-5, 180, 15, 180)).toBe(0);

    expect(() => tiltedBeamCosIncidence(30, 180, -1, 180)).toThrow();
    expect(() => tiltedBeamCosIncidence(30, 180, 91, 180)).toThrow();
    expect(() => tiltedBeamCosIncidence(30, 180, 15, Number.NaN)).toThrow();
  });

  it('orders winter irradiance south-facing (15°, 180°) > flat > north-facing (15°, 0°)', () => {
    const openMask = makeConstantMask(PICTON_SPOT.id, 0, 0);
    const southSlope: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 180 };
    const northSlope: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 0 };

    const flatRes = evaluateDay('2026-12-21', PICTON_SPOT, openMask);
    const southRes = evaluateDay('2026-12-21', southSlope, openMask);
    const northRes = evaluateDay('2026-12-21', northSlope, openMask);

    expect(southRes.energyKWhM2.clear).toBeGreaterThan(flatRes.energyKWhM2.clear);
    expect(flatRes.energyKWhM2.clear).toBeGreaterThan(northRes.energyKWhM2.clear);
    expect(southRes.peakWM2).toBeGreaterThan(flatRes.peakWM2);
    expect(flatRes.peakWM2).toBeGreaterThan(northRes.peakWM2);

    // Ground albedo adds reflected ground radiation on tilted surfaces, zero on flat
    const southAlbedoRes = evaluateDay('2026-12-21', southSlope, openMask, {
      groundAlbedo: 0.2,
    });
    const flatAlbedoRes = evaluateDay('2026-12-21', PICTON_SPOT, openMask, {
      groundAlbedo: 0.2,
    });
    expect(southAlbedoRes.energyKWhM2.clear).toBeGreaterThan(southRes.energyKWhM2.clear);
    expect(flatAlbedoRes).toEqual(flatRes);

    // Invalid slopeDeg when aspectDeg is finite throws
    expect(() =>
      evaluateDay('2026-12-21', { ...PICTON_SPOT, slopeDeg: -2, aspectDeg: 180 }, openMask),
    ).toThrow();
    expect(() =>
      evaluateDay('2026-12-21', { ...PICTON_SPOT, slopeDeg: 95, aspectDeg: 180 }, openMask),
    ).toThrow();
  });

  it('Condition (4): treats slopeDeg=15 with missing or non-finite aspectDeg as flat bit-for-bit', () => {
    const openMask = makeConstantMask(PICTON_SPOT.id, 0, 0);
    const flatRes = evaluateDay('2026-12-21', PICTON_SPOT, openMask);
    const northRes = evaluateDay('2026-12-21', { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: 0 }, openMask);

    const missingAspectSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: undefined };
    const nanAspectSpot: Spot = { ...PICTON_SPOT, slopeDeg: 15, aspectDeg: Number.NaN };

    const missingAspectRes = evaluateDay('2026-12-21', missingAspectSpot, openMask);
    const nanAspectRes = evaluateDay('2026-12-21', nanAspectSpot, openMask);

    expect(missingAspectRes).toEqual(flatRes);
    expect(nanAspectRes).toEqual(flatRes);
    expect(missingAspectRes.energyKWhM2.clear).not.toBe(northRes.energyKWhM2.clear);
  });
});

describe('Phase 4A Solar Engine — Standing dead trees (bare_all_year)', () => {
  it('accepts bare_all_year in validateHorizonMask and resolves isTransmittingOccluder / hasTransmittingOccluder', () => {
    const bareAllYearOn = makeTypedMask(PICTON_SPOT.id, 'on', 45, 45, 'bare_all_year', 8);
    const bareAllYearOff = makeTypedMask(PICTON_SPOT.id, 'off', 45, 45, 'bare_all_year', 8);
    const vegOn = makeTypedMask(PICTON_SPOT.id, 'on', 45, 45, 'vegetation', 8);
    const vegOff = makeTypedMask(PICTON_SPOT.id, 'off', 45, 45, 'vegetation', 8);
    const houseOn = makeTypedMask(PICTON_SPOT.id, 'on', 45, 45, 'structure', 8);
    const noOcc = makeTypedMask(PICTON_SPOT.id, 'on', 45, 45);

    expect(() => validateHorizonMask(bareAllYearOn)).not.toThrow();
    expect(() => validateHorizonMask(bareAllYearOff)).not.toThrow();

    expect(isTransmittingOccluder('bare_all_year', 'on')).toBe(true);
    expect(isTransmittingOccluder('bare_all_year', 'off')).toBe(true);
    expect(isTransmittingOccluder('bare_all_year', 'unknown')).toBe(true);
    expect(isTransmittingOccluder('vegetation', 'off')).toBe(true);
    expect(isTransmittingOccluder('vegetation', 'on')).toBe(false);
    expect(isTransmittingOccluder('vegetation', 'unknown')).toBe(false);
    expect(isTransmittingOccluder('terrain', 'off')).toBe(false);
    expect(isTransmittingOccluder('structure', 'off')).toBe(false);
    expect(isTransmittingOccluder('unknown', 'off')).toBe(false);
    expect(isTransmittingOccluder(undefined, 'off')).toBe(false);

    expect(hasTransmittingOccluder(bareAllYearOn)).toBe(true);
    expect(hasTransmittingOccluder(bareAllYearOff)).toBe(true);
    expect(hasTransmittingOccluder(vegOn)).toBe(false);
    expect(hasTransmittingOccluder(vegOff)).toBe(true);
    expect(hasTransmittingOccluder(houseOn)).toBe(false);
    expect(hasTransmittingOccluder(noOcc)).toBe(false);

    // Backwards-compatible hasVegetationOccluder remains strictly 'vegetation'
    expect(hasVegetationOccluder(bareAllYearOn)).toBe(false);
    expect(hasVegetationOccluder(vegOn)).toBe(true);
    expect(hasVegetationOccluder(vegOff)).toBe(true);
  });

  it('transmits diffuse sky in effectiveSvf for bare_all_year in BOTH leaf=on and leaf=off while leaving svf() opaque', () => {
    const bareAllYearOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'bare_all_year', 8);
    const bareAllYearOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'bare_all_year', 8);
    const vegOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'vegetation', 8);
    const vegOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'vegetation', 8);
    const houseOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'structure', 8);

    const deg2rad = Math.PI / 180;
    const cos50Sq = Math.cos(50 * deg2rad) ** 2;
    const cos8Sq = Math.cos(8 * deg2rad) ** 2;
    const expectedEff = cos50Sq + DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE * (cos8Sq - cos50Sq);

    expect(svf(bareAllYearOn)).toBeCloseTo(cos50Sq, 12);
    expect(svf(bareAllYearOff)).toBeCloseTo(cos50Sq, 12);
    expect(effectiveSvf(bareAllYearOn)).toBeCloseTo(expectedEff, 12);
    expect(effectiveSvf(bareAllYearOff)).toBeCloseTo(expectedEff, 12);
    expect(effectiveSvf(bareAllYearOn)).toBeCloseTo(effectiveSvf(vegOff), 12);
    expect(effectiveSvf(vegOn)).toBe(svf(vegOn));
    expect(effectiveSvf(houseOn)).toBe(svf(houseOn));
    expect(effectiveSvf(bareAllYearOn, { leafOffDiffuseTransmittance: 0 })).toBe(svf(bareAllYearOn));

    // When terrain floor >= mask elevation, extra diffuse transmission collapses to 0
    const terrainAtTop = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'bare_all_year', 55);
    expect(effectiveSvf(terrainAtTop)).toBeCloseTo(cos50Sq, 12);
  });

  it('transmits beam & diffuse irradiance for bare_all_year year-round (Jun 21 leaf=on & Dec 21 leaf=off), respects terrainElDeg, and gives zero directSunH credit', () => {
    const deadOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'bare_all_year', 8);
    const deadOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'bare_all_year', 8);
    const vegOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'vegetation', 8);
    const vegOff = makeTypedMask(PICTON_SPOT.id, 'off', 50, 50, 'vegetation', 8);
    const houseOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'structure', 8);
    const terrainOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'terrain', 8);
    const unknownOn = makeTypedMask(PICTON_SPOT.id, 'on', 50, 50, 'unknown', 8);

    // Winter (Dec 21, leaf='off'): bare_all_year matches leaf-off vegetation
    const decDeadOff = evaluateDay('2026-12-21', PICTON_SPOT, deadOff);
    const decVegOff = evaluateDay('2026-12-21', PICTON_SPOT, vegOff);
    expect(decDeadOff).toEqual(decVegOff);
    expect(decDeadOff.directSunH).toEqual([0, 0]);
    expect(decDeadOff.category).toBe('shade');

    // Summer (Jun 21, leaf='on'): bare_all_year transmits while live vegetation & structures stay opaque!
    const junDeadOn = evaluateDay('2026-06-21', PICTON_SPOT, deadOn);
    const junDeadOpaque = evaluateDay('2026-06-21', PICTON_SPOT, deadOn, {
      leafOffBeamTransmittance: 0,
      leafOffDiffuseTransmittance: 0,
    });
    const junVegOn = evaluateDay('2026-06-21', PICTON_SPOT, vegOn);
    const junHouseOn = evaluateDay('2026-06-21', PICTON_SPOT, houseOn);
    const junTerrainOn = evaluateDay('2026-06-21', PICTON_SPOT, terrainOn);
    const junUnknownOn = evaluateDay('2026-06-21', PICTON_SPOT, unknownOn);

    // Live vegetation, structure, terrain, and unknown are bit-for-bit identical to opaque baseline in summer
    expect(junVegOn).toEqual(junDeadOpaque);
    expect(junHouseOn).toEqual(junDeadOpaque);
    expect(junTerrainOn).toEqual(junDeadOpaque);
    expect(junUnknownOn).toEqual(junDeadOpaque);

    // bare_all_year keeps unobstructed directSunH / intervals / lit / category identical to opaque!
    expect(junDeadOn.directSunH).toEqual(junDeadOpaque.directSunH);
    expect(junDeadOn.intervals).toEqual(junDeadOpaque.intervals);
    expect(junDeadOn.category).toBe(junDeadOpaque.category);
    expect(junDeadOn.series.map((p) => p.lit)).toEqual(junDeadOpaque.series.map((p) => p.lit));

    // Meanwhile irradiance & DLI increase substantially from bare-branch filtered beam + diffuse
    expect(junDeadOn.energyKWhM2.clear).toBeGreaterThan(junDeadOpaque.energyKWhM2.clear);
    expect(junDeadOn.dliMol!).toBeGreaterThan(junDeadOpaque.dliMol!);

    // Strictly zero partial credit in directSunH or category even with high-elevation 75° bare_all_year canopy in June
    const tallDeadSummer = makeTypedMask(PICTON_SPOT.id, 'on', 75, 75, 'bare_all_year', 8);
    const junTallDead = evaluateDay('2026-06-21', PICTON_SPOT, tallDeadSummer);
    expect(junTallDead.directSunH).toEqual([0, 0]);
    expect(junTallDead.intervals).toEqual([]);
    expect(junTallDead.category).toBe('shade');
    expect(junTallDead.series.every((p) => p.lit === false)).toBe(true);
    expect(junTallDead.dliMol!).toBeGreaterThan(15);

    // Beam transmission stays strictly 0 below terrainElDeg (8°) even under bare_all_year in summer
    const morningLow = sunPosition(
      '2026-06-21T06:00:00-04:00',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM,
    );
    expect(morningLow.elDegApparent).toBeGreaterThan(0);
    expect(morningLow.elDegApparent).toBeLessThan(8);
    const morningClear = clearSky('2026-06-21T06:00:00-04:00', PICTON_SPOT);
    const morningPt = junDeadOn.series.find((p) => p.t === '06:00')!;
    expect(morningPt.wM2).toBeCloseTo(morningClear.dhi * effectiveSvf(deadOn), 1);

    // Mixed-bin mask: east (45..134°) bare_all_year, south (135..224°) vegetation, west (225..314°) structure
    const makeMixed = (leaf: 'on' | 'off'): HorizonMask => ({
      spotId: PICTON_SPOT.id,
      leaf,
      binDeg: 1,
      lo: Array.from({ length: HORIZON_MASK_BINS }, () => 50),
      hi: Array.from({ length: HORIZON_MASK_BINS }, () => 50),
      occluder: Array.from({ length: HORIZON_MASK_BINS }, (_, a) =>
        a >= 45 && a < 135
          ? 'bare_all_year'
          : a >= 135 && a < 225
            ? 'vegetation'
            : a >= 225 && a < 315
              ? 'structure'
              : 'terrain',
      ),
      terrainElDeg: Array.from({ length: HORIZON_MASK_BINS }, () => 8),
    });

    const mixedOn = evaluateDay('2026-06-21', PICTON_SPOT, makeMixed('on'));
    const mixedOff = evaluateDay('2026-06-21', PICTON_SPOT, makeMixed('off'));
    // In leaf='on', morning east dead trees transmit (09:00 EDT ~ az 89° in [45, 134]) while afternoon west structure (16:30 EDT ~ az 261° in [225, 314]) is opaque
    const mixedOnEast = mixedOn.series.find((p) => p.t === '09:00')!;
    const opaqueEast = junDeadOpaque.series.find((p) => p.t === '09:00')!;
    const mixedOnWest = mixedOn.series.find((p) => p.t === '16:30')!;
    const clearWest = clearSky('2026-06-21T16:30:00-04:00', PICTON_SPOT);
    expect(mixedOnEast.wM2).toBeGreaterThan(opaqueEast.wM2 + 100);
    expect(mixedOnWest.wM2).toBeCloseTo(clearWest.dhi * effectiveSvf(makeMixed('on')), 1);
    // In leaf='off', south vegetation bins also open up for beam + diffuse
    expect(mixedOff.energyKWhM2.clear).toBeGreaterThan(mixedOn.energyKWhM2.clear);
  });
});
