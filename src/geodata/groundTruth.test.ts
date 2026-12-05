import { describe, expect, it } from 'vitest';
import type { HorizonMask, OccluderKind, Spot } from '../../contracts/types.ts';
import { clearSky, effectiveSvf, sunPosition } from '../engine/index.ts';
import {
  compareGroundTruthEntry,
  computeSevenDayForecast,
  estimateTauBeamFromLightMeter,
  formatGroundTruthReport,
  localDateTimeToUtcIso,
} from './groundTruth.ts';
import type { GroundTruthEntry } from './types.ts';

const PICTON_SPOT: Spot = {
  id: 'south-edge',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

function makeWallMask(spotId: string, westDeg: number, eastDeg: number): HorizonMask {
  const lo = new Array<number>(360).fill(0);
  const hi = new Array<number>(360).fill(0);
  for (let az = 0; az < 360; az++) {
    if (az >= 225 && az <= 315) {
      lo[az] = Math.max(0, westDeg - 2);
      hi[az] = westDeg + 2;
    } else if (az >= 45 && az <= 135) {
      lo[az] = Math.max(0, eastDeg - 2);
      hi[az] = eastDeg + 2;
    }
  }
  return { spotId, leaf: 'off', binDeg: 1, lo, hi };
}

describe('groundTruth validator (two-timestamp dappled/clear transitions)', () => {
  it('resolves EDT/EST local wall clock times to UTC cleanly', () => {
    const edt = localDateTimeToUtcIso('2026-06-21', '13:10', 'America/Toronto');
    expect(edt).toBe('2026-06-21T17:10:00.000Z');
    const est = localDateTimeToUtcIso('2026-12-21', '12:07', 'America/Toronto');
    expect(est).toBe('2026-12-21T17:07:00.000Z');
  });

  it('computes errors vs both dappled & clear-sun times and flags bare-branch transmission', () => {
    const mask = makeWallMask(PICTON_SPOT.id, 30, 20);
    // First compute predicted arrival/departure on 2026-09-22 so we can test bracketing windows
    const probeForecast = computeSevenDayForecast(PICTON_SPOT, mask, '2026-09-22', 1);
    const predArr = probeForecast[0]!.predictedArrive!;
    const predDep = probeForecast[0]!.predictedLeave!;

    const toMin = (hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return h! * 60 + m!;
    };
    const toHhMm = (min: number) =>
      `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

    const entry: GroundTruthEntry = {
      id: 'gt-1',
      spotId: PICTON_SPOT.id,
      date: '2026-09-22',
      arrival: {
        firstDappled: toHhMm(toMin(predArr) - 10),
        clearSun: toHhMm(toMin(predArr) + 15),
      },
      departure: {
        clearSunEnds: toHhMm(toMin(predDep) - 12),
        lastDappled: toHhMm(toMin(predDep) + 8),
      },
      skyCondition: 'clear',
    };

    const comp = compareGroundTruthEntry(PICTON_SPOT, mask, entry);
    expect(comp.arrival.errVsDappledMin).toBe(10);
    expect(comp.arrival.errVsClearSunMin).toBe(-15);
    expect(comp.arrival.consistentWithBareBranchTransmission).toBe(true);
    expect(comp.arrival.status).toBe('consistent with bare-branch transmission');
    expect(comp.arrival.impliedElDeltaVsDappledDeg).toBeLessThan(0);
    expect(comp.arrival.impliedElDeltaVsClearSunDeg).toBeGreaterThan(0);

    expect(comp.departure.errVsClearSunMin).toBe(12);
    expect(comp.departure.errVsDappledMin).toBe(-8);
    expect(comp.departure.consistentWithBareBranchTransmission).toBe(true);
    expect(comp.departure.status).toBe('consistent with bare-branch transmission');

    const md = formatGroundTruthReport([comp]);
    expect(md).toContain('consistent with bare-branch transmission');
    expect(md).toContain('+10 min');
    expect(md).toContain('-15 min');
  });

  it('flags predictions outside the dappled..clear-sun window as earlier or later', () => {
    const mask = makeWallMask(PICTON_SPOT.id, 0, 0); // open sky on Jun 21
    const entry: GroundTruthEntry = {
      id: 'gt-2',
      spotId: PICTON_SPOT.id,
      date: '2026-06-21',
      arrival: { firstDappled: '08:00', clearSun: '08:20' },
      departure: { clearSunEnds: '17:00', lastDappled: '17:20' },
      skyCondition: 'clear',
    };

    const comp = compareGroundTruthEntry(PICTON_SPOT, mask, entry);
    expect(comp.arrival.consistentWithBareBranchTransmission).toBe(false);
    expect(comp.arrival.status).toBe('earlier than window');
    expect(comp.arrival.errVsDappledMin!).toBeLessThan(0);

    expect(comp.departure.consistentWithBareBranchTransmission).toBe(false);
    expect(comp.departure.status).toBe('later than window');
    expect(comp.departure.errVsDappledMin!).toBeGreaterThan(0);
  });

  it('generates 7 consecutive forecast days with arrive/leave times and labels zero clear-sun days', () => {
    const mask = makeWallMask(PICTON_SPOT.id, 25, 15);
    const rows = computeSevenDayForecast(PICTON_SPOT, mask, '2026-05-01', 7);
    expect(rows).toHaveLength(7);
    expect(rows[0]!.date).toBe('2026-05-01');
    expect(rows[6]!.date).toBe('2026-05-07');
    for (const r of rows) {
      expect(r.predictedArrive).toMatch(/^\d{2}:\d{2}$/);
      expect(r.predictedLeave).toMatch(/^\d{2}:\d{2}$/);
      expect(r.directSunH[0]).toBeLessThanOrEqual(r.directSunH[1]);
      expect(r.statusLabel).toBeUndefined();
    }

    const shadedMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(360).fill(75),
      hi: new Array<number>(360).fill(75),
    };
    const zeroRows = computeSevenDayForecast(PICTON_SPOT, shadedMask, '2026-11-29', 3);
    expect(zeroRows).toHaveLength(3);
    for (const r of zeroRows) {
      expect(r.directSunH).toEqual([0, 0]);
      expect(r.predictedArrive).toBeNull();
      expect(r.statusLabel).toBe('no clear-sun hours (leaf-on Oct 2022 lidar)');
    }
  });
});

describe('Post-3B filtered bare-branch forecast & light-meter tau_beam calibration', () => {
  it('computes filtered arrive/leave, filteredHours, and [evergreen, deciduous] energy/DLI for Dec 8–10 leaf-off vegetation vs opaque structure/terrain', () => {
    const buildMask = (
      leaf: 'on' | 'off',
      occluderKind: OccluderKind,
      maskDeg: number,
      terrainDeg: number,
    ): HorizonMask => ({
      spotId: PICTON_SPOT.id,
      leaf,
      binDeg: 1,
      lo: new Array<number>(360).fill(maskDeg),
      hi: new Array<number>(360).fill(maskDeg),
      occluder: new Array<OccluderKind>(360).fill(occluderKind),
      terrainElDeg: new Array<number>(360).fill(terrainDeg),
    });

    // Dec 8–10: max solar elevation at Picton is ~23.2°, so 35° vegetation blocks all clear sun,
    // while sun clears 8° bare-earth terrain for ~5.5+ hours of bare-branch filtered light.
    const vegOffMask = buildMask('off', 'vegetation', 35, 8);
    const vegRows = computeSevenDayForecast(PICTON_SPOT, vegOffMask, '2026-12-08', 3);
    expect(vegRows).toHaveLength(3);
    expect(vegRows[1]!.date).toBe('2026-12-09');
    for (const r of vegRows) {
      expect(r.predictedArrive).toBeNull();
      expect(r.predictedLeave).toBeNull();
      expect(r.directSunH).toEqual([0, 0]);
      expect(r.filteredArrive).toMatch(/^\d{2}:\d{2}$/);
      expect(r.filteredLeave).toMatch(/^\d{2}:\d{2}$/);
      expect(r.filteredArrive! < r.filteredLeave!).toBe(true);
      expect(r.filteredHours).toBeGreaterThan(4.0);
      expect(r.clearEnergyRangeKWhM2[0]).toBeGreaterThan(0);
      expect(r.clearEnergyRangeKWhM2[1]).toBeGreaterThan(r.clearEnergyRangeKWhM2[0]);
      expect(r.clearDliRangeMol[0]).toBeCloseTo(r.clearEnergyRangeKWhM2[0] * 7.2, 0);
      expect(r.clearDliRangeMol[1]).toBeGreaterThan(r.clearDliRangeMol[0]);
    }

    // Same geometry tagged 'structure' or 'terrain' or leaf 'on' -> strictly opaque, zero filtered window
    for (const opaqueMask of [
      buildMask('off', 'structure', 35, 8),
      buildMask('off', 'terrain', 35, 35),
      buildMask('on', 'vegetation', 35, 8),
    ]) {
      const opaqueRows = computeSevenDayForecast(PICTON_SPOT, opaqueMask, '2026-12-09', 1);
      const r = opaqueRows[0]!;
      expect(r.filteredArrive).toBeNull();
      expect(r.filteredLeave).toBeNull();
      expect(r.filteredHours).toBe(0);
      expect(r.clearEnergyRangeKWhM2[0]).toBe(r.clearEnergyRangeKWhM2[1]);
      expect(r.clearDliRangeMol[0]).toBe(r.clearDliRangeMol[1]);
    }

    // Mixed clear + filtered day (East/West 35° vegetation over 5° terrain, open South) ->
    // filtered window wraps clear-sun window (filteredArrive < predictedArrive < predictedLeave < filteredLeave)
    const ewLo = new Array<number>(360).fill(0);
    const ewHi = new Array<number>(360).fill(0);
    const ewOccl = new Array<OccluderKind>(360).fill('terrain');
    const ewTerr = new Array<number>(360).fill(0);
    for (let az = 0; az < 360; az++) {
      if ((az >= 45 && az <= 150) || (az >= 210 && az <= 315)) {
        ewLo[az] = 35;
        ewHi[az] = 35;
        ewOccl[az] = 'vegetation';
        ewTerr[az] = 5;
      }
    }
    const mixedRow = computeSevenDayForecast(
      PICTON_SPOT,
      { spotId: PICTON_SPOT.id, leaf: 'off', binDeg: 1, lo: ewLo, hi: ewHi, occluder: ewOccl, terrainElDeg: ewTerr },
      '2026-12-09',
      1,
    )[0]!;
    expect(mixedRow.predictedArrive).not.toBeNull();
    expect(mixedRow.predictedLeave).not.toBeNull();
    expect(mixedRow.filteredArrive).not.toBeNull();
    expect(mixedRow.filteredLeave).not.toBeNull();
    expect(mixedRow.filteredArrive! < mixedRow.predictedArrive!).toBe(true);
    expect(mixedRow.filteredLeave! > mixedRow.predictedLeave!).toBe(true);
    expect(mixedRow.filteredHours).toBeGreaterThan(0);
    expect(mixedRow.clearEnergyRangeKWhM2[1]).toBeGreaterThan(mixedRow.clearEnergyRangeKWhM2[0]);
  });

  it('estimates tau_beam via diffuse subtraction, clear-sky deconvolution, and raw-ratio fallback with validation', () => {
    // 1. Diffuse-subtracted method: (12400 - 3200) / (28000 - 3200) = 9200 / 24800 = 0.370967...
    const diffSub = estimateTauBeamFromLightMeter({
      time: '12:15',
      unit: 'lux',
      openReading: 28000,
      underCanopyReading: 12400,
      ambientShadeReading: 3200,
    });
    expect(diffSub.method).toBe('diffuse-subtracted');
    expect(diffSub.rawRatio).toBeCloseTo(12400 / 28000, 3);
    expect(diffSub.tauBeamEst).toBeCloseTo(9200 / 24800, 3);
    expect(diffSub.deltaVsDefault).toBeCloseTo(diffSub.tauBeamEst - 0.4, 3);

    // Clamps cleanly to [0, 1]
    const clampLo = estimateTauBeamFromLightMeter({
      openReading: 1000,
      underCanopyReading: 50,
      ambientShadeReading: 200,
    });
    expect(clampLo.tauBeamEst).toBe(0);
    expect(clampLo.deltaVsDefault).toBeCloseTo(-0.4, 3);

    const clampHi = estimateTauBeamFromLightMeter({
      openReading: 1000,
      underCanopyReading: 1050,
      ambientShadeReading: 200,
    });
    expect(clampHi.tauBeamEst).toBe(1);
    expect(clampHi.deltaVsDefault).toBeCloseTo(0.6, 3);

    // 2. Clear-sky deconvolution on Dec 9 12:00 EST at Picton under a 35° vegetation leaf-off mask
    const vegOffMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'off',
      binDeg: 1,
      lo: new Array<number>(360).fill(35),
      hi: new Array<number>(360).fill(35),
      occluder: new Array<OccluderKind>(360).fill('vegetation'),
      terrainElDeg: new Array<number>(360).fill(8),
    };
    const dec9Utc = localDateTimeToUtcIso('2026-12-09', '12:00', PICTON_SPOT.tz);
    const pos = sunPosition(dec9Utc, PICTON_SPOT.lat, PICTON_SPOT.lon, PICTON_SPOT.elevM);
    const irr = clearSky(dec9Utc, {
      lat: PICTON_SPOT.lat,
      lon: PICTON_SPOT.lon,
      elevM: PICTON_SPOT.elevM,
    });
    const cosZ = Math.cos(((90 - pos.elDegApparent) * Math.PI) / 180);
    const eff = effectiveSvf(vegOffMask);
    const trueTau = 0.45;
    const synthOpenWM2 = irr.dni * cosZ + irr.dhi;
    const synthCanopyWM2 = trueTau * irr.dni * cosZ + eff * irr.dhi;

    const deconv = estimateTauBeamFromLightMeter(
      {
        time: '12:00',
        unit: 'W/m2',
        openReading: synthOpenWM2,
        underCanopyReading: synthCanopyWM2,
      },
      { spot: PICTON_SPOT, date: '2026-12-09', mask: vegOffMask },
    );
    expect(deconv.method).toBe('clear-sky-deconvolved');
    expect(deconv.tauBeamEst).toBeCloseTo(trueTau, 3);
    expect(deconv.deltaVsDefault).toBeCloseTo(0.05, 3);
    expect(deconv.effectiveDiffuseSvf).toBeCloseTo(eff, 3);

    // 3. Raw-ratio fallback when neither ambientShadeReading nor clear-sky context is given
    const rawOnly = estimateTauBeamFromLightMeter({
      openReading: 20000,
      underCanopyReading: 9600,
    });
    expect(rawOnly.method).toBe('raw-ratio');
    expect(rawOnly.tauBeamEst).toBeCloseTo(0.48, 3);
    expect(rawOnly.deltaVsDefault).toBeCloseTo(0.08, 3);

    // 4. Twilight fallback to raw-ratio when DNI*cosZ <= 10 W/m2
    const twilight = estimateTauBeamFromLightMeter(
      { time: '16:40', openReading: 100, underCanopyReading: 40 },
      { spot: PICTON_SPOT, date: '2026-12-09', mask: vegOffMask },
    );
    expect(twilight.method).toBe('raw-ratio');
    expect(twilight.tauBeamEst).toBeCloseTo(0.4, 3);

    // 5. Validation errors
    expect(() =>
      estimateTauBeamFromLightMeter({ openReading: 0, underCanopyReading: 10 }),
    ).toThrow(/openReading/);
    expect(() =>
      estimateTauBeamFromLightMeter({ openReading: 1000, underCanopyReading: -5 }),
    ).toThrow(/underCanopyReading/);
    expect(() =>
      estimateTauBeamFromLightMeter({
        openReading: 1000,
        underCanopyReading: 400,
        ambientShadeReading: -1,
      }),
    ).toThrow(/ambientShadeReading/);
    expect(() =>
      estimateTauBeamFromLightMeter({
        openReading: 1000,
        underCanopyReading: 400,
        ambientShadeReading: 1000,
      }),
    ).toThrow(/ambientShadeReading/);

    // 6. Integration in compareGroundTruthEntry + formatGroundTruthReport
    const compWithMeter = compareGroundTruthEntry(PICTON_SPOT, vegOffMask, {
      id: 'dec9-meter',
      spotId: PICTON_SPOT.id,
      date: '2026-12-09',
      arrival: { firstDappled: '08:30' },
      skyCondition: 'clear',
      lightMeter: {
        time: '12:15',
        unit: 'lux',
        openReading: 30000,
        underCanopyReading: 15000,
        ambientShadeReading: 3000,
      },
    });
    expect(compWithMeter.lightMeterCalibration).toBeDefined();
    expect(compWithMeter.lightMeterCalibration!.tauBeamEst).toBeCloseTo(12000 / 27000, 3);
    const md = formatGroundTruthReport([compWithMeter]);
    expect(md).toContain('Light-Meter τ_beam Calibration');
    expect(md).toContain('diffuse-subtracted');
  });

  it('computes Jun 21 Summer Solstice baseline with leaf-on mask and zero filtered bare-branch hours', () => {
    // At lat ~44.0°, Jun 21 peak solar elevation reaches ~69.4°, so sun clears a 35° treeline for many hours.
    const vegOnMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'on',
      binDeg: 1,
      lo: new Array<number>(360).fill(35),
      hi: new Array<number>(360).fill(35),
      occluder: new Array<OccluderKind>(360).fill('vegetation'),
      terrainElDeg: new Array<number>(360).fill(5),
    };

    const rows = computeSevenDayForecast(PICTON_SPOT, vegOnMask, '2026-06-21', 1);
    expect(rows).toHaveLength(1);
    const solstice = rows[0]!;
    expect(solstice.date).toBe('2026-06-21');
    expect(solstice.predictedArrive).toMatch(/^\d{2}:\d{2}$/);
    expect(solstice.predictedLeave).toMatch(/^\d{2}:\d{2}$/);
    expect(solstice.directSunH[0]).toBeGreaterThan(5);
    expect(solstice.filteredArrive).toBeNull();
    expect(solstice.filteredLeave).toBeNull();
    expect(solstice.filteredHours).toBe(0);
    expect(solstice.clearEnergyRangeKWhM2[0]).toBeGreaterThan(3);
    expect(solstice.clearEnergyRangeKWhM2[0]).toBe(solstice.clearEnergyRangeKWhM2[1]);
    expect(solstice.clearDliRangeMol[0]).toBe(solstice.clearDliRangeMol[1]);
  });

  it('transmits bare_all_year filtered light in BOTH Jun 21 (leaf=on) and Dec 9 (leaf=off) while leaf-on vegetation stays opaque', () => {
    // 55° horizon over 5° bare earth: in June peak sun (~69.4°) clears 55° around midday, while morning/afternoon (5°..55°) pass through branches.
    const deadOnMask: HorizonMask = {
      spotId: PICTON_SPOT.id,
      leaf: 'on',
      binDeg: 1,
      lo: new Array<number>(360).fill(55),
      hi: new Array<number>(360).fill(55),
      occluder: new Array<OccluderKind>(360).fill('bare_all_year'),
      terrainElDeg: new Array<number>(360).fill(5),
    };
    const deadOffMask: HorizonMask = {
      ...deadOnMask,
      leaf: 'off',
    };
    const vegOnMask: HorizonMask = {
      ...deadOnMask,
      occluder: new Array<OccluderKind>(360).fill('vegetation'),
    };

    const junDead = computeSevenDayForecast(PICTON_SPOT, deadOnMask, '2026-06-21', 1)[0]!;
    const junVeg = computeSevenDayForecast(PICTON_SPOT, vegOnMask, '2026-06-21', 1)[0]!;
    const decDead = computeSevenDayForecast(PICTON_SPOT, deadOffMask, '2026-12-09', 1)[0]!;

    // June (leaf='on'): dead trees activate bare-branch filtered hours & diverge [evg, dec] energy/DLI!
    expect(junDead.filteredArrive).toMatch(/^\d{2}:\d{2}$/);
    expect(junDead.filteredLeave).toMatch(/^\d{2}:\d{2}$/);
    expect(junDead.filteredArrive! < junDead.predictedArrive!).toBe(true);
    expect(junDead.filteredLeave! > junDead.predictedLeave!).toBe(true);
    expect(junDead.filteredHours).toBeGreaterThan(5);
    expect(junDead.clearEnergyRangeKWhM2[1]).toBeGreaterThan(junDead.clearEnergyRangeKWhM2[0]);
    expect(junDead.clearDliRangeMol[1]).toBeGreaterThan(junDead.clearDliRangeMol[0]);

    // Direct unobstructed hours stay identical to opaque live trees of same horizon height
    expect(junDead.directSunH).toEqual(junVeg.directSunH);
    expect(junVeg.filteredHours).toBe(0);
    expect(junVeg.filteredArrive).toBeNull();
    expect(junVeg.clearEnergyRangeKWhM2[0]).toBe(junVeg.clearEnergyRangeKWhM2[1]);

    // December (leaf='off'): dead trees also transmit bare-branch light
    expect(decDead.filteredHours).toBeGreaterThan(4);
    expect(decDead.clearEnergyRangeKWhM2[1]).toBeGreaterThan(decDead.clearEnergyRangeKWhM2[0]);
  });
});
