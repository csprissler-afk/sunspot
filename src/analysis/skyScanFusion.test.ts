// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Observation,
  type OccluderKind,
  type Spot,
} from '@contracts/types';
import { processSkyScan } from '@src/intake';
import {
  applyObservationsToMask,
  DEFAULT_STRUCTURE_DISCREPANCY_DEG,
} from './maskUpdater';
import { buildSeasonViewModel } from './seasonPresenter';
import { SunResultCard } from './components/SunResultCard';
import { SunSpotFlow } from './components/SunSpotFlow';

const PICTON: Spot = {
  id: 'picton-4a',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

function makeLidarMask(
  leaf: 'on' | 'off',
  fn: (az: number) => {
    lo: number;
    hi: number;
    occluder: OccluderKind;
    terrainElDeg: number;
  },
): HorizonMask {
  const lo = new Array<number>(HORIZON_MASK_BINS);
  const hi = new Array<number>(HORIZON_MASK_BINS);
  const occluder = new Array<OccluderKind>(HORIZON_MASK_BINS);
  const terrainElDeg = new Array<number>(HORIZON_MASK_BINS);
  for (let a = 0; a < HORIZON_MASK_BINS; a++) {
    const v = fn(a);
    lo[a] = v.lo;
    hi[a] = v.hi;
    occluder[a] = v.occluder;
    terrainElDeg[a] = v.terrainElDeg;
  }
  return {
    spotId: PICTON.id,
    leaf,
    binDeg: 1,
    lo,
    hi,
    occluder,
    terrainElDeg,
  };
}

describe('Phase 4A Step 3: Tier C skyScan fusion, bare_all_year, structure alignment, borderline verdicts & flow', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('unconditionally overrides overlapping and disjoint lidar across BOTH seasons, propagates bare_all_year/structure/terrain, and tracks skyscan provenance', () => {
    // 2022 lidar has trees ('vegetation') [20, 26] in 150..210
    const lidarPriorMask = makeLidarMask('on', (az) =>
      az >= 150 && az <= 210
        ? { lo: 20, hi: 26, occluder: 'vegetation', terrainElDeg: 4 }
        : { lo: 6, hi: 8, occluder: 'terrain', terrainElDeg: 6 },
    );

    const observations: Observation[] = [
      // Winter (leaf: 'off') skyScan shows open terrain [3, 7] at 160..170 where 2022 lidar had vegetation [20, 26]
      {
        spotId: PICTON.id,
        utc: '2026-12-09T17:00:00Z',
        sunAzDeg: 165,
        sunElDeg: 5,
        kind: 'skyScan',
        maskElDeg: 5,
        maskElHalfWidthDeg: 2,
        azRangeDeg: [160, 170],
        confidence: 0.9,
        leaf: 'off',
        occluder: 'terrain',
        source: { scanMethod: 'sweep', compassMethod: 'sun-lock' },
      },
      // Overlapping elevation (23° inside lidar [20, 26]!) tagged 'bare_all_year' in summer -> MUST STILL override lidar & occluder in BOTH seasons!
      {
        spotId: PICTON.id,
        utc: '2026-07-15T17:00:00Z',
        sunAzDeg: 185,
        sunElDeg: 23,
        kind: 'skyScan',
        maskElDeg: 23,
        azRangeDeg: [180, 190],
        confidence: 0.85,
        leaf: 'on',
        occluder: 'bare_all_year',
        source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
      },
      // Winter skyScan shows cleared vegetation -> open sky (5° 'vegetation' or 'terrain') at 195..205 -> overrides June leafOn too!
      {
        spotId: PICTON.id,
        utc: '2026-12-09T17:00:00Z',
        sunAzDeg: 200,
        sunElDeg: 5,
        kind: 'skyScan',
        maskElDeg: 5,
        maskElHalfWidthDeg: 1.5,
        azRangeDeg: [195, 205],
        confidence: 0.88,
        leaf: 'off',
        occluder: 'vegetation',
        source: { scanMethod: 'manual-points', compassMethod: 'manual' },
      },
    ];

    const res = applyObservationsToMask(PICTON.id, observations, {
      lidarPrior: {
        combinedMask: lidarPriorMask,
        datasetLabel: 'HRDEM 1 m (2022)',
      },
    });

    // Bin 165: overridden unconditionally to [3, 7], 'terrain', terrainElDeg=5 in BOTH leafOn and leafOff
    expect(res.leafOnMask.lo[165]).toBe(3);
    expect(res.leafOnMask.hi[165]).toBe(7);
    expect(res.leafOnMask.occluder![165]).toBe('terrain');
    expect(res.leafOnMask.terrainElDeg![165]).toBe(5);
    expect(res.leafOffMask.lo[165]).toBe(3);
    expect(res.leafOffMask.hi[165]).toBe(7);
    expect(res.leafOffMask.occluder![165]).toBe('terrain');

    // Bin 185: overlapping interval [20, 26] vs [21, 25] -> MUST NOT intersect with lidar; uses exact skyScan [21, 25] & 'bare_all_year' in BOTH seasons
    expect(res.leafOnMask.lo[185]).toBe(21);
    expect(res.leafOnMask.hi[185]).toBe(25);
    expect(res.leafOnMask.occluder![185]).toBe('bare_all_year');
    expect(res.leafOffMask.lo[185]).toBe(21);
    expect(res.leafOffMask.hi[185]).toBe(25);
    expect(res.leafOffMask.occluder![185]).toBe('bare_all_year');

    // Bin 200: winter scan overrides stale 2022 lidar in June leafOn too!
    expect(res.leafOnMask.lo[200]).toBe(3.5);
    expect(res.leafOnMask.hi[200]).toBe(6.5);
    expect(res.leafOnMask.occluder![200]).toBe('vegetation');
    expect(res.leafOffMask.lo[200]).toBe(3.5);
    expect(res.leafOffMask.hi[200]).toBe(6.5);

    // Provenance tracks skyscan separately from lidarOnlyBins
    expect(res.provenance.on[165]).toBe('skyscan');
    expect(res.provenance.off[185]).toBe('skyscan');
    expect(res.provenance.skyScanBins).toBe(33);
    expect(res.provenance.lidarOnlyBins).toBe(360 - 33);
    expect(res.provenance.photoAndLidarBins).toBe(0);
    expect(res.conflicts).toHaveLength(0);
  });

  it('triggers structureAlignmentCheck ONLY when skyScan disagrees > 5° on lidar structure bins (never on vegetation)', () => {
    const lidar = makeLidarMask('on', (az) => {
      if (az >= 100 && az <= 120) {
        return { lo: 20, hi: 20, occluder: 'vegetation', terrainElDeg: 4 };
      }
      if (az >= 240 && az <= 250) {
        return { lo: 30, hi: 30, occluder: 'structure', terrainElDeg: 4 };
      }
      return { lo: 5, hi: 5, occluder: 'terrain', terrainElDeg: 5 };
    });

    // 1. Huge 15° difference on 'vegetation' + minor 3° difference on 'structure' -> NO alignment alert
    const vegDiffOnly: Observation[] = [
      {
        spotId: PICTON.id,
        utc: '2026-06-21T12:00:00Z',
        sunAzDeg: 110,
        sunElDeg: 35,
        kind: 'skyScan',
        maskElDeg: 35, // +15° vs lidar vegetation 20°
        azRangeDeg: [100, 120],
        confidence: 0.9,
        leaf: 'on',
        occluder: 'vegetation',
        source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
      },
      {
        spotId: PICTON.id,
        utc: '2026-06-21T12:00:00Z',
        sunAzDeg: 245,
        sunElDeg: 33,
        kind: 'skyScan',
        maskElDeg: 33, // +3° vs lidar structure 30° (<= 5°)
        azRangeDeg: [240, 250],
        confidence: 0.9,
        leaf: 'on',
        occluder: 'structure',
        source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
      },
    ];
    const resOk = applyObservationsToMask(PICTON.id, vegDiffOnly, {
      lidarPrior: { combinedMask: lidar },
    });
    expect(resOk.structureAlignmentCheck?.discrepancyThresholdDeg).toBe(
      DEFAULT_STRUCTURE_DISCREPANCY_DEG,
    );
    expect(resOk.structureAlignmentCheck?.comparedBins).toBe(11);
    expect(resOk.structureAlignmentCheck?.maxAbsDiffDeg).toBe(3);
    expect(resOk.structureAlignmentCheck?.needsAlignmentCheck).toBe(false);

    // 2. 8° difference on 'structure' -> needsAlignmentCheck === true
    const structDiff: Observation[] = [
      {
        spotId: PICTON.id,
        utc: '2026-06-21T12:00:00Z',
        sunAzDeg: 245,
        sunElDeg: 22,
        kind: 'skyScan',
        maskElDeg: 22, // -8° vs lidar structure 30° (> 5°)
        azRangeDeg: [240, 250],
        confidence: 0.9,
        leaf: 'on',
        occluder: 'structure',
        source: { scanMethod: 'sweep', compassMethod: 'magnetic' },
      },
    ];
    const resAlert = applyObservationsToMask(PICTON.id, structDiff, {
      lidarPrior: { combinedMask: lidar },
    });
    expect(resAlert.structureAlignmentCheck?.comparedBins).toBe(11);
    expect(resAlert.structureAlignmentCheck?.maxAbsDiffDeg).toBe(8);
    expect(resAlert.structureAlignmentCheck?.medianAbsDiffDeg).toBe(8);
    expect(resAlert.structureAlignmentCheck?.needsAlignmentCheck).toBe(true);
  });

  it('activates Filtered (bare branches) in BOTH June (leaf=on) and December (leaf=off) for bare_all_year while keeping directSunH strictly unobstructed', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    // Standing dead tree line 60° across 95..265 (shades June morning/late-afternoon hours & Sep midday, plus Dec 21 completely)
    const deadTreeMaskOn = makeLidarMask('on', (az) =>
      az >= 95 && az <= 265
        ? { lo: 60, hi: 60, occluder: 'bare_all_year', terrainElDeg: 4 }
        : { lo: 5, hi: 5, occluder: 'terrain', terrainElDeg: 5 },
    );
    const deadTreeMaskOff: HorizonMask = { ...deadTreeMaskOn, leaf: 'off' };

    const junDeadVm = buildSeasonViewModel(PICTON, deadTreeMaskOn, deadTreeMaskOff, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(junDeadVm.hasLeafOffVegetationRange).toBe(true);
    expect(junDeadVm.daySeriesFiltered?.some(Boolean)).toBe(true);
    expect(junDeadVm.dayMax.energyKWhM2.clear).toBeGreaterThan(
      junDeadVm.dayMin.energyKWhM2.clear,
    );
    // Approved A1 rule: directSunH reflects strictly unobstructed sun (no bare-branch credit)
    const liveVegOn = makeLidarMask('on', (az) =>
      az >= 95 && az <= 265
        ? { lo: 60, hi: 60, occluder: 'vegetation', terrainElDeg: 4 }
        : { lo: 5, hi: 5, occluder: 'terrain', terrainElDeg: 5 },
    );
    const junLiveVm = buildSeasonViewModel(PICTON, liveVegOn, liveVegOn, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(junDeadVm.day.directSunH).toEqual(junLiveVm.day.directSunH);
    expect(junDeadVm.season.directSunH).toEqual(junLiveVm.season.directSunH);
    expect(junLiveVm.daySeriesFiltered?.some(Boolean)).toBe(false);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SunResultCard, {
          viewModel: junDeadVm,
          analyzedPhotos: [],
          leafConfig: { mode: 'pec-default' },
          selectedDate: '2026-06-21',
          heightAboveGroundM: 0,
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

    const junSvg = container.querySelector<SVGSVGElement>('.analysis-day-panel svg')!;
    expect(junSvg.querySelectorAll('rect[data-band-kind="filtered"]').length).toBeGreaterThanOrEqual(1);
    expect(junSvg.querySelectorAll('path[data-segment-kind="filtered-high"]').length).toBeGreaterThanOrEqual(1);
    expect(junSvg.querySelectorAll('path[data-segment-kind="filtered-low"]').length).toBeGreaterThanOrEqual(1);
    expect(container.textContent).toContain('Filtered (bare branches)');

    // Dec 21 also renders filtered bands for bare_all_year
    const decDeadVm = buildSeasonViewModel(PICTON, deadTreeMaskOn, deadTreeMaskOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-12-21',
    });
    expect(decDeadVm.daySeriesFiltered?.some(Boolean)).toBe(true);
    expect(decDeadVm.hasLeafOffVegetationRange).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('displays explicit Borderline titles and plain-language 2022 aerial survey notice that clears once skyScan covers the sun path', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    // 1. Borderline full sun / part sun (season directSunH straddles 6h with <= 2h mask uncertainty)
    // South wall 46° across 130..230 gives ~5.4h in May/Sep (< 6h) and ~7.2h in Jun (>= 6h)
    const straddle6Mask = makeLidarMask('on', (az) =>
      az >= 130 && az <= 230
        ? { lo: 46, hi: 46, occluder: 'structure', terrainElDeg: 4 }
        : { lo: 5, hi: 5, occluder: 'terrain', terrainElDeg: 5 },
    );
    const lidarRes = applyObservationsToMask(PICTON.id, [], {
      lidarPrior: { combinedMask: straddle6Mask, datasetLabel: 'HRDEM 1 m (2022)' },
    });
    const vm6 = buildSeasonViewModel(PICTON, lidarRes.leafOnMask, lidarRes.leafOffMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
      provenance: lidarRes.provenance,
      structureAlignmentCheck: lidarRes.structureAlignmentCheck,
    });
    expect(vm6.season.directSunH[0]).toBeGreaterThanOrEqual(3);
    expect(vm6.season.directSunH[0]).toBeLessThan(6);
    expect(vm6.season.directSunH[1]).toBeGreaterThanOrEqual(6);
    expect(vm6.plantAnswerTitle).toBe('Borderline: full sun / part sun');
    expect(vm6.uses2022SurveyOnSunPath).toBe(true);
    expect(vm6.surveyNoticeText).toContain('2022 aerial survey');
    expect(vm6.surveyNoticeText).not.toMatch(/\b(lidar|GIS)\b/i);

    // 2. Borderline part sun / shade (season directSunH straddles 3h, stays < 6h)
    // Open only in a 90° midday window (135..225 at 35°), shaded 75° elsewhere -> ~4.0h in Jun, < 3h in Sep
    const straddle3Mask = makeLidarMask('on', (az) =>
      az >= 135 && az <= 225
        ? { lo: 35, hi: 35, occluder: 'structure', terrainElDeg: 4 }
        : { lo: 75, hi: 75, occluder: 'structure', terrainElDeg: 5 },
    );
    const vm3 = buildSeasonViewModel(PICTON, straddle3Mask, straddle3Mask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(vm3.season.directSunH[0]).toBeLessThan(3);
    expect(vm3.season.directSunH[1]).toBeGreaterThanOrEqual(3);
    expect(vm3.season.directSunH[1]).toBeLessThan(6);
    expect(vm3.plantAnswerTitle).toBe('Borderline: part sun / shade');

    // 2b. Borderline full sun / part sun / shade (straddles both 3h and 6h across May-Sep)
    // 100..260 at 48° gives >6h in Jun (max el 69.4°) and 0h in Sep (max el 46.1° < 48°)
    const straddleAllMask = makeLidarMask('on', (az) =>
      az >= 100 && az <= 260
        ? { lo: 48, hi: 48, occluder: 'structure', terrainElDeg: 4 }
        : { lo: 75, hi: 75, occluder: 'structure', terrainElDeg: 5 },
    );
    const vmAll = buildSeasonViewModel(PICTON, straddleAllMask, straddleAllMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(vmAll.season.directSunH[0]).toBeLessThan(3);
    expect(vmAll.season.directSunH[1]).toBeGreaterThanOrEqual(6);
    expect(vmAll.plantAnswerTitle).toBe('Borderline: full sun / part sun / shade');

    // 3. Full skyScan across sun path clears uses2022SurveyOnSunPath
    const scanPoints = [];
    for (let az = 50; az <= 310; az += 5) {
      scanPoints.push({ azDeg: az, elDeg: az >= 130 && az <= 230 ? 46 : 5 });
    }
    const scanResult = processSkyScan({
      spotId: PICTON.id,
      captureUtc: '2026-06-21T16:00:00Z',
      tz: PICTON.tz,
      manualPoints: scanPoints,
      spanTags: [{ startAzDeg: 130, endAzDeg: 230, occluder: 'structure' }],
    });
    const scanFused = applyObservationsToMask(PICTON.id, scanResult.observations, {
      lidarPrior: { combinedMask: straddle6Mask, datasetLabel: 'HRDEM 1 m (2022)' },
    });
    const vmScanned = buildSeasonViewModel(PICTON, scanFused.leafOnMask, scanFused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
      provenance: scanFused.provenance,
      structureAlignmentCheck: scanFused.structureAlignmentCheck,
    });
    expect(vmScanned.uses2022SurveyOnSunPath).toBe(false);
    expect(vmScanned.surveyNoticeText).toBeUndefined();

    // Render Result Card with 2022 survey notice and verify zero GIS/lidar jargon outside <details>
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(SunResultCard, {
          viewModel: vm6,
          analyzedPhotos: [],
          leafConfig: { mode: 'pec-default' },
          selectedDate: '2026-06-21',
          heightAboveGroundM: 0,
          onChangeDate: () => {},
          onChangeLeafConfig: () => {},
          onChangeHeightM: () => {},
          onRunGemini: async () => {},
          geminiBusy: false,
          onAddMorePhotos: () => {},
          onAdjustSpotTap: () => {},
          onScanSkyline: () => {},
          onStartOver: () => {},
        }),
      );
    });
    const mainClone = container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    expect(mainClone.textContent).toContain('Borderline: full sun / part sun');
    expect(mainClone.textContent).toContain('2022 aerial survey');
    expect(mainClone.textContent).not.toContain('Compass check:');
    expect(mainClone.textContent).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI|lidar|GIS)\b/i,
    );

    // Alignment alert renders ONLY when structureAlignmentCheck.needsAlignmentCheck === true
    await act(async () => {
      root.render(
        createElement(SunResultCard, {
          viewModel: {
            ...vmScanned,
            structureAlignmentCheck: {
              comparedBins: 15,
              medianAbsDiffDeg: 9,
              maxAbsDiffDeg: 11,
              medianSignedDiffDeg: 9,
              discrepancyThresholdDeg: 5,
              needsAlignmentCheck: true,
            },
          },
          analyzedPhotos: [],
          leafConfig: { mode: 'pec-default' },
          selectedDate: '2026-06-21',
          heightAboveGroundM: 0,
          onChangeDate: () => {},
          onChangeLeafConfig: () => {},
          onChangeHeightM: () => {},
          onRunGemini: async () => {},
          geminiBusy: false,
          onAddMorePhotos: () => {},
          onAdjustSpotTap: () => {},
          onScanSkyline: () => {},
          onStartOver: () => {},
        }),
      );
    });
    expect(container.textContent).toContain('Compass check:');
    expect(container.textContent).toContain('11°');
    expect(container.textContent).not.toContain('2022 aerial survey');

    await act(async () => {
      root.unmount();
    });
  });

  it('completes the primary Tier C SunSpotFlow -> SkyScanCapture -> SunResultCard flow in <= 3 screens with zero network calls', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected fetch during offline SkyScan flow!');
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SunSpotFlow, {
          initialSpot: {
            id: PICTON.id,
            lat: PICTON.lat,
            lon: PICTON.lon,
            tz: PICTON.tz,
            label: 'Picton, ON',
          },
        }),
      );
    });

    // Screen 1: Scan skyline (here now) is the primary action
    const scanBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Scan skyline (here now)'),
    );
    expect(scanBtn).toBeDefined();
    await act(async () => {
      scanBtn!.click();
    });

    // Inside SkyScanCapture: add manual points across the south sky, then Review & tag
    const azInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Manual direction degrees"]',
    )!;
    const elInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Manual skyline height degrees"]',
    )!;
    const markBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ Mark point'),
    )!;

    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    for (const az of [90, 135, 180, 225, 270]) {
      await act(async () => {
        nativeSetter.call(azInput, String(az));
        azInput.dispatchEvent(new Event('input', { bubbles: true }));
        azInput.dispatchEvent(new Event('change', { bubbles: true }));
        nativeSetter.call(elInput, '40');
        elInput.dispatchEvent(new Event('input', { bubbles: true }));
        elInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => {
        markBtn.click();
      });
    }

    const reviewBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Review & tag skyline'),
    )!;
    await act(async () => {
      reviewBtn.click();
    });

    // Tag whole scan as dead trees (bare_all_year) and finish
    const wholeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Whole scan'),
    )!;
    await act(async () => {
      wholeBtn.click();
    });
    const deadTagBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Dead trees'),
    )!;
    await act(async () => {
      deadTagBtn.click();
    });
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save sky scan'),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    // Screen 3: SunResultCard renders with Filtered (bare branches) on Jun 21 and zero banned jargon
    expect(container.textContent).toContain('Can I plant a full-sun plant here?');
    expect(container.textContent).toContain('1. Skyline scan ✓');
    expect(container.textContent).toContain('Filtered (bare branches)');
    const mainClone = container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    expect(mainClone.textContent).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI|lidar|GIS)\b/i,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
