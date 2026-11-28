import { describe, expect, it } from 'vitest';
import type { Observation, Spot } from '@contracts/types';
import { evaluateDay, seasonSummary, svf } from '@src/engine';
import {
  applyObservationsToMask,
  createEmptyHorizonMask,
  evaluateSeasonMaskCoverage,
} from './maskUpdater';
import { buildSeasonViewModel } from './seasonPresenter';

const PICTON: Spot = {
  id: 'picton-test',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

describe('maskUpdater & seasonPresenter engine integration', () => {
  it('updates lit/shaded bounds per leaf state and ignores dappled (< 0.5) & nighttime observations', () => {
    const observations: Observation[] = [
      {
        spotId: PICTON.id,
        utc: '2026-06-21T17:10:00Z',
        sunAzDeg: 180.0,
        sunElDeg: 69.4,
        kind: 'lit',
        confidence: 0.9,
        leaf: 'on',
        source: { photoId: 'p1' },
      },
      {
        spotId: PICTON.id,
        utc: '2026-09-22T17:01:00Z',
        sunAzDeg: 180.2,
        sunElDeg: 46.1,
        kind: 'shaded',
        confidence: 0.88,
        leaf: 'on',
        source: { photoId: 'p2' },
      },
      {
        spotId: PICTON.id,
        utc: '2026-07-01T17:10:00Z',
        sunAzDeg: 180.0,
        sunElDeg: 20.0,
        kind: 'lit',
        confidence: 0.42, // dappled -> ignored!
        leaf: 'on',
        source: { photoId: 'p-dapple' },
      },
      {
        spotId: PICTON.id,
        utc: '2026-06-21T04:00:00Z',
        sunAzDeg: 15.0,
        sunElDeg: -10.0, // night -> ignored!
        kind: 'shaded',
        confidence: 0.95,
        leaf: 'on',
        source: { photoId: 'p-night' },
      },
      {
        spotId: PICTON.id,
        utc: '2026-03-20T17:16:00Z',
        sunAzDeg: 180.0,
        sunElDeg: 46.0,
        kind: 'lit',
        confidence: 0.92,
        leaf: 'off',
        source: { photoId: 'p-spring' },
      },
    ];

    const res = applyObservationsToMask(PICTON.id, observations);
    expect(res.appliedCount).toBe(3);
    expect(res.ignoredLowConfidenceCount).toBe(1);
    expect(res.ignoredNightCount).toBe(1);

    expect(res.leafOnMask.lo[180]).toBeCloseTo(46.1, 2);
    expect(res.leafOnMask.hi[180]).toBeCloseTo(69.4, 2);
    expect(res.leafOnMask.lo[15]).toBe(0);
    expect(res.leafOffMask.hi[180]).toBeCloseTo(46.0, 2);
    expect(res.leafOffMask.lo[180]).toBe(0);

    // Feeds /src/engine without validation errors
    const day = evaluateDay('2026-06-21', PICTON, res.leafOnMask);
    expect(day.date).toBe('2026-06-21');
    expect(day.directSunH[1]).toBeGreaterThanOrEqual(day.directSunH[0]);
  });

  it('safely resolves conflicting bin observations without violating lo <= hi', () => {
    const conflicting: Observation[] = [
      {
        spotId: PICTON.id,
        utc: '2026-06-21T17:10:00Z',
        sunAzDeg: 180,
        sunElDeg: 30,
        kind: 'lit',
        confidence: 0.65,
        leaf: 'on',
        source: { photoId: 'a' },
      },
      {
        spotId: PICTON.id,
        utc: '2026-06-21T17:12:00Z',
        sunAzDeg: 180,
        sunElDeg: 50,
        kind: 'shaded',
        confidence: 0.92,
        leaf: 'on',
        source: { photoId: 'b' },
      },
    ];

    const res = applyObservationsToMask(PICTON.id, conflicting);
    expect(res.conflicts).toHaveLength(1);
    expect(res.leafOnMask.lo[180]!).toBeLessThanOrEqual(res.leafOnMask.hi[180]!);
    expect(() => svf(res.leafOnMask)).not.toThrow();
  });

  it('evaluates SPEC §2 "enough photos" <= 5 deg sun-path coverage and integrates with Picton reference scenarios', () => {
    const empty = createEmptyHorizonMask(PICTON.id, 'on');
    const emptyCov = evaluateSeasonMaskCoverage(PICTON, empty, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
    });
    expect(emptyCov.hasEnoughPhotos).toBe(false);
    expect(emptyCov.narrowedBinsCount).toBe(0);
    expect(emptyCov.suggestedWindowsPlain.length).toBeGreaterThan(0);

    // Reconstruct the Picton 7 m west wall scenario via synthetic observations (narrowed to 2 deg)
    const wallMask = createEmptyHorizonMask(PICTON.id, 'on');
    for (let a = 0; a < 360; a++) {
      const cosDiff = Math.cos(((a - 270) * Math.PI) / 180);
      const maskEl = cosDiff > 0 ? (Math.atan((7 * cosDiff) / 8) * 180) / Math.PI : 0;
      wallMask.lo[a] = Math.max(0, maskEl - 1);
      wallMask.hi[a] = Math.min(90, maskEl + 1);
    }

    const cov = evaluateSeasonMaskCoverage(PICTON, wallMask, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
    });
    expect(cov.hasEnoughPhotos).toBe(true);
    expect(cov.coverageFraction).toBe(1);

    const vm = buildSeasonViewModel(PICTON, wallMask, wallMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    expect(vm.day.directSunH[0]).toBeGreaterThan(10.5);
    expect(vm.dayTypicalEnergyKWhM2).toBeLessThan(vm.day.energyKWhM2.clear);
    expect(vm.overallCategory).toBe('full sun');

    const season = seasonSummary(PICTON, wallMask, '2026-05-01', '2026-09-30');
    expect(season.weeks.length).toBeGreaterThan(15);
  });
});
