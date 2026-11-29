// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type DayResult,
  type HorizonMask,
  type Spot,
} from '../../contracts/types';
import { azToBin, evaluateDay, sunPosition } from '../../src/engine';
import {
  buildSeasonViewModel,
  SunIrradianceChart,
  SunResultCard,
} from '../../src/analysis';

const PICTON_SPOT: Spot = {
  id: 'picton-consistency',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

const NO_DIRECT_SUN_SENTENCE = 'No direct sun reaches the spot on this date.';

// Independent SPEC §5 monthly clearness ratios (Jan..Dec) for Picton / Great Lakes
const SPEC_MONTHLY_KT: readonly number[] = [
  0.48, 0.55, 0.59, 0.61, 0.65, 0.69, 0.72, 0.71, 0.66, 0.56, 0.44, 0.42,
];

function independentKtForDate(dateStr: string): number {
  const month = Number(dateStr.slice(5, 7));
  return SPEC_MONTHLY_KT[month - 1] ?? 0.65;
}

function makeMask(
  loFn: (az: number) => number,
  hiFn: (az: number) => number,
  spotId = PICTON_SPOT.id,
  leaf: 'on' | 'off' = 'on',
): HorizonMask {
  const lo: number[] = [];
  const hi: number[] = [];
  for (let a = 0; a < HORIZON_MASK_BINS; a++) {
    const l = Math.max(0, Math.min(90, loFn(a)));
    const h = Math.max(l, Math.min(90, hiFn(a)));
    lo.push(l);
    hi.push(h);
  }
  return { spotId, leaf, binDeg: 1, lo, hi };
}

function makeWestWallMask(spotId = PICTON_SPOT.id): HorizonMask {
  // 7 m wall, 8 m due west (270 deg): atan(7 * cos(A - 270) / 8) for |A - 270| < 90 else 0
  return makeMask(
    (a) => {
      const diff = Math.abs(a - 270);
      return diff < 90
        ? (Math.atan((7 * Math.cos((diff * Math.PI) / 180)) / 8) * 180) / Math.PI
        : 0;
    },
    (a) => {
      const diff = Math.abs(a - 270);
      return diff < 90
        ? (Math.atan((7 * Math.cos((diff * Math.PI) / 180)) / 8) * 180) / Math.PI
        : 0;
    },
    spotId,
  );
}

/** Independently builds deterministic extreme masks directly from mask.hi / mask.lo. */
function independentExtremeMasks(mask: HorizonMask): {
  minMask: HorizonMask;
  maxMask: HorizonMask;
} {
  return {
    minMask: {
      spotId: mask.spotId,
      leaf: mask.leaf,
      binDeg: 1,
      lo: [...mask.hi],
      hi: [...mask.hi],
    },
    maxMask: {
      spotId: mask.spotId,
      leaf: mask.leaf,
      binDeg: 1,
      lo: [...mask.lo],
      hi: [...mask.lo],
    },
  };
}

function isFullyNarrowed(mask: HorizonMask): boolean {
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    if (Math.abs((mask.hi[i] ?? 90) - (mask.lo[i] ?? 0)) > 1e-9) {
      return false;
    }
  }
  return true;
}

function parseClockLabelToMin(hourStr: string, ampm: string): number {
  const raw = Number(hourStr);
  const ap = ampm.toLowerCase();
  let h = raw % 12;
  if (ap === 'pm') h += 12;
  return h * 60;
}

function parseHHMM(hhmm: string): number {
  const [hh, mm] = hhmm.split(':').map(Number);
  return (hh ?? 0) * 60 + (mm ?? 0);
}

function circularMinDiff(aMin: number, bMin: number): number {
  const d = Math.abs((aMin - bMin + 1440) % 1440);
  return Math.min(d, 1440 - d);
}

function parseNumericOrRange(text: string, unitRegex: RegExp): [number, number] {
  const match = text.match(
    new RegExp(`(-?\\d+(?:\\.\\d+)?)(?:\\s*[–-]\\s*(-?\\d+(?:\\.\\d+)?))?\\s*${unitRegex.source}`),
  );
  if (!match) {
    throw new Error(`Could not parse numeric/range before ${unitRegex.source} in: "${text}"`);
  }
  const a = Number(match[1]);
  const b = match[2] !== undefined ? Number(match[2]) : a;
  return [a, b];
}

function parsePathXs(d: string): number[] {
  const xs: number[] = [];
  for (const m of d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)) {
    xs.push(Number(m[1]));
  }
  return xs;
}

type RectBand = { x1: number; x2: number; kind: string };

function readSvgBands(svg: SVGSVGElement, kind: string): RectBand[] {
  return Array.from(svg.querySelectorAll(`rect[data-band-kind="${kind}"]`)).map((r) => ({
    x1: Number(r.getAttribute('data-x-start')),
    x2: Number(r.getAttribute('data-x-end')),
    kind,
  }));
}

function assertGraphInvariants(
  svg: SVGSVGElement,
  truthDay: DayResult,
  mask: HorizonMask,
  label: string,
): {
  curveCount: number;
  litCurveCount: number;
  shadedCurveCount: number;
  uncertainBandCount: number;
  maxOverlapPx: number;
} {
  const uncertainBands = readSvgBands(svg, 'uncertain');
  const litBands = readSvgBands(svg, 'lit');
  const shadedBands = readSvgBands(svg, 'shaded');
  const curvePaths = Array.from(svg.querySelectorAll('path[data-segment-lit]'));

  let maxOverlapPx = 0;
  let litCurveCount = 0;
  let shadedCurveCount = 0;

  for (const p of curvePaths) {
    const litAttr = p.getAttribute('data-segment-lit');
    expect(litAttr === 'true' || litAttr === 'false', `${label}: valid data-segment-lit`).toBe(
      true,
    );
    if (litAttr === 'true') litCurveCount++;
    else shadedCurveCount++;

    expect(
      Number(p.getAttribute('stroke-width')),
      `${label}: curve stroke-width >= 2`,
    ).toBeGreaterThanOrEqual(2);

    const xs = parsePathXs(p.getAttribute('d') ?? '');
    expect(xs.length, `${label}: curve path must have >= 2 X coords`).toBeGreaterThanOrEqual(2);
    const segMin = Math.min(...xs);
    const segMax = Math.max(...xs);

    // Strictly ZERO interior overlap with any uncertain band
    for (const u of uncertainBands) {
      const overlap = Math.min(segMax, u.x2) - Math.max(segMin, u.x1);
      if (overlap > maxOverlapPx) maxOverlapPx = overlap;
      expect(
        overlap,
        `${label}: curve [${segMin}, ${segMax}] overlaps uncertain band [${u.x1}, ${u.x2}] by ${overlap}px`,
      ).toBeLessThanOrEqual(0.15);

      for (const x of xs) {
        const insideInterior = x > u.x1 + 0.15 && x < u.x2 - 0.15;
        expect(
          insideInterior,
          `${label}: curve point x=${x} sits inside uncertain band [${u.x1}, ${u.x2}]`,
        ).toBe(false);
      }
    }

    // Must sit inside a matching lit or shaded band (and not opposite band)
    const matchingBands = litAttr === 'true' ? litBands : shadedBands;
    const oppositeBands = litAttr === 'true' ? shadedBands : litBands;
    const fitsMatching = matchingBands.some(
      (b) => segMin >= b.x1 - 0.2 && segMax <= b.x2 + 0.2,
    );
    expect(
      fitsMatching,
      `${label}: curve lit=${litAttr} [${segMin}, ${segMax}] must lie within a matching band`,
    ).toBe(true);
    for (const opp of oppositeBands) {
      const oppOverlap = Math.min(segMax, opp.x2) - Math.max(segMin, opp.x1);
      expect(
        oppOverlap,
        `${label}: curve lit=${litAttr} overlaps opposite band by ${oppOverlap}px`,
      ).toBeLessThanOrEqual(0.15);
    }
  }

  const seriesHasUncertain = truthDay.series.some((pt) => pt.lit === null);
  const seriesHasKnownDaytime = truthDay.series.some(
    (pt) => pt.lit === true || (pt.lit === false && pt.wM2 > 0),
  );

  if (seriesHasUncertain) {
    expect(uncertainBands.length, `${label}: expected >=1 uncertain band`).toBeGreaterThanOrEqual(
      1,
    );
  } else {
    expect(uncertainBands.length, `${label}: expected 0 uncertain bands`).toBe(0);
  }

  if (seriesHasKnownDaytime) {
    expect(
      curvePaths.length,
      `${label}: expected >=1 curve path for known daytime`,
    ).toBeGreaterThanOrEqual(1);
  }

  if (isFullyNarrowed(mask)) {
    expect(uncertainBands.length, `${label}: fully narrowed -> 0 uncertain bands`).toBe(0);
    expect(curvePaths.length, `${label}: fully narrowed -> >=1 curve path`).toBeGreaterThanOrEqual(
      1,
    );
  }

  return {
    curveCount: curvePaths.length,
    litCurveCount,
    shadedCurveCount,
    uncertainBandCount: uncertainBands.length,
    maxOverlapPx,
  };
}

type ConsistencyReport = {
  label: string;
  date: string;
  minH: number;
  maxH: number;
  spanH: number;
  headline: string;
  sentence: string;
  clearTileText: string;
  curveCount: number;
  litCurveCount: number;
  shadedCurveCount: number;
  uncertainBandCount: number;
  maxOverlapPx: number;
};

async function renderAndVerifyMaskState(
  root: Root,
  container: HTMLElement,
  spot: Spot,
  date: string,
  mask: HorizonMask,
  label: string,
  options: { forceLeaf?: 'on' | 'off' } = {},
): Promise<ConsistencyReport> {
  // 1. Independently compute ground truth directly from /src/engine
  const { minMask, maxMask } = independentExtremeMasks(mask);
  const truthDay = evaluateDay(date, spot, mask);
  const truthMin = evaluateDay(date, spot, minMask);
  const truthMax = evaluateDay(date, spot, maxMask);

  const [minH, maxH] = truthDay.directSunH;
  const spanH = maxH - minH;

  expect(minH, `${label}: engine minH matches evaluateDay(minMask)`).toBeCloseTo(
    truthMin.directSunH[0],
    6,
  );
  expect(maxH, `${label}: engine maxH matches evaluateDay(maxMask)`).toBeCloseTo(
    truthMax.directSunH[1],
    6,
  );
  expect(truthMin.energyKWhM2.clear, `${label}: min energy <= max energy`).toBeLessThanOrEqual(
    truthMax.energyKWhM2.clear + 1e-12,
  );
  expect(truthMin.peakWM2, `${label}: min peak <= max peak`).toBeLessThanOrEqual(
    truthMax.peakWM2 + 1e-12,
  );
  if (isFullyNarrowed(mask)) {
    expect(truthMax.energyKWhM2.clear).toBe(truthMin.energyKWhM2.clear);
    expect(truthMax.peakWM2).toBe(truthMin.peakWM2);
    expect(truthMax.dliMol).toBe(truthMin.dliMol);
  }

  // 2. Build view model & render SunResultCard + SunIrradianceChart
  const year = Number(date.slice(0, 4));
  const vm = buildSeasonViewModel(spot, mask, mask, {
    year,
    representativeDate: date,
    forceLeaf: options.forceLeaf,
  });

  await act(async () => {
    root.render(
      createElement(SunResultCard, {
        viewModel: vm,
        analyzedPhotos: [],
        leafConfig: { mode: 'pec-default' },
        selectedDate: date,
        heightAboveGroundM: spot.heightAboveGroundM,
        onChangeDate: () => {},
        onChangeLeafConfig: () => {},
        onChangeHeightM: () => {},
        onRunGemini: async () => {},
        geminiBusy: false,
        onAddMorePhotos: () => {},
        onAdjustSpotTap: () => {},
        onStartOver: () => {},
      }),
    );
  });

  const verdictBanner = container.querySelector<HTMLElement>('.analysis-verdict-banner');
  const dayPanel = container.querySelector<HTMLElement>('.analysis-day-panel');
  const detailsEl = container.querySelector<HTMLDetailsElement>('details.analysis-details');
  expect(verdictBanner, `${label}: verdict banner exists`).not.toBeNull();
  expect(dayPanel, `${label}: day panel exists`).not.toBeNull();
  expect(detailsEl, `${label}: details exists`).not.toBeNull();
  expect(detailsEl!.open, `${label}: details closed by default`).toBe(false);

  const mainClone = container.cloneNode(true) as HTMLElement;
  mainClone.querySelector('details.analysis-details')?.remove();
  const mainVisibleText = mainClone.textContent ?? '';

  // Locate single-day headline (<p> containing ☀) and sentence (next <p>)
  const dayParagraphs = Array.from(dayPanel!.querySelectorAll(':scope > p'));
  const headlineIdx = dayParagraphs.findIndex((p) => (p.textContent ?? '').includes('☀'));
  expect(headlineIdx, `${label}: day headline <p> exists`).toBeGreaterThanOrEqual(0);
  const headlineText = (dayParagraphs[headlineIdx]!.textContent ?? '').trim();
  const sentenceText = (dayParagraphs[headlineIdx + 1]?.textContent ?? '').trim();
  expect(sentenceText.length, `${label}: day sentence <p> exists`).toBeGreaterThan(0);

  // ---------------- INVARIANT 1: Headline matches mask range ----------------
  if (maxH <= 0.01) {
    expect(headlineText, `${label}: confirmed zero-sun headline`).toMatch(/0\.0 h direct sun$/);
  } else if (spanH > 2.0) {
    const m = headlineText.match(/Not enough photos yet: between (\d+\.\d) and (\d+\.\d) h$/);
    expect(m, `${label}: wide uncertain headline format ("${headlineText}")`).not.toBeNull();
    const gotLo = Number(m![1]);
    const gotHi = Number(m![2]);
    expect(m![1]).toBe(minH.toFixed(1));
    expect(m![2]).toBe(maxH.toFixed(1));
    expect(Math.abs(gotLo - minH)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(gotHi - maxH)).toBeLessThanOrEqual(0.1);

    // Suggests specific missing clock times matching actual lit === null timestamps
    const timeMatches = Array.from(sentenceText.matchAll(/\b(1[0-2]|[1-9])\s+(am|pm)\b/gi));
    const nullTimestamps = truthDay.series.filter((pt) => pt.lit === null);
    if (nullTimestamps.length > 0) {
      expect(
        timeMatches.length,
        `${label}: wide uncertain sentence must suggest clock times ("${sentenceText}")`,
      ).toBeGreaterThanOrEqual(1);
      for (const tm of timeMatches) {
        const sugMin = parseClockLabelToMin(tm[1]!, tm[2]!);
        const matchesActualNull = nullTimestamps.some(
          (pt) => circularMinDiff(parseHHMM(pt.t), sugMin) <= 30,
        );
        expect(
          matchesActualNull,
          `${label}: suggested time "${tm[0]}" does not match any lit===null timestamp in series`,
        ).toBe(true);
      }
    }

    // Must NOT present a plant verdict as fact
    const verdictBadge = verdictBanner!.querySelector('.analysis-badge')?.textContent ?? '';
    const verdictTitle =
      verdictBanner!.querySelector('.analysis-verdict-title')?.textContent ?? '';
    expect(verdictBadge, `${label}: badge must be UNCERTAIN RANGE`).toContain('UNCERTAIN RANGE');
    expect(verdictTitle, `${label}: season title must refuse factual verdict`).toContain(
      'Not enough photos yet: between',
    );
    expect(verdictTitle).not.toMatch(/Yes — Full sun|No — Shade|Part sun \(3–6 hours\)/);
    expect(verdictBadge).not.toMatch(/FULL SUN|PART SUN|SHADE/);
  } else if (spanH > 0.01) {
    const m = headlineText.match(/Between (\d+\.\d) and (\d+\.\d) h of direct sun$/);
    expect(m, `${label}: narrow range headline format ("${headlineText}")`).not.toBeNull();
    const gotLo = Number(m![1]);
    const gotHi = Number(m![2]);
    expect(m![1]).toBe(minH.toFixed(1));
    expect(m![2]).toBe(maxH.toFixed(1));
    expect(Math.abs(gotLo - minH)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(gotHi - maxH)).toBeLessThanOrEqual(0.1);
  } else {
    const m = headlineText.match(/(\d+\.\d) h direct sun$/);
    expect(m, `${label}: exact headline format ("${headlineText}")`).not.toBeNull();
    const gotH = Number(m![1]);
    expect(m![1]).toBe(maxH.toFixed(1));
    expect(Math.abs(gotH - maxH)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(gotH - minH)).toBeLessThanOrEqual(0.1);
  }

  // ---------------- INVARIANT 2: Sentence matches range; never states lower bound as fact ----------------
  if (maxH <= 0.01) {
    expect(sentenceText, `${label}: confirmed shade sentence`).toBe(NO_DIRECT_SUN_SENTENCE);
    expect(mainVisibleText).toContain(NO_DIRECT_SUN_SENTENCE);
  } else {
    expect(mainVisibleText, `${label}: must NOT state no direct sun`).not.toContain(
      NO_DIRECT_SUN_SENTENCE,
    );
    expect(mainVisibleText, `${label}: must NOT mention 'No direct sun'`).not.toContain(
      'No direct sun',
    );

    if (spanH > 2.0) {
      expect(sentenceText).toContain('Add a photo taken');
    } else if (spanH > 0.01) {
      if (truthDay.intervals.length === 0) {
        expect(sentenceText).toBe(
          'Direct sun could arrive and leave within the uncertain bands shown below.',
        );
      } else {
        for (const iv of truthDay.intervals) {
          expect(sentenceText, `${label}: sentence includes confirmed interval`).toContain(
            `${iv.start}–${iv.end}`,
          );
        }
        expect(sentenceText).toContain('uncertain edges');
      }
    } else {
      // Confirmed exact sun windows
      if (truthDay.intervals.length === 1) {
        const iv = truthDay.intervals[0]!;
        expect(sentenceText).toContain(`Sun arrives ${iv.start} · leaves ${iv.end}`);
      } else {
        for (const iv of truthDay.intervals) {
          expect(sentenceText).toContain(`${iv.start}–${iv.end}`);
        }
      }
    }
  }

  // ---------------- INVARIANT 3: Energy, peak & DLI match minMask/maxMask or hidden ----------------
  const metricTiles = Array.from(dayPanel!.querySelectorAll<HTMLElement>('.analysis-metric-tile'));
  const kt = independentKtForDate(date);
  const minTypEnergy = Number((truthMin.energyKWhM2.clear * kt).toFixed(2));
  const maxTypEnergy = Number((truthMax.energyKWhM2.clear * kt).toFixed(2));
  const minTypDli = Number(((truthMin.dliMol ?? 0) * kt).toFixed(1));
  const maxTypDli = Number(((truthMax.dliMol ?? 0) * kt).toFixed(1));
  let clearTileText = 'HIDDEN';

  if (spanH > 2.0) {
    expect(metricTiles, `${label}: main-card energy/peak/DLI tiles must be hidden`).toHaveLength(
      0,
    );
    expect(dayPanel!.textContent).toContain(
      "Daily energy and peak light will appear once more photos narrow today's sun range to 2 hours or less.",
    );
    const dayCloneNoSvg = dayPanel!.cloneNode(true) as HTMLElement;
    dayCloneNoSvg.querySelector('svg')?.remove();
    const dayNonSvgText = dayCloneNoSvg.textContent ?? '';
    expect(dayNonSvgText).not.toMatch(/\d+(?:\.\d+)?\s*kWh\/m²/);
    expect(dayNonSvgText).not.toMatch(/\d+\s*W\/m²/);
    expect(dayNonSvgText).not.toMatch(/DLI/);
  } else if (spanH > 0.01) {
    expect(metricTiles, `${label}: narrow range shows 2 metric tiles`).toHaveLength(2);
    const clearTile = metricTiles[0]!;
    const typTile = metricTiles[1]!;
    clearTileText = (clearTile.textContent ?? '').trim();

    expect(clearTile.textContent).toContain('Clear day (min–max range)');
    const clearValText = clearTile.querySelector('.analysis-metric-value')?.textContent ?? '';
    const [gotClearLo, gotClearHi] = parseNumericOrRange(clearValText, /kWh\/m²/);
    expect(gotClearLo.toFixed(1)).toBe(truthMin.energyKWhM2.clear.toFixed(1));
    expect(gotClearHi.toFixed(1)).toBe(truthMax.energyKWhM2.clear.toFixed(1));

    const clearSubText = clearTile.querySelectorAll('span')[2]?.textContent ?? '';
    const [gotPeakLo, gotPeakHi] = parseNumericOrRange(clearSubText, /W\/m²/);
    expect(gotPeakLo).toBe(Math.round(truthMin.peakWM2));
    expect(gotPeakHi).toBe(Math.round(truthMax.peakWM2));

    const [gotDliLo, gotDliHi] = parseNumericOrRange(clearSubText, /mol\/m²\/day/);
    expect(gotDliLo).toBe(Math.round(truthMin.dliMol ?? 0));
    expect(gotDliHi).toBe(Math.round(truthMax.dliMol ?? 0));

    expect(typTile.textContent).toContain('Typical day');
    const typValText = typTile.querySelector('.analysis-metric-value')?.textContent ?? '';
    const [gotTypLo, gotTypHi] = parseNumericOrRange(typValText, /kWh\/m²/);
    expect(gotTypLo.toFixed(1)).toBe(minTypEnergy.toFixed(1));
    expect(gotTypHi.toFixed(1)).toBe(maxTypEnergy.toFixed(1));

    const typSubText = typTile.querySelectorAll('span')[2]?.textContent ?? '';
    const [gotTypDliLo, gotTypDliHi] = parseNumericOrRange(typSubText, /mol\/m²\/day/);
    expect(gotTypDliLo).toBe(Math.round(minTypDli));
    expect(gotTypDliHi).toBe(Math.round(maxTypDli));
  } else {
    expect(metricTiles, `${label}: exact state shows 2 metric tiles`).toHaveLength(2);
    const clearTile = metricTiles[0]!;
    const typTile = metricTiles[1]!;
    clearTileText = (clearTile.textContent ?? '').trim();

    expect(clearTile.textContent).toContain('Clear day (max possible)');
    const clearValText = clearTile.querySelector('.analysis-metric-value')?.textContent ?? '';
    const [gotClearLo, gotClearHi] = parseNumericOrRange(clearValText, /kWh\/m²/);
    expect(gotClearLo).toBe(gotClearHi);
    expect(gotClearHi.toFixed(1)).toBe(truthMax.energyKWhM2.clear.toFixed(1));

    const clearSubText = clearTile.querySelectorAll('span')[2]?.textContent ?? '';
    const [gotPeakLo, gotPeakHi] = parseNumericOrRange(clearSubText, /W\/m²/);
    expect(gotPeakLo).toBe(gotPeakHi);
    expect(gotPeakHi).toBe(Math.round(truthMax.peakWM2));
    if (truthMax.peakWM2 > 0) {
      expect(clearSubText).toContain(`at ${truthMax.peakAt}`);
    }

    const [gotDliLo, gotDliHi] = parseNumericOrRange(clearSubText, /mol\/m²\/day/);
    expect(gotDliLo).toBe(gotDliHi);
    expect(gotDliHi).toBe(Math.round(truthMax.dliMol ?? 0));

    const typValText = typTile.querySelector('.analysis-metric-value')?.textContent ?? '';
    const [gotTypLo, gotTypHi] = parseNumericOrRange(typValText, /kWh\/m²/);
    expect(gotTypLo).toBe(gotTypHi);
    expect(gotTypHi.toFixed(1)).toBe(maxTypEnergy.toFixed(1));

    const typSubText = typTile.querySelectorAll('span')[2]?.textContent ?? '';
    const [gotTypDliLo, gotTypDliHi] = parseNumericOrRange(typSubText, /mol\/m²\/day/);
    expect(gotTypDliLo).toBe(gotTypDliHi);
    expect(gotTypDliHi).toBe(Math.round(maxTypDli));
  }

  // ---------------- INVARIANT 4: SVG Graph curve vs uncertain band agreement ----------------
  const svg = dayPanel!.querySelector<SVGSVGElement>('svg');
  expect(svg, `${label}: SVG chart exists`).not.toBeNull();
  const graphStats = assertGraphInvariants(svg!, truthDay, mask, label);

  return {
    label,
    date,
    minH,
    maxH,
    spanH,
    headline: headlineText,
    sentence: sentenceText,
    clearTileText,
    ...graphStats,
  };
}

/** Deterministic PRNG (Mulberry32) so fuzz runs are 100% reproducible. */
function makeMulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateFuzzedMasks(
  count: number,
  seed = 0x50e72026,
): Array<{ name: string; mask: HorizonMask }> {
  const rng = makeMulberry32(seed);
  const masks: Array<{ name: string; mask: HorizonMask }> = [];

  for (let i = 0; i < count; i++) {
    const mode = i % 5;
    const lo = new Array<number>(HORIZON_MASK_BINS).fill(0);
    const hi = new Array<number>(HORIZON_MASK_BINS).fill(90);

    if (mode === 0) {
      // Mostly open with 1-3 random uncertain or blocked azimuth blocks (narrow/mid range)
      lo.fill(0);
      hi.fill(0);
      const blocks = 1 + Math.floor(rng() * 3);
      for (let b = 0; b < blocks; b++) {
        const start = Math.floor(rng() * 360);
        const width = 3 + Math.floor(rng() * 25);
        const isUncertain = rng() < 0.7;
        const lVal = isUncertain ? Math.floor(rng() * 15) : 35 + Math.floor(rng() * 55);
        const hVal = isUncertain ? 50 + Math.floor(rng() * 41) : lVal;
        for (let d = 0; d < width; d++) {
          const bin = (start + d) % 360;
          lo[bin] = lVal;
          hi[bin] = hVal;
        }
      }
    } else if (mode === 1) {
      // Mostly shaded: either random high canopy (0h shade) or 1 narrow window
      if (i === 1 || rng() < 0.45) {
        for (let a = 0; a < 360; a++) {
          const val = 72 + Math.floor(rng() * 19); // >= 72° exceeds Jun 21 max 69.4°
          lo[a] = val;
          hi[a] = val;
        }
      } else {
        lo.fill(85);
        hi.fill(90);
        if (rng() < 0.5) {
          lo.fill(90);
        }
        const start = 95 + Math.floor(rng() * 150);
        const width = 4 + Math.floor(rng() * 14);
        const exactOpen = rng() < 0.4;
        for (let d = 0; d < width; d++) {
          const bin = (start + d) % 360;
          lo[bin] = 0;
          hi[bin] = exactOpen ? 0 : 80;
        }
      }
    } else if (mode === 2) {
      // Piecewise random skyline (wide uncertainty mixed with confirmed lit/shaded sectors)
      let a = 0;
      while (a < 360) {
        const segLen = 10 + Math.floor(rng() * 45);
        const kind = rng();
        let lVal = 0;
        let hVal = 90;
        if (kind < 0.35) {
          lVal = Math.floor(rng() * 12);
          hVal = lVal;
        } else if (kind < 0.7) {
          lVal = 55 + Math.floor(rng() * 35);
          hVal = lVal;
        } else {
          lVal = Math.floor(rng() * 25);
          hVal = lVal + 20 + Math.floor(rng() * (90 - lVal - 20 + 1));
        }
        for (let k = 0; k < segLen && a + k < 360; k++) {
          lo[a + k] = lVal;
          hi[a + k] = hVal;
        }
        a += segLen;
      }
    } else if (mode === 3) {
      // Multi-window narrowed profile (e.g. two trees/chimneys splitting day)
      for (let a = 0; a < 360; a++) {
        const base = 6 + 4 * Math.sin((a * Math.PI) / 90);
        const tree1 = Math.abs(a - 140) < 12 ? 62 : 0;
        const tree2 = Math.abs(a - 215) < 10 ? 68 : 0;
        const el = Math.min(90, Math.max(0, Math.round(base + tree1 + tree2)));
        lo[a] = el;
        hi[a] = rng() < 0.8 ? el : Math.min(90, el + 25);
      }
    } else {
      // Completely per-bin jittered valid intervals [lo, hi]
      for (let a = 0; a < 360; a++) {
        const v1 = Math.floor(rng() * 91);
        const v2 = Math.floor(rng() * 91);
        lo[a] = Math.min(v1, v2);
        hi[a] = Math.max(v1, v2);
      }
    }

    masks.push({
      name: `fuzz-${i}-mode${mode}`,
      mask: { spotId: PICTON_SPOT.id, leaf: 'on', binDeg: 1, lo, hi },
    });
  }

  return masks;
}

describe('Independent Verification — Phase 2 Gate Consistency (Headline, Sentence, Energy & Graph)', () => {
  let container: HTMLElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
    container = null;
  });

  function setupDom(): { container: HTMLElement; root: Root } {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    return { container, root };
  }

  it(
    'enforces all 4 consistency invariants across the 6 canonical mask states on Jun 21 and Sep 22',
    { timeout: 20_000 },
    async () => {
      const dom = setupDom();

      // 1. Empty [0, 90] mask
      const emptyMask = makeMask(() => 0, () => 90);

      // 2. Partially narrowed wide mask: 0-120 open, 121-249 uncertain [0,90], 250-359 blocked
      const partialWideMask = makeMask(
        (a) => (a <= 120 ? 0 : a >= 250 ? 90 : 0),
        (a) => (a <= 120 ? 0 : a >= 250 ? 90 : 90),
      );

      // 3. Narrowly uncertain mask (0 < span <= 2 h): open everywhere except 15° morning slice 95°..109°
      const narrowSliceMask = makeMask(
        () => 0,
        (a) => (a >= 95 && a <= 109 ? 90 : 0),
      );

      // 3b. Narrowly uncertain with 0.0 h confirmed minH (shaded everywhere except 170°..184° at [0,90])
      const narrowZeroMinMask = makeMask(
        (a) => (a >= 170 && a <= 184 ? 0 : 90),
        () => 90,
      );

      // 4. Fully narrowed open mask (lo === hi === 0)
      const openMask = makeMask(() => 0, () => 0);

      // 5. Fully narrowed shaded mask (lo === hi === 90)
      const shadedMask = makeMask(() => 90, () => 90);

      // 6. Fully narrowed West-wall mask (7 m wall, 8 m due west)
      const westWallMask = makeWestWallMask();

      const reports: ConsistencyReport[] = [];
      const dates = ['2026-06-21', '2026-09-22'] as const;

      for (const date of dates) {
        // 1. Empty [0, 90]
        const r1 = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          emptyMask,
          `1.empty-${date}`,
        );
        expect(r1.spanH).toBeGreaterThan(2.0);
        expect(r1.curveCount).toBe(0);
        expect(r1.uncertainBandCount).toBeGreaterThanOrEqual(1);
        reports.push(r1);

        // 2. Partially narrowed wide mask (morning lit, midday uncertain, evening shaded)
        const r2 = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          partialWideMask,
          `2.partialWide-${date}`,
        );
        expect(r2.spanH).toBeGreaterThan(2.0);
        expect(r2.uncertainBandCount).toBeGreaterThanOrEqual(1);
        const svg2 = dom.container.querySelector<SVGSVGElement>('svg')!;
        const litPaths2 = Array.from(svg2.querySelectorAll('path[data-segment-lit="true"]'));
        const shadedPaths2 = Array.from(svg2.querySelectorAll('path[data-segment-lit="false"]'));
        const uncertain2 = readSvgBands(svg2, 'uncertain');
        expect(
          litPaths2.length,
          `2.partialWide-${date}: morning lit curve exists`,
        ).toBeGreaterThanOrEqual(1);
        expect(
          shadedPaths2.length,
          `2.partialWide-${date}: evening shaded curve exists`,
        ).toBeGreaterThanOrEqual(1);
        const uMid = uncertain2[0]!;
        for (const lp of litPaths2) {
          expect(Math.max(...parsePathXs(lp.getAttribute('d') ?? ''))).toBeLessThanOrEqual(
            uMid.x1 + 0.15,
          );
        }
        for (const sp of shadedPaths2) {
          expect(Math.min(...parsePathXs(sp.getAttribute('d') ?? ''))).toBeGreaterThanOrEqual(
            uMid.x2 - 0.15,
          );
        }
        reports.push(r2);

        // 3. Narrowly uncertain mask (0 < span <= 2 h)
        const r3 = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          narrowSliceMask,
          `3.narrowSlice-${date}`,
        );
        expect(r3.spanH).toBeGreaterThan(0.01);
        expect(r3.spanH).toBeLessThanOrEqual(2.0);
        expect(r3.uncertainBandCount).toBeGreaterThanOrEqual(1);
        expect(r3.curveCount).toBeGreaterThanOrEqual(2);
        expect(r3.clearTileText).toContain('–');
        reports.push(r3);

        // 3b. Narrowly uncertain with lower bound 0.0 h (never says "No direct sun")
        const r3b = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          narrowZeroMinMask,
          `3b.narrowZeroMin-${date}`,
        );
        expect(r3b.minH).toBe(0);
        expect(r3b.maxH).toBeGreaterThan(0.01);
        expect(r3b.spanH).toBeLessThanOrEqual(2.0);
        expect(r3b.clearTileText).toContain('–');
        reports.push(r3b);

        // 4. Fully narrowed open mask (lo === hi === 0)
        const r4 = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          openMask,
          `4.open-${date}`,
        );
        expect(r4.spanH).toBe(0);
        expect(r4.uncertainBandCount).toBe(0);
        expect(r4.litCurveCount).toBeGreaterThanOrEqual(1);
        expect(r4.shadedCurveCount).toBe(0);
        if (date === '2026-06-21') {
          expect(r4.maxH).toBeCloseTo(15.42, 1);
          expect(r4.headline).toContain('15.4 h direct sun');
        }
        reports.push(r4);

        // 5. Fully narrowed shaded mask (lo === hi === 90)
        const r5 = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          shadedMask,
          `5.shaded-${date}`,
        );
        expect(r5.maxH).toBe(0);
        expect(r5.uncertainBandCount).toBe(0);
        expect(r5.shadedCurveCount).toBeGreaterThanOrEqual(1);
        expect(r5.litCurveCount).toBe(0);
        expect(r5.sentence).toBe(NO_DIRECT_SUN_SENTENCE);
        reports.push(r5);

        // 6. Fully narrowed West-wall mask (7 m wall 8 m due west)
        const r6 = await renderAndVerifyMaskState(
          dom.root,
          dom.container,
          PICTON_SPOT,
          date,
          westWallMask,
          `6.westWall-${date}`,
        );
        expect(r6.spanH).toBe(0);
        expect(r6.uncertainBandCount).toBe(0);
        expect(r6.curveCount).toBeGreaterThanOrEqual(2);
        const leaveMatch = r6.sentence.match(/leaves (\d{2}:\d{2})/);
        expect(leaveMatch).not.toBeNull();
        const expectedLeave = date === '2026-06-21' ? '16:50' : '15:40';
        expect(
          Math.abs(parseHHMM(leaveMatch![1]!) - parseHHMM(expectedLeave)),
        ).toBeLessThanOrEqual(2);
        reports.push(r6);
      }

      const maxOverlap = Math.max(...reports.map((r) => r.maxOverlapPx));
      for (const rep of reports) {
        console.info(
          `[canonical ${rep.label}] range=[${rep.minH.toFixed(2)},${rep.maxH.toFixed(2)}]h headline="${rep.headline}" sentence="${rep.sentence}" tile="${rep.clearTileText}" curves=${rep.curveCount}(lit=${rep.litCurveCount},shade=${rep.shadedCurveCount}) uncertainBands=${rep.uncertainBandCount} overlap=${rep.maxOverlapPx.toFixed(3)}px`,
        );
      }
      console.info(
        `[verify phase2 canonical] checked=${reports.length} states, maxGraphOverlapPx=${maxOverlap.toFixed(3)}`,
      );
    },
  );

  it(
    '7. deterministic pseudo-random fuzzing (15 random masks x 2 dates = 30 states) preserves all invariants',
    { timeout: 30_000 },
    async () => {
      const dom = setupDom();
      const fuzzed = generateFuzzedMasks(15, 0x50e72026);
      const dates = ['2026-06-21', '2026-09-22'] as const;

      let countWide = 0;
      let countNarrow = 0;
      let countExactLit = 0;
      let countExactShade = 0;
      let maxOverlap = 0;

      for (const { name, mask } of fuzzed) {
        for (const date of dates) {
          const rep = await renderAndVerifyMaskState(
            dom.root,
            dom.container,
            PICTON_SPOT,
            date,
            mask,
            `${name}@${date}`,
          );
          maxOverlap = Math.max(maxOverlap, rep.maxOverlapPx);
          if (rep.maxH <= 0.01) countExactShade++;
          else if (rep.spanH > 2.0) countWide++;
          else if (rep.spanH > 0.01) countNarrow++;
          else countExactLit++;
        }
      }

      expect(countWide).toBeGreaterThanOrEqual(4);
      expect(countNarrow).toBeGreaterThanOrEqual(4);
      expect(countExactLit).toBeGreaterThanOrEqual(2);
      expect(countExactShade).toBeGreaterThanOrEqual(2);

      console.info(
        `[verify phase2 fuzz] total=${fuzzed.length * dates.length} (wide=${countWide}, narrow=${countNarrow}, exactLit=${countExactLit}, exactShade=${countExactShade}), maxOverlapPx=${maxOverlap.toFixed(3)}`,
      );
    },
  );

  it(
    '8. edge cases: DST days (Mar 8 & Nov 1), low winter sun (Dec 21), exact sun==mask boundary, 0/360 wrap, and standalone SunIrradianceChart',
    { timeout: 20_000 },
    async () => {
      const dom = setupDom();

      // DST spring-forward (2026-03-08) & fall-back (2026-11-01)
      const dstPartialMask = makeMask(
        () => 0,
        (a) => (a <= 135 ? 0 : a <= 190 ? 90 : 0),
      );
      const dstOpen = makeMask(() => 0, () => 0);

      const rSpringPartial = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        PICTON_SPOT,
        '2026-03-08',
        dstPartialMask,
        'edge.dstSpring-partial',
      );
      const rFallOpen = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        PICTON_SPOT,
        '2026-11-01',
        dstOpen,
        'edge.dstFall-open',
      );
      expect(rFallOpen.sentence).toContain('(EST)');
      expect(rSpringPartial.maxOverlapPx).toBeLessThanOrEqual(0.15);

      // Winter solstice low sun (Dec 21, max el ~22.6°, 15:30 el ~8.2°)
      const decThresholdShaded = makeMask(() => 23, () => 23);
      const decLowNarrow = makeMask(
        () => 0,
        (a) => (a >= 218 && a <= 232 ? 90 : 0),
      );
      const decLowWide = makeMask(
        () => 0,
        (a) => (a >= 200 && a <= 240 ? 90 : 0),
      );
      const rDecShade = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        PICTON_SPOT,
        '2026-12-21',
        decThresholdShaded,
        'edge.dec21-23deg-shaded',
      );
      expect(rDecShade.maxH).toBe(0);
      expect(rDecShade.sentence).toBe(NO_DIRECT_SUN_SENTENCE);

      const rDecNarrow = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        PICTON_SPOT,
        '2026-12-21',
        decLowNarrow,
        'edge.dec21-1530-narrow',
      );
      expect(rDecNarrow.spanH).toBeGreaterThan(0.01);
      expect(rDecNarrow.spanH).toBeLessThanOrEqual(2.0);

      const rDecWide = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        PICTON_SPOT,
        '2026-12-21',
        decLowWide,
        'edge.dec21-wide',
      );
      expect(rDecWide.spanH).toBeGreaterThan(2.0);

      // Exact sun_el === mask(az) boundary at 2026-06-21 solar noon (17:10 UTC)
      const noonPos = sunPosition(
        '2026-06-21T17:10:00Z',
        PICTON_SPOT.lat,
        PICTON_SPOT.lon,
        PICTON_SPOT.elevM,
      );
      const noonBin = azToBin(noonPos.azDeg);
      const exactBoundaryMask = makeMask(
        (a) => (a === noonBin ? noonPos.elDegApparent : 0),
        (a) => (a === noonBin ? noonPos.elDegApparent : 0),
      );
      const rExactEq = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        PICTON_SPOT,
        '2026-06-21',
        exactBoundaryMask,
        'edge.el-equals-mask',
      );
      expect(rExactEq.maxOverlapPx).toBeLessThanOrEqual(0.15);

      // Azimuth wrap across 0°/360° (bins 355..359 and 0..5) on Kiruna 68°N midnight sun
      const arcticSpot: Spot = {
        id: 'kiruna-wrap',
        lat: 68.0,
        lon: 20.0,
        elevM: 300,
        tz: 'Europe/Stockholm',
        heightAboveGroundM: 0,
      };
      const wrapMask = makeMask(
        () => 0,
        (a) => (a >= 355 || a <= 5 ? 90 : 0),
        arcticSpot.id,
      );
      const rWrap = await renderAndVerifyMaskState(
        dom.root,
        dom.container,
        arcticSpot,
        '2026-06-21',
        wrapMask,
        'edge.az-wrap-0-360',
      );
      expect(rWrap.uncertainBandCount).toBeGreaterThanOrEqual(1);
      expect(rWrap.maxOverlapPx).toBeLessThanOrEqual(0.15);

      // Direct standalone SunIrradianceChart check with single-point known segment next to uncertain band
      const syntheticDay: DayResult = {
        date: '2026-06-21',
        directSunH: [0.08, 4.0],
        intervals: [{ start: '09:00', end: '09:05' }],
        energyKWhM2: { clear: 2.0 },
        peakWM2: 500,
        peakAt: '09:00',
        dliMol: 14.4,
        series: [
          { t: '08:50', wM2: 0, lit: null },
          { t: '08:55', wM2: 0, lit: null },
          { t: '09:00', wM2: 450, lit: true },
          { t: '09:05', wM2: 0, lit: null },
          { t: '09:10', wM2: 0, lit: null },
          { t: '09:15', wM2: 60, lit: false },
        ],
        category: 'uncertain',
      };
      await act(async () => {
        dom.root.render(
          createElement(SunIrradianceChart, {
            day: syntheticDay,
            tzLabel: 'EDT',
          }),
        );
      });
      const standaloneSvg = dom.container.querySelector<SVGSVGElement>('svg')!;
      expect(standaloneSvg).not.toBeNull();
      const standaloneStats = assertGraphInvariants(
        standaloneSvg,
        syntheticDay,
        makeMask(() => 0, () => 90),
        'edge.standalone-chart-single-point',
      );
      expect(standaloneStats.curveCount).toBe(2);
      expect(standaloneStats.uncertainBandCount).toBe(2);
      expect(standaloneStats.maxOverlapPx).toBeLessThanOrEqual(0.15);

      console.info(
        `[verify phase2 edges] dstSpringSpan=${rSpringPartial.spanH.toFixed(2)}h, dstFallMax=${rFallOpen.maxH.toFixed(2)}h, decNarrowSpan=${rDecNarrow.spanH.toFixed(2)}h, decWideSpan=${rDecWide.spanH.toFixed(2)}h, wrapUncertainBands=${rWrap.uncertainBandCount}, standaloneOverlap=${standaloneStats.maxOverlapPx.toFixed(3)}px`,
      );
    },
  );
});
