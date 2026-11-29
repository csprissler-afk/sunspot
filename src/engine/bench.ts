import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Spot,
} from '../../contracts/types';
import { seasonSummary } from './season';

const SEASON_BUDGET_MS = 200;
const WARM_RUNS = 5;

const PICTON_SPOT: Spot = {
  id: 'picton-bench',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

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

export function runSeasonBench(): void {
  const southMask = makeWallMask(PICTON_SPOT.id, 10, 8, 180);

  const tCold0 = performance.now();
  const cold = seasonSummary(PICTON_SPOT, southMask, '2026-05-01', '2026-09-30');
  const coldMs = performance.now() - tCold0;

  if (cold.weeks.length !== 22 || cold.directSunH[0] > cold.directSunH[1]) {
    throw new Error(
      `Unexpected May–Sep seasonSummary output: weeks=${cold.weeks.length}, range=[${cold.directSunH[0]}, ${cold.directSunH[1]}].`,
    );
  }

  const warmTimes: number[] = [];
  for (let i = 0; i < WARM_RUNS; i++) {
    const t0 = performance.now();
    seasonSummary(PICTON_SPOT, southMask, '2026-05-01', '2026-09-30');
    warmTimes.push(performance.now() - t0);
  }

  const sortedWarm = warmTimes.slice().sort((a, b) => a - b);
  const warmMinMs = sortedWarm[0]!;
  const warmMedianMs = sortedWarm[Math.floor(sortedWarm.length / 2)]!;
  const warmMaxMs = sortedWarm[sortedWarm.length - 1]!;

  console.log(
    `[bench seasonSummary May–Sep Picton] cold=${coldMs.toFixed(2)} ms, warmMedian=${warmMedianMs.toFixed(2)} ms (min=${warmMinMs.toFixed(2)} ms, max=${warmMaxMs.toFixed(2)} ms, limit=${SEASON_BUDGET_MS} ms), weeks=${cold.weeks.length}, range=[${cold.directSunH[0].toFixed(2)}, ${cold.directSunH[1].toFixed(2)}] h`,
  );

  if (coldMs > SEASON_BUDGET_MS) {
    throw new Error(
      `Cold May–Sep Picton seasonSummary took ${coldMs.toFixed(2)} ms, exceeding ${SEASON_BUDGET_MS} ms budget.`,
    );
  }
  if (warmMedianMs > SEASON_BUDGET_MS) {
    throw new Error(
      `Warm median May–Sep Picton seasonSummary took ${warmMedianMs.toFixed(2)} ms, exceeding ${SEASON_BUDGET_MS} ms budget.`,
    );
  }
}

runSeasonBench();
