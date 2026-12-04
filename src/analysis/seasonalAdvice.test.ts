import { describe, expect, it } from 'vitest';
import type { HorizonMask, Spot } from '@contracts/types';
import { azToBin, sunPosition } from '@src/engine';
import {
  clusterGapBinsByAzimuth,
  computeSeasonalPhotoAdvice,
  createEmptyHorizonMask,
  evaluateSeasonMaskCoverage,
  findLocalDayStartMs,
} from './maskUpdater';
import type { UnnarrowedBinInfo } from './types';

const PICTON_44N: Spot = {
  id: 'picton-44n',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

const TEST_DATES = ['2026-11-29', '2026-06-21', '2026-03-15'] as const;

function makePhotosOnlyNearEmptyMask(): HorizonMask {
  // Photos-only mask with 1 midday observation narrowing only a few south bins (178..182)
  const mask = createEmptyHorizonMask(PICTON_44N.id, 'on');
  for (let a = 178; a <= 182; a++) {
    mask.lo[a] = 10;
    mask.hi[a] = 12;
  }
  return mask;
}

function makeEveningNwGapMask(): HorizonMask {
  const mask = createEmptyHorizonMask(PICTON_44N.id, 'on');
  mask.lo.fill(0);
  mask.hi.fill(0);
  for (let a = 255; a <= 300; a++) {
    mask.lo[a] = 0;
    mask.hi[a] = 90;
  }
  return mask;
}

function makeMorningNeAndEveningNwMask(): HorizonMask {
  const mask = createEmptyHorizonMask(PICTON_44N.id, 'on');
  mask.lo.fill(0);
  mask.hi.fill(0);
  for (let a = 60; a <= 105; a++) {
    mask.lo[a] = 0;
    mask.hi[a] = 90;
  }
  for (let a = 255; a <= 300; a++) {
    mask.lo[a] = 0;
    mask.hi[a] = 90;
  }
  return mask;
}

function makeMiddaySouthGapMask(): HorizonMask {
  const mask = createEmptyHorizonMask(PICTON_44N.id, 'on');
  mask.lo.fill(0);
  mask.hi.fill(0);
  for (let a = 175; a <= 185; a++) {
    mask.lo[a] = 63;
    mask.hi[a] = 69.5;
  }
  return mask;
}

function verifyPairOccursInCluster(
  spot: Spot,
  mask: HorizonMask,
  clusterBins: ReadonlySet<number>,
  month: number,
  minuteOfDay: number,
  year = 2026,
): boolean {
  const mm = String(month).padStart(2, '0');
  for (const day of [1, 11, 21]) {
    const dd = String(day).padStart(2, '0');
    const dateStr = `${year}-${mm}-${dd}`;
    const startMs = findLocalDayStartMs(dateStr, spot.tz);
    for (let offset = -15; offset <= 15; offset++) {
      const m = minuteOfDay + offset;
      if (m < 0 || m >= 1440) continue;
      const tMs = startMs + m * 60_000;
      const pos = sunPosition(
        new Date(tMs).toISOString(),
        spot.lat,
        spot.lon,
        spot.elevM ?? 0,
      );
      if (pos.elDegApparent <= 0) continue;
      const bin = azToBin(pos.azDeg);
      if (!clusterBins.has(bin)) continue;
      const lo = mask.lo[bin]!;
      const hi = mask.hi[bin]!;
      if (pos.elDegApparent > lo && pos.elDegApparent <= hi) {
        return true;
      }
    }
  }
  return false;
}

describe('Phase 3B Bug 1: clustered seasonal photo advice & joint (month, time) verification', () => {
  it('clusters circular azimuth gaps across 359->0, merging <= 6 deg holes and splitting real breaks', () => {
    const toGap = (azDeg: number): UnnarrowedBinInfo => ({
      azDeg,
      loDeg: 0,
      hiDeg: 90,
      widthDeg: 90,
    });

    // Cluster A wraps across 359->0 with a 5-deg hole (355..357, 3..5 -> hole of 5 bins 358,359,0,1,2)
    // Cluster B is separate around 120..125 (with a 2-deg hole 122..123)
    const gaps = [355, 356, 357, 3, 4, 5, 120, 121, 124, 125].map(toGap);
    const clusters = clusterGapBinsByAzimuth(gaps, 6);

    expect(clusters).toHaveLength(2);
    const sizes = clusters.map((c) => c.length).sort((a, b) => a - b);
    expect(sizes).toEqual([4, 6]);
    const wrapped = clusters.find((c) => c.length === 6)!;
    expect(wrapped[0]!.azDeg).toBe(355);
    expect(wrapped[wrapped.length - 1]!.azDeg).toBe(5);
  });

  it('verifies every advertised (month, time) pair across all 4 mask states and 3 dates at 44°N', () => {
    const scenarios: Array<{ name: string; mask: HorizonMask }> = [
      { name: 'photos-only near-[0,90]', mask: makePhotosOnlyNearEmptyMask() },
      { name: 'evening-NW-only', mask: makeEveningNwGapMask() },
      { name: 'morning-NE + evening-NW', mask: makeMorningNeAndEveningNwMask() },
      { name: 'midday-south', mask: makeMiddaySouthGapMask() },
    ];

    for (const { name, mask } of scenarios) {
      for (const currentDate of TEST_DATES) {
        const cov = evaluateSeasonMaskCoverage(PICTON_44N, mask, {
          fromDate: '2026-05-01',
          toDate: '2026-09-30',
          currentDate,
        });
        const advice = cov.seasonalAdvice;

        expect(advice.clusters.length, `${name} @ ${currentDate}: clusters <= 2`).toBeLessThanOrEqual(2);

        if (!advice.canMeasureToday) {
          expect(
            advice.adviceText.toLowerCase(),
            `${name} @ ${currentDate}: no "today" when unreachable today`,
          ).not.toContain('today');
        }

        // Verify "January" + "7 pm" impossible combination never appears together in any cluster or text
        for (const cluster of advice.clusters) {
          const hasJan = cluster.months.includes(1);
          const has7pm = cluster.times.includes('7 pm');
          expect(
            hasJan && has7pm,
            `${name} @ ${currentDate}: January + 7 pm impossible pair in cluster`,
          ).toBe(false);

          const binSet = new Set<number>(cluster.bins);
          expect(cluster.advertisedPairs.length).toBeGreaterThan(0);

          for (const pair of cluster.advertisedPairs) {
            const ok = verifyPairOccursInCluster(
              PICTON_44N,
              mask,
              binSet,
              pair.month,
              pair.minuteOfDay,
              2026,
            ) && verifyPairOccursInCluster(
              PICTON_44N,
              mask,
              binSet,
              pair.month,
              pair.minuteOfDay,
              2027,
            );
            expect(
              ok,
              `${name} @ ${currentDate}: advertised (${pair.month}, ${pair.label} / ${pair.minuteOfDay}m) must hit cluster bins [${cluster.azRangeDeg.join('..')}] with el > lo & el > 0`,
            ).toBe(true);
          }
        }

        console.info(
          `[seasonalAdvice] ${name} | ${currentDate} => "${advice.adviceText}"`,
        );
      }
    }
  });

  it('never emits January + 7 pm even on an unnarrowed [0, 90] mask where Nov 29 has unreachable morning-E and evening-W flanks', () => {
    const empty = createEmptyHorizonMask(PICTON_44N.id, 'on');
    const cov = evaluateSeasonMaskCoverage(PICTON_44N, empty, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
      currentDate: '2026-11-29',
    });
    const advice = cov.seasonalAdvice;

    expect(advice.hasUnreachableTodayGaps).toBe(true);
    expect(advice.clusters.length).toBeGreaterThanOrEqual(1);
    expect(advice.clusters.length).toBeLessThanOrEqual(2);
    expect(advice.adviceText).not.toMatch(/January[^.;]*7 pm/);
  });

  it('splits or narrows months if a single cluster has shifting valid hours across months', () => {
    // Wide cluster spanning 245..300 where 245..255 is hit at 5 pm in Feb/Nov and 290..300 only at 8 pm in Jun
    const bins: UnnarrowedBinInfo[] = [];
    for (let az = 245; az <= 300; az++) {
      bins.push({ azDeg: az, loDeg: 0, hiDeg: 90, widthDeg: 90 });
    }
    const advice = computeSeasonalPhotoAdvice(PICTON_44N, bins, '2026-11-29');
    expect(advice.clusters).toHaveLength(1);
    const c = advice.clusters[0]!;
    const binSet = new Set(c.bins);
    for (const pair of c.advertisedPairs) {
      expect(
        verifyPairOccursInCluster(PICTON_44N, createEmptyHorizonMask(PICTON_44N.id, 'on'), binSet, pair.month, pair.minuteOfDay),
      ).toBe(true);
    }
  });
});
