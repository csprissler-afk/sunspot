import { describe, expect, it } from 'vitest';
import type { HorizonMask, Spot } from '../../contracts/types.ts';
import {
  compareGroundTruthEntry,
  computeSevenDayForecast,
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
