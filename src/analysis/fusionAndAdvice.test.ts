// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Observation,
  type Spot,
} from '@contracts/types';
import { createFixtureSet } from '@src/intake/__fixtures__/generateFixtures';
import {
  applyLidarPriorToSpot,
  parseLidarPriorJson,
  toLidarPriorInput,
} from './lidarPrior';
import {
  applyObservationsToMask,
  createEmptyHorizonMask,
  evaluateSeasonMaskCoverage,
} from './maskUpdater';
import { buildSeasonViewModel } from './seasonPresenter';
import { SunResultCard } from './components/SunResultCard';
import { SunSpotFlow } from './components/SunSpotFlow';
import type { RgbImageData } from './types';

const PICTON: Spot = {
  id: 'picton-3b',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

function makeLidarMask(
  leaf: 'on' | 'off',
  loVal = 5,
  hiVal = 8,
  occluderVal: 'terrain' | 'vegetation' | 'structure' | 'unknown' = 'terrain',
  terrainVal = 2,
): HorizonMask {
  return {
    spotId: PICTON.id,
    leaf,
    binDeg: 1,
    lo: new Array<number>(HORIZON_MASK_BINS).fill(loVal),
    hi: new Array<number>(HORIZON_MASK_BINS).fill(hiVal),
    occluder: new Array(HORIZON_MASK_BINS).fill(occluderVal),
    terrainElDeg: new Array<number>(HORIZON_MASK_BINS).fill(terrainVal),
  };
}

function makeRichTestRgb(): RgbImageData {
  const w = 160;
  const h = 120;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inShadow = x >= w * 0.5;
      if (inShadow) {
        data[idx] = 35;
        data[idx + 1] = 58;
        data[idx + 2] = 74;
      } else {
        data[idx] = 148;
        data[idx + 1] = 188;
        data[idx + 2] = 90;
      }
      data[idx + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

describe('Phase 3B: Per-bin lidar-photo fusion, leaf-off range, seasonal advice, DLI & prior loader', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('fuses lidar priors and photos via per-bin interval intersection, photo override, dappled exclusion, and unknown-leaf geodata seeding', () => {
    const lidarOn = makeLidarMask('on', 15, 25, 'vegetation', 18);
    lidarOn.lo[90] = 20;
    lidarOn.hi[90] = 28;
    lidarOn.occluder![90] = 'vegetation';
    lidarOn.terrainElDeg![90] = 18;

    lidarOn.lo[120] = 12;
    lidarOn.hi[120] = 20;
    lidarOn.occluder![120] = 'vegetation';
    lidarOn.terrainElDeg![120] = 10;

    lidarOn.lo[200] = 20;
    lidarOn.hi[200] = 26;
    lidarOn.occluder![200] = 'vegetation';
    lidarOn.terrainElDeg![200] = 10;

    const observations: Observation[] = [
      // Compatible photo narrows lidar interval [15, 25] -> [15, 21] (photo+lidar)
      {
        spotId: PICTON.id,
        utc: '2026-06-21T17:10:00Z',
        sunAzDeg: 180,
        sunElDeg: 21,
        kind: 'lit',
        confidence: 0.9,
        leaf: 'on',
        source: { photoId: 'compat-lit' },
      },
      // Compatible shaded narrows [15, 21] -> [18, 21]
      {
        spotId: PICTON.id,
        utc: '2026-06-21T17:12:00Z',
        sunAzDeg: 180,
        sunElDeg: 18,
        kind: 'shaded',
        confidence: 0.85,
        leaf: 'on',
        source: { photoId: 'compat-shaded' },
      },
      // Conflicting photo (lit @ 14° vs lidar [20, 28]) -> empty intersection -> photo wins!
      {
        spotId: PICTON.id,
        utc: '2026-06-21T13:00:00Z',
        sunAzDeg: 90,
        sunElDeg: 14,
        kind: 'lit',
        confidence: 0.92,
        leaf: 'on',
        source: { photoId: 'cleared-tree' },
      },
      // Conflicting shaded photo (shaded @ 30° vs lidar [12, 20]) -> photo wins!
      {
        spotId: PICTON.id,
        utc: '2026-06-21T14:00:00Z',
        sunAzDeg: 120,
        sunElDeg: 30,
        kind: 'shaded',
        confidence: 0.88,
        leaf: 'on',
        source: { photoId: 'new-wall' },
      },
      // Low-confidence dappled light (< 0.5) MUST stay excluded and NEVER alter lidar bin 200
      {
        spotId: PICTON.id,
        utc: '2026-06-21T18:00:00Z',
        sunAzDeg: 200,
        sunElDeg: 5,
        kind: 'lit',
        confidence: 0.42,
        leaf: 'on',
        source: { photoId: 'dappled-skip' },
      },
    ];

    const res = applyObservationsToMask(PICTON.id, observations, {
      lidarPrior: {
        combinedMask: lidarOn,
        datasetLabel: 'HRDEM 1 m (2022)',
      },
    });

    // Bin 180: intersected [18, 21], preserved vegetation & terrainElDeg
    expect(res.leafOnMask.lo[180]).toBeCloseTo(18, 6);
    expect(res.leafOnMask.hi[180]).toBeCloseTo(21, 6);
    expect(res.leafOnMask.occluder![180]).toBe('vegetation');
    expect(res.leafOnMask.terrainElDeg![180]).toBe(18);
    expect(res.provenance.on[180]).toBe('photo+lidar');

    // Bin 90: photo override -> [0, 14], vegetation cleared to 'unknown', terrainElDeg clamped <= 14
    expect(res.leafOnMask.lo[90]).toBe(0);
    expect(res.leafOnMask.hi[90]).toBeCloseTo(14, 6);
    expect(res.leafOnMask.occluder![90]).toBe('unknown');
    expect(res.leafOnMask.terrainElDeg![90]).toBe(14);
    expect(res.provenance.on[90]).toBe('photo-override');

    // Bin 120: shaded photo override -> [30, 90], vegetation cleared to 'unknown'
    expect(res.leafOnMask.lo[120]).toBeCloseTo(30, 6);
    expect(res.leafOnMask.hi[120]).toBe(90);
    expect(res.leafOnMask.occluder![120]).toBe('unknown');
    expect(res.provenance.on[120]).toBe('photo-override');

    // Bin 200: dappled photo ignored -> lidar untouched
    expect(res.ignoredLowConfidenceCount).toBe(1);
    expect(res.leafOnMask.lo[200]).toBe(20);
    expect(res.leafOnMask.hi[200]).toBe(26);
    expect(res.leafOnMask.occluder![200]).toBe('vegetation');
    expect(res.provenance.on[200]).toBe('lidar');

    // combinedMask seeded leafOffMask too!
    expect(res.leafOffMask.leaf).toBe('off');
    expect(res.leafOffMask.lo[200]).toBe(20);
    expect(res.leafOffMask.occluder![200]).toBe('vegetation');

    // Provenance counts & conflicts
    expect(res.conflicts.filter((c) => c.resolution === 'photo-override')).toHaveLength(2);
    expect(res.provenance.photoAndLidarBins).toBe(1);
    expect(res.provenance.photoOverrideBins).toBe(2);
    expect(res.provenance.lidarOnlyBins).toBe(357);
    expect(res.provenance.photoOnlyBins).toBe(0);
    expect(res.provenance.datasetLabel).toBe('HRDEM 1 m (2022)');
    expect(res.provenance.summary).toContain('HRDEM 1 m (2022)');

    // Geodata `leaf: 'unknown'` ALWAYS seeds BOTH masks even when unknownLeafPolicy === 'ignore'
    const geoObs: Observation[] = [
      {
        spotId: PICTON.id,
        utc: '2026-06-21T12:00:00Z',
        sunAzDeg: 180,
        sunElDeg: 25,
        kind: 'geodata',
        maskElDeg: 25,
        azRangeDeg: [179, 181],
        confidence: 0.9,
        leaf: 'unknown',
        source: { dataset: 'HRDEM-geodata' },
        occluder: 'vegetation',
        terrainElDeg: 4,
      },
    ];
    const geoRes = applyObservationsToMask(PICTON.id, geoObs); // default unknownLeafPolicy = 'ignore'
    expect(geoRes.ignoredUnknownLeafCount).toBe(0);
    expect(geoRes.leafOnMask.lo[180]).toBeCloseTo(24, 2);
    expect(geoRes.leafOffMask.lo[180]).toBeCloseTo(24, 2);
    expect(geoRes.leafOnMask.occluder![180]).toBe('vegetation');
    expect(geoRes.leafOffMask.occluder![180]).toBe('vegetation');
    expect(geoRes.leafOffMask.terrainElDeg![180]).toBe(4);
    expect(geoRes.provenance.on[180]).toBe('lidar');
    expect(geoRes.provenance.off[180]).toBe('lidar');
  });

  it('surfaces bare-branch leaf-off vegetation range in buildSeasonViewModel & SunResultCard, but exact single values for structures', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    // Deciduous vegetation treeline 35° to the south (blocks Dec 21 sun max 22.6° -> 0h unobstructed, transmits bare-branch!)
    const vegMask = makeLidarMask('off', 35, 35, 'vegetation', 2);
    const vegVm = buildSeasonViewModel(PICTON, vegMask, vegMask, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-11-29',
      forceLeaf: 'off',
    });

    expect(vegVm.dayRangeWidthH).toBe(0);
    expect(vegVm.hasLeafOffVegetationRange).toBe(true);
    expect(vegVm.dayMax.energyKWhM2.clear).toBeGreaterThan(vegVm.dayMin.energyKWhM2.clear);
    expect(vegVm.dayMax.dliMol ?? 0).toBeGreaterThan(vegVm.dayMin.dliMol ?? 0);
    expect(vegVm.effectiveSvfValue).toBeGreaterThan(vegVm.svfValue);

    // Opaque house/structure at 35° to the south -> NO leaf-off range!
    const houseMask = makeLidarMask('off', 35, 35, 'structure', 2);
    const houseVm = buildSeasonViewModel(PICTON, houseMask, houseMask, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-11-29',
      forceLeaf: 'off',
    });

    expect(houseVm.dayRangeWidthH).toBe(0);
    expect(houseVm.hasLeafOffVegetationRange).toBe(false);
    expect(houseVm.dayMax.energyKWhM2.clear).toBe(houseVm.dayMin.energyKWhM2.clear);
    expect(houseVm.effectiveSvfValue).toBe(houseVm.svfValue);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderCard = async (vm: typeof vegVm) => {
      await act(async () => {
        root.render(
          createElement(SunResultCard, {
            viewModel: vm,
            analyzedPhotos: [],
            leafConfig: { mode: 'always-off' },
            selectedDate: '2026-12-21',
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
    };

    // Vegetation leaf-off renders min-max range tile & bare-branch note + Clear-day DLI labeling
    await renderCard(vegVm);
    expect(container.textContent).toContain('Clear day (min–max range)');
    expect(container.textContent).toContain('Bare-branch range: evergreen to deciduous');
    expect(container.textContent).toContain('Clear-day plant light ≈');
    expect(container.textContent).toContain('mol/m²/day (DLI)');

    const detailsEl = container.querySelector('details.analysis-details')!;
    expect(detailsEl.textContent).toContain('Daily Light Integral');
    expect(detailsEl.textContent).toContain('leaf-off effective SVF');

    // Structure leaf-off renders exact single value tile (no false leaf-off range)
    await renderCard(houseVm);
    expect(container.textContent).toContain('Clear day (max possible)');
    expect(container.textContent).not.toContain('Clear day (min–max range)');
    expect(container.textContent).not.toContain('Bare-branch range: evergreen to deciduous');
    expect(container.textContent).toContain('Clear-day plant light ≈');

    // Main path outside closed <details> remains jargon-free
    const mainClone = container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    expect(mainClone.textContent).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI)\b/i,
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('gives seasonally-possible photo advice: never suggests today on Nov 29 for June-only gaps, and suggests today on Jun 21', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    // Mask is narrowed everywhere in the Nov 29 corridor (115..245) to [0, 0],
    // leaving ONLY June morning (60..105) and June evening (255..300) uncertain [0, 90]!
    const summerGapMask = createEmptyHorizonMask(PICTON.id, 'on');
    summerGapMask.lo.fill(0);
    summerGapMask.hi.fill(0);
    for (let a = 60; a <= 105; a++) {
      summerGapMask.lo[a] = 0;
      summerGapMask.hi[a] = 90;
    }
    for (let a = 255; a <= 300; a++) {
      summerGapMask.lo[a] = 0;
      summerGapMask.hi[a] = 90;
    }

    // 1. Inspect on Nov 29: gaps are unreachable today!
    const novCov = evaluateSeasonMaskCoverage(PICTON, summerGapMask, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
      currentDate: '2026-11-29',
    });
    expect(novCov.hasEnoughPhotos).toBe(false);
    expect(novCov.seasonalAdvice.canMeasureToday).toBe(false);
    expect(novCov.seasonalAdvice.adviceText).toContain('from your album');
    expect(novCov.seasonalAdvice.adviceText).toContain('can be measured from');
    expect(novCov.seasonalAdvice.adviceText.toLowerCase()).not.toContain('today');

    const novVm = buildSeasonViewModel(PICTON, summerGapMask, summerGapMask, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-11-29',
    });
    expect(novVm.daySeasonalAdvice.canMeasureToday).toBe(false);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        createElement(SunResultCard, {
          viewModel: novVm,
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

    const verdictBannerText =
      container.querySelector('.analysis-verdict-banner')?.textContent ?? '';
    const dayPanelParagraphs = Array.from(
      container.querySelectorAll('.analysis-day-panel > p'),
    ).map((p) => p.textContent ?? '');
    const dayAdviceText = dayPanelParagraphs[1] ?? '';

    expect(verdictBannerText).toContain('from your album');
    expect(verdictBannerText).toContain('can be measured from');
    expect(verdictBannerText.toLowerCase()).not.toContain('today');
    expect(dayAdviceText).toContain('from your album');
    expect(dayAdviceText).toContain('can be measured from');
    expect(dayAdviceText.toLowerCase()).not.toContain('today');

    // Also verify a summer-peak-only elevation gap (63..69.5 deg at south 175..185, width 6.5° > 5°) on Nov 29 -> May–July, firstMeasurableMonth = May
    const highJuneGap = createEmptyHorizonMask(PICTON.id, 'on');
    highJuneGap.lo.fill(0);
    highJuneGap.hi.fill(0);
    for (let a = 175; a <= 185; a++) {
      highJuneGap.lo[a] = 63;
      highJuneGap.hi[a] = 69.5;
    }
    const highGapCov = evaluateSeasonMaskCoverage(PICTON, highJuneGap, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
      currentDate: '2026-11-29',
    });
    expect(highGapCov.seasonalAdvice.canMeasureToday).toBe(false);
    expect(highGapCov.seasonalAdvice.firstMeasurableMonthName).toBe('May');
    expect(highGapCov.seasonalAdvice.adviceText).toContain('May–August');
    expect(highGapCov.seasonalAdvice.adviceText).toContain('can be measured from May');
    expect(highGapCov.seasonalAdvice.adviceText.toLowerCase()).not.toContain('today');

    // 2. Inspect on Jun 21: gaps ARE reachable today at morning/evening hours!
    const junCov = evaluateSeasonMaskCoverage(PICTON, summerGapMask, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
      currentDate: '2026-06-21',
    });
    expect(junCov.seasonalAdvice.canMeasureToday).toBe(true);
    expect(junCov.seasonalAdvice.todayTimes.length).toBeGreaterThanOrEqual(1);
    expect(junCov.seasonalAdvice.adviceText).toContain('today');
    expect(junCov.seasonalAdvice.todayTimes).not.toContain('1 pm');

    await act(async () => {
      root.unmount();
    });
  });

  it('validates StoredSpotMaskReport lidar prior JSON, honors Condition 4 (omits non-finite aspectDeg), and integrates into SunSpotFlow Details', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const leafOnMask = makeLidarMask('on', 10, 12, 'vegetation', 2);
    const leafOffMask = makeLidarMask('off', 10, 12, 'vegetation', 2);
    const combinedMask = makeLidarMask('on', 10, 12, 'vegetation', 2);

    // StoredSpotMaskReport shape with non-finite aspectDeg (null after JSON stringify of NaN)
    const rawReportNonFinite = JSON.stringify({
      spotId: 'yard-a',
      spotLabel: 'South Garden Bed',
      tz: 'America/Toronto',
      spotGroundElevM: 92.4,
      localTilt: {
        slopeDeg: 4.5,
        aspectDeg: Number.NaN,
        sampleCount: 49,
        radiusM: 5,
      },
      leafOnMask,
      leafOffMask,
      combinedMask,
    });

    const parsedFlatAspect = parseLidarPriorJson(rawReportNonFinite);
    expect(parsedFlatAspect.elevM).toBeCloseTo(92.4, 2);
    expect(parsedFlatAspect.slopeDeg).toBeCloseTo(4.5, 2);
    expect(parsedFlatAspect.aspectDeg).toBeUndefined();
    expect(parsedFlatAspect.datasetLabel).toBe('South Garden Bed');

    const spotNoAspect = applyLidarPriorToSpot(PICTON, parsedFlatAspect);
    expect(spotNoAspect.elevM).toBeCloseTo(92.4, 2);
    expect(spotNoAspect.slopeDeg).toBeCloseTo(4.5, 2);
    expect('aspectDeg' in spotNoAspect).toBe(false);

    // Finite aspectDeg propagates cleanly
    const parsedSloped = parseLidarPriorJson({
      spotElevM: 101.2,
      dataset: 'HRDEM 2022',
      localTilt: { slopeDeg: 8.0, aspectDeg: 180 },
      combinedMask,
    });
    expect(parsedSloped.aspectDeg).toBe(180);
    const spotSloped = applyLidarPriorToSpot(PICTON, parsedSloped);
    expect(spotSloped.aspectDeg).toBe(180);
    expect(toLidarPriorInput(parsedSloped).combinedMask).toBeDefined();

    // Invalid priors reject cleanly
    expect(() => parseLidarPriorJson('{}')).toThrow();
    expect(() => parseLidarPriorJson('not-json')).toThrow();

    // End-to-end load inside SunSpotFlow Details with zero network calls
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected fetch!');
    });
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mock-prior-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const fixtures = createFixtureSet();
    const f1Found = fixtures.find((f) => f.fileName === '01_picton_summer_offset.jpg')!;
    const f1 = new File([new Uint8Array(f1Found.bytes).buffer], f1Found.fileName, {
      type: 'image/jpeg',
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SunSpotFlow, {
          decodePhoto: async () => makeRichTestRgb(),
        }),
      );
    });

    const photoInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(photoInput, 'files', { configurable: true, value: [f1] });
    await act(async () => {
      photoInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    const stage = container.querySelector<HTMLElement>('.analysis-tap-stage')!;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 150,
      right: 200,
      bottom: 150,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 40, clientY: 75 }));
    });
    const seeResultsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('See sun results'),
    )!;
    await act(async () => {
      seeResultsBtn.click();
    });

    // Open Details and load precomputed lidar prior (.json)
    const detailsEl = container.querySelector<HTMLDetailsElement>('details.analysis-details')!;
    detailsEl.open = true;
    const lidarInput = detailsEl.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(lidarInput).not.toBeNull();

    const priorJson = JSON.stringify({
      spotLabel: 'Picton Backyard HRDEM',
      spotElevM: 88.5,
      localTilt: { slopeDeg: 6.0, aspectDeg: 180 },
      leafOnMask,
      leafOffMask,
    });
    const priorFile = {
      name: 'spot-prior.json',
      text: async () => priorJson,
    } as unknown as File;
    Object.defineProperty(lidarInput, 'files', { configurable: true, value: [priorFile] });
    await act(async () => {
      lidarInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(detailsEl.textContent).toContain('Loaded: Picton Backyard HRDEM');
    expect(detailsEl.textContent).toContain('Elevation 88.5 m');
    expect(detailsEl.textContent).toContain('Ground tilt 6.0° facing 180°');
    expect(detailsEl.textContent).toContain('Data sources');
    expect(detailsEl.textContent).toContain('Picton Backyard HRDEM');
    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
