import { describe, expect, it } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type DayResult,
  type HorizonMask,
  type Observation,
  type Spot,
} from '../contracts/types';
import pictonFixture from '../contracts/fixtures/picton_reference.json';

describe('contracts & reference fixtures', () => {
  it('exposes the 360-bin horizon mask constant and core SPEC §7 types', () => {
    const spot: Spot = {
      id: 'picton-open',
      lat: pictonFixture.site.lat,
      lon: pictonFixture.site.lon,
      elevM: pictonFixture.site.elevation_m,
      tz: pictonFixture.site.tz,
      heightAboveGroundM: 0,
    };

    const mask: HorizonMask = {
      spotId: spot.id,
      leaf: 'on',
      binDeg: 1,
      lo: Array.from({ length: HORIZON_MASK_BINS }, () => 0),
      hi: Array.from({ length: HORIZON_MASK_BINS }, () => 90),
    };

    const obs: Observation = {
      spotId: spot.id,
      utc: '2026-06-21T17:10:00Z',
      sunAzDeg: 179.721,
      sunElDeg: 69.434,
      kind: 'lit',
      confidence: 0.95,
      leaf: 'on',
      source: { photoId: 'photo-1' },
    };

    const day: DayResult = {
      date: '2026-06-21',
      directSunH: [0, 15.4],
      intervals: [],
      energyKWhM2: { clear: 8.12 },
      peakWM2: 927.6,
      peakAt: '13:10',
      series: [],
      category: 'uncertain',
    };

    expect(mask.lo).toHaveLength(360);
    expect(mask.hi).toHaveLength(360);
    expect(obs.spotId).toBe(spot.id);
    expect(day.date).toBe('2026-06-21');
  });

  it('keeps picton_reference.json intact with solar positions, daily summaries, and scenarios', () => {
    expect(pictonFixture.site.name).toBe('Picton, ON');
    expect(pictonFixture.solar_position.length).toBeGreaterThanOrEqual(10);
    expect(pictonFixture.daily).toHaveLength(3);
    expect(pictonFixture.scenarios).toHaveLength(2);
  });
});
