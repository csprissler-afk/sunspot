// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type OccluderKind,
  type Spot,
} from '@contracts/types';
import { createFixtureSet } from '@src/intake/__fixtures__/generateFixtures';
import { createEmptyHorizonMask } from './maskUpdater';
import { buildSeasonViewModel } from './seasonPresenter';
import { SunResultCard } from './components/SunResultCard';
import { SunSpotFlow } from './components/SunSpotFlow';
import type { RgbImageData } from './types';

const FIXTURES = createFixtureSet();

function loadFileFixture(fileName: string, type: string): File {
  const found = FIXTURES.find((f) => f.fileName === fileName);
  if (!found) throw new Error(`Missing fixture ${fileName}`);
  const copy = new Uint8Array(found.bytes.byteLength);
  copy.set(found.bytes);
  return new File([copy.buffer], fileName, { type });
}

function makeRichTestRgb(shaded: boolean): RgbImageData {
  const w = 160;
  const h = 120;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const isRight = x >= w * 0.5;
      const inShadow = shaded ? !isRight : isRight;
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

function makeBlankTestRgb(): RgbImageData {
  const w = 160;
  const h = 120;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = 120;
    data[i * 4 + 1] = 120;
    data[i * 4 + 2] = 120;
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}

function assertNoCurveInUncertainBands(svg: SVGSVGElement): void {
  const uncertainRects = Array.from(
    svg.querySelectorAll('rect[data-band-kind="uncertain"]'),
  ).map((r) => ({
    x1: Number(r.getAttribute('data-x-start')),
    x2: Number(r.getAttribute('data-x-end')),
  }));
  const curvePaths = Array.from(svg.querySelectorAll('path[data-segment-lit]'));
  for (const p of curvePaths) {
    expect(Number(p.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(2);
    const d = p.getAttribute('d') ?? '';
    const coords = Array.from(d.matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)).map(
      (m) => Number(m[1]),
    );
    expect(coords.length).toBeGreaterThan(0);
    const segMin = Math.min(...coords);
    const segMax = Math.max(...coords);
    for (const band of uncertainRects) {
      // Strictly no interior overlap between plotted curve and uncertain band
      const overlapsInterior = segMax > band.x1 + 0.5 && segMin < band.x2 - 0.5;
      expect(overlapsInterior).toBe(false);
    }
  }
}

describe('Phase 2 SunSpotFlow 3-screen React UI', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('completes Add photos -> Tap spot (w/ <0.7 confirm) -> Season-first Result Card in 3 screens with zero default network calls or main-path jargon', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected network call during offline flow!');
    });

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((_blob: Blob) => 'blob:mock-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const decodePhoto = vi.fn(async (item: { record: { fileName: string } }) => {
      if (item.record.fileName.includes('14_missing_location')) {
        return makeBlankTestRgb();
      }
      return makeRichTestRgb(false);
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(SunSpotFlow, { decodePhoto }));
    });

    // SCREEN 1: Add photos w/ Option 1 location & zero jargon
    expect(container.textContent).toContain('1. Photos');
    expect(container.textContent).toContain('Add photos of your spot');
    expect(container.textContent).not.toMatch(/\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI)\b/);

    // Enter spot location via Picton quick-set (Option 1 Android picker support)
    const manualBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Enter spot coordinates'),
    );
    expect(manualBtn).toBeDefined();
    await act(async () => {
      manualBtn!.click();
    });
    const pictonBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Use Picton, ON example'),
    );
    await act(async () => {
      pictonBtn!.click();
    });
    expect(container.textContent).toContain('Spot location saved (Picton, ON)');

    // Pick 2 photos (one with EXIF, one missing-GPS Android-style photo)
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    const f1 = loadFileFixture('01_picton_summer_offset.jpg', 'image/jpeg');
    const f2 = loadFileFixture('14_missing_location.jpg', 'image/jpeg');
    Object.defineProperty(fileInput!, 'files', {
      configurable: true,
      value: [f1, f2],
    });
    await act(async () => {
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
    });

    // SCREEN 2: Tap spot (automatically advanced after intake)
    expect(container.textContent).toContain('Tap where you want to plant');
    expect(container.textContent).not.toMatch(/\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI)\b/);

    const stage = container.querySelector<HTMLElement>('.analysis-tap-stage');
    expect(stage).not.toBeNull();
    vi.spyOn(stage!, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 225,
      right: 300,
      bottom: 225,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Tap left sunny side (x=60/300 = 0.2)
    await act(async () => {
      stage!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 60, clientY: 112 }),
      );
    });

    expect(container.textContent).toContain('In sun');
    // Second blank photo triggers < 0.7 confidence check prompt
    expect(container.textContent).toContain('Check this spot');
    const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Spot looks right'),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    expect(container.textContent).toContain('Spot matched');

    const seeResultsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('See sun results'),
    );
    expect(seeResultsBtn).toBeDefined();
    await act(async () => {
      seeResultsBtn!.click();
    });

    // SCREEN 3: Season-first Result Card (2 photos -> wide uncertainty > 2 h -> honest guidance, no fake single-day energy)
    expect(container.textContent).toContain('Can I plant a full-sun plant here?');
    expect(container.textContent).toContain('Growing season (May–Sep)');
    expect(container.textContent).toContain('Not enough photos yet: between');
    expect(container.textContent).toContain('Add a photo taken around');
    expect(container.textContent).toContain(
      "Daily energy and peak light will appear once more photos narrow today's sun range to 2 hours or less.",
    );
    expect(container.textContent).not.toContain('No direct sun reaches the spot on this date.');

    // Main path (outside closed <details>) must contain zero banned jargon
    const detailsEl = container.querySelector<HTMLDetailsElement>('details.analysis-details');
    expect(detailsEl).not.toBeNull();
    expect(detailsEl!.open).toBe(false);
    const mainClone = container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    expect(mainClone.textContent).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI)\b/i,
    );

    // SVG Okabe-Ito greyscale-safe checks: <pattern> fills + legend + zero curves in uncertain bands
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-sun')).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-shade')).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-uncertain')).not.toBeNull();
    expect(container.textContent).toContain('? Uncertain (needs photo — no curve)');
    assertNoCurveInUncertainBands(svg!);

    // Details contains leaf schedule override + opt-in Gemini toggle + SVF + DLI gloss + Data sources + lidar loader
    expect(detailsEl!.textContent).toContain('May 20 – Oct 20');
    expect(detailsEl!.textContent).toContain('SVF');
    expect(detailsEl!.textContent).toContain('Daily Light Integral');
    expect(detailsEl!.textContent).toContain('Data sources');
    expect(detailsEl!.textContent).toContain('Load precomputed lidar prior (.json)');
    expect(detailsEl!.textContent).toContain('Check crops with Gemini');

    // Zero unexpected network requests across the entire 3-screen flow!
    expect(fetchSpy).not.toHaveBeenCalled();

    // Test leaf schedule override + opt-in Gemini inside Details
    detailsEl!.open = true;
    const alwaysOffBtn = Array.from(detailsEl!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Always leaves off'),
    );
    expect(alwaysOffBtn).toBeDefined();
    await act(async () => {
      alwaysOffBtn!.click();
    });
    expect(detailsEl!.textContent).toContain('Leaf: off');

    // Opt-in Gemini button stays disabled until explicit consent checkbox + API key are supplied
    const geminiBtn = Array.from(detailsEl!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Check crops with Gemini'),
    ) as HTMLButtonElement;
    expect(geminiBtn.disabled).toBe(true);

    const consentCheckbox = detailsEl!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const keyInput = detailsEl!.querySelector<HTMLInputElement>('input[type="password"]');
    expect(consentCheckbox).not.toBeNull();
    expect(keyInput).not.toBeNull();

    // Verify rendering with zero props works cleanly in React
    const zeroPropContainer = document.createElement('div');
    const zeroRoot = createRoot(zeroPropContainer);
    await act(async () => {
      zeroRoot.render(createElement(SunSpotFlow));
    });
    expect(zeroPropContainer.textContent).toContain('Add photos of your spot');
    await act(async () => {
      zeroRoot.unmount();
    });

    await act(async () => {
      root.unmount();
    });
  });

  it('displays plain uncertainty wording instead of "No direct sun" when directSunH is uncertain and intervals is empty', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const spot = {
      id: 'picton-test',
      lat: 44.0084,
      lon: -77.1406,
      elevM: 80,
      tz: 'America/Toronto',
      heightAboveGroundM: 0,
    };

    // Empty [0, 90] mask -> wide uncertainty (> 2 h), hides energy tiles, zero curve paths
    const emptyMask = createEmptyHorizonMask(spot.id, 'on');
    const uncertainVm = buildSeasonViewModel(spot, emptyMask, emptyMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    expect(uncertainVm.day.intervals).toHaveLength(0);
    expect(uncertainVm.day.directSunH[1]).toBeGreaterThan(0);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderVm = async (vm: ReturnType<typeof buildSeasonViewModel>) => {
      await act(async () => {
        root.render(
          createElement(SunResultCard, {
            viewModel: vm,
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
    };

    // 1. Empty [0, 90] mask
    await renderVm(uncertainVm);
    expect(container.textContent).not.toContain('No direct sun reaches the spot on this date.');
    expect(container.textContent).toContain('Not enough photos yet: between 0.0 and 15.4 h');
    expect(container.textContent).toContain('Add a photo taken around');
    expect(container.textContent).toContain(
      "Daily energy and peak light will appear once more photos narrow today's sun range to 2 hours or less.",
    );
    expect(container.querySelectorAll('svg path[data-segment-lit]')).toHaveLength(0);
    expect(container.querySelectorAll('svg rect[data-band-kind="uncertain"]').length).toBeGreaterThan(0);

    // 2. Wide uncertainty (> 2 h) with confirmed afternoon lit segment
    const wideMask = createEmptyHorizonMask(spot.id, 'on');
    for (let a = 220; a < 360; a++) {
      wideMask.lo[a] = 0;
      wideMask.hi[a] = 0;
    }
    const wideVm = buildSeasonViewModel(spot, wideMask, wideMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    await renderVm(wideVm);
    expect(container.textContent).toContain('Not enough photos yet: between');
    expect(container.textContent).toContain(
      "Daily energy and peak light will appear once more photos narrow today's sun range to 2 hours or less.",
    );
    expect(container.querySelectorAll('svg path[data-segment-lit="true"]').length).toBeGreaterThan(0);
    assertNoCurveInUncertainBands(container.querySelector('svg')!);

    // 3. Narrow uncertainty (<= 2 h): min-max energy/peak/DLI ranges shown, curve breaks on uncertain band
    const narrowMask = createEmptyHorizonMask(spot.id, 'on');
    narrowMask.lo.fill(0);
    narrowMask.hi.fill(0);
    for (let a = 255; a <= 272; a++) {
      narrowMask.lo[a] = 0;
      narrowMask.hi[a] = 60;
    }
    const narrowVm = buildSeasonViewModel(spot, narrowMask, narrowMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    await renderVm(narrowVm);
    expect(container.textContent).toContain('Between ');
    expect(container.textContent).toContain('Clear day (min–max range)');
    expect(container.textContent).toContain('Typical day (est., monthly average)');
    expect(container.textContent).toContain('kWh/m²');
    expect(container.textContent).toContain('W/m²');
    expect(container.textContent).toContain('mol/m²/day');
    assertNoCurveInUncertainBands(container.querySelector('svg')!);

    // 4. Fully narrowed open sun
    const openMask = createEmptyHorizonMask(spot.id, 'on');
    openMask.lo.fill(0);
    openMask.hi.fill(0);
    const openVm = buildSeasonViewModel(spot, openMask, openMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    await renderVm(openVm);
    expect(container.textContent).toContain('Yes — Full sun (6+ hours)');
    expect(container.textContent).toContain('Clear day (max possible)');
    expect(container.textContent).toContain('Sun arrives');
    expect(container.querySelectorAll('svg rect[data-band-kind="uncertain"]')).toHaveLength(0);
    expect(container.querySelectorAll('svg path[data-segment-lit="true"]').length).toBeGreaterThan(0);

    // 5. Confirmed full shade all day (75° wall > 69.4° max solar elevation) -> intervals = [], directSunH = [0, 0]
    const fullShadeMask = createEmptyHorizonMask(spot.id, 'on');
    fullShadeMask.lo.fill(75);
    fullShadeMask.hi.fill(75);
    const shadeVm = buildSeasonViewModel(spot, fullShadeMask, fullShadeMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    expect(shadeVm.day.intervals).toHaveLength(0);
    expect(shadeVm.day.directSunH[1]).toBe(0);
    await renderVm(shadeVm);
    expect(container.textContent).toContain('No — Shade (under 3 hours)');
    expect(container.textContent).toContain('No direct sun reaches the spot on this date.');
    expect(container.querySelectorAll('svg rect[data-band-kind="uncertain"]')).toHaveLength(0);
    expect(container.querySelectorAll('svg path[data-segment-lit="false"]').length).toBeGreaterThan(0);

    await act(async () => {
      root.unmount();
    });
  });

  it('shows an actionable plain error instead of raw browser decode text when a photo fails to decode', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn((_blob: Blob) => 'blob:mock-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const decodePhoto = vi.fn(async () => {
      throw new Error('The source image could not be decoded.');
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(SunSpotFlow, { decodePhoto }));
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    const f1 = loadFileFixture('01_picton_summer_offset.jpg', 'image/jpeg');
    Object.defineProperty(fileInput!, 'files', {
      configurable: true,
      value: [f1],
    });

    await act(async () => {
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
    });

    expect(container.textContent).not.toContain('The source image could not be decoded.');
    expect(container.textContent).toContain("We couldn't open one of those photos.");
    expect(container.textContent).toContain('Try picking the original photo');

    await act(async () => {
      root.unmount();
    });
  });

  it('renders Filtered (bare branches) band + dual high/low curves on Dec 21 leaf-off vegetation, and zero filtered bands for structure or Jun 21 leaf-on', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const picton: Spot = {
      id: 'picton-dec-filtered',
      lat: 44.0084,
      lon: -77.1406,
      elevM: 80,
      tz: 'America/Toronto',
      heightAboveGroundM: 0,
    };

    const makeMaskWithOccluder = (
      leaf: 'on' | 'off',
      occluderKind: OccluderKind,
      withUncertainSlice = false,
    ): HorizonMask => {
      const lo = new Array<number>(HORIZON_MASK_BINS).fill(35);
      const hi = new Array<number>(HORIZON_MASK_BINS).fill(35);
      if (withUncertainSlice) {
        // Morning slice (135..150) stays uncertain [0, 90] to verify 0 overlap in uncertain bands
        for (let a = 135; a <= 150; a++) {
          lo[a] = 0;
          hi[a] = 90;
        }
      }
      return {
        spotId: picton.id,
        leaf,
        binDeg: 1,
        lo,
        hi,
        occluder: new Array<OccluderKind>(HORIZON_MASK_BINS).fill(occluderKind),
        terrainElDeg: new Array<number>(HORIZON_MASK_BINS).fill(2),
      };
    };

    const vegOn = makeMaskWithOccluder('on', 'vegetation');
    const vegOff = makeMaskWithOccluder('off', 'vegetation');
    const structOff = makeMaskWithOccluder('off', 'structure');
    const vegOffWithUncertain = makeMaskWithOccluder('off', 'vegetation', true);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderVm = async (
      vm: ReturnType<typeof buildSeasonViewModel>,
      dateStr: string,
      leafMode: 'always-off' | 'pec-default',
      lidarPriorLabel?: string,
    ) => {
      await act(async () => {
        root.render(
          createElement(SunResultCard, {
            viewModel: vm,
            analyzedPhotos: [],
            leafConfig: { mode: leafMode },
            selectedDate: dateStr,
            heightAboveGroundM: 0,
            onChangeDate: () => {},
            onChangeLeafConfig: () => {},
            onChangeHeightM: () => {},
            onRunGemini: async () => {},
            geminiBusy: false,
            onAddMorePhotos: () => {},
            onAdjustSpotTap: () => {},
            onStartOver: () => {},
            ...(lidarPriorLabel ? { lidarPriorLabel } : {}),
          }),
        );
      });
    };

    // 1. Dec 21 under leaf-off 'vegetation' mask
    const decVegVm = buildSeasonViewModel(picton, vegOn, vegOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-11-29',
      forceLeaf: 'off',
    });
    expect(decVegVm.daySeriesFiltered?.some(Boolean)).toBe(true);
    await renderVm(decVegVm, '2026-12-21', 'always-off', 'HRDEM 1 m (2022)');

    const vegSvg = container.querySelector<SVGSVGElement>('.analysis-day-panel svg')!;
    expect(vegSvg).not.toBeNull();
    expect(vegSvg.querySelector('#sunspot-pat-filtered')).not.toBeNull();
    expect(vegSvg.getAttribute('aria-label')).toContain(
      'light through bare branches: between evergreen and leafless',
    );
    expect(container.textContent).toContain('Filtered (bare branches)');
    expect(container.textContent).toContain(
      'light through bare branches: between evergreen and leafless',
    );

    // Chart typography & mobile legibility: viewBox width, every <text> fontSize >= 14 and >= 12px at 300px, 12-hour X ticks
    const viewBoxParts = (vegSvg.getAttribute('viewBox') ?? '')
      .trim()
      .split(/\s+/)
      .map(Number);
    const viewBoxWidth = viewBoxParts[2]!;
    expect(viewBoxWidth).toBe(340);
    const svgTexts = Array.from(vegSvg.querySelectorAll('text'));
    expect(svgTexts.length).toBeGreaterThan(0);
    for (const txt of svgTexts) {
      const fs = Number(txt.getAttribute('font-size'));
      expect(fs).toBeGreaterThanOrEqual(14);
      expect(fs * (300 / viewBoxWidth)).toBeGreaterThanOrEqual(12);
    }
    const tickLabels = svgTexts
      .map((t) => (t.textContent ?? '').trim())
      .filter((s) => /\b\d{1,2}\s*(am|pm)\b/i.test(s));
    expect(tickLabels.length).toBeGreaterThanOrEqual(3);
    expect(vegSvg.textContent).not.toMatch(/\b(08:00|14:00|16:00)\b/);

    // Details explicitly marks assumed constants as "estimated"
    const detailsText = container.querySelector('details.analysis-details')?.textContent ?? '';
    expect(detailsText).toContain('estimated using assumed 40% beam / 50% diffuse transmission');
    expect(detailsText).toContain('Typical day and plant light (DLI) figures are estimated');
    expect(detailsText).toContain('PEC default: May 20 – Oct 20, estimated');
    expect(detailsText).toContain('Lidar tree/structure tags and bare-branch light are estimated');

    const filteredBands = vegSvg.querySelectorAll('rect[data-band-kind="filtered"]');
    expect(filteredBands.length).toBeGreaterThanOrEqual(1);

    const highPaths = Array.from(vegSvg.querySelectorAll('path[data-segment-kind="filtered-high"]'));
    const lowPaths = Array.from(vegSvg.querySelectorAll('path[data-segment-kind="filtered-low"]'));
    expect(highPaths.length).toBeGreaterThanOrEqual(1);
    expect(lowPaths.length).toBeGreaterThanOrEqual(1);
    expect(Number(highPaths[0]!.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(2.5);
    expect(Number(lowPaths[0]!.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(2);
    expect(lowPaths[0]!.getAttribute('stroke-dasharray')).toBeTruthy();

    // Verify chart peak range matches Clear day tile's rounded Peak range
    const filteredPeakLow = Math.round(
      Math.max(
        ...decVegVm.dayMin.series
          .filter((_, idx) => decVegVm.daySeriesFiltered?.[idx])
          .map((pt) => pt.wM2),
      ),
    );
    const filteredPeakHigh = Math.round(
      Math.max(
        ...decVegVm.dayMax.series
          .filter((_, idx) => decVegVm.daySeriesFiltered?.[idx])
          .map((pt) => pt.wM2),
      ),
    );
    const clearTile = container.querySelector('.analysis-day-panel .analysis-metric-tile')!;
    expect(clearTile.textContent).toContain(
      `Peak ${Math.round(decVegVm.dayMin.peakWM2)}–${Math.round(decVegVm.dayMax.peakWM2)} W/m²`,
    );
    expect(filteredPeakLow).toBe(Math.round(decVegVm.dayMin.peakWM2));
    expect(filteredPeakHigh).toBe(Math.round(decVegVm.dayMax.peakWM2));

    // Also verify filtered curves NEVER overlap uncertain bands when an uncertain slice exists
    const decVegUncertainVm = buildSeasonViewModel(picton, vegOn, vegOffWithUncertain, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-11-29',
      forceLeaf: 'off',
    });
    await renderVm(decVegUncertainVm, '2026-12-21', 'always-off');
    const uSvg = container.querySelector<SVGSVGElement>('.analysis-day-panel svg')!;
    const uBands = Array.from(uSvg.querySelectorAll('rect[data-band-kind="uncertain"]')).map((r) => ({
      x1: Number(r.getAttribute('data-x-start')),
      x2: Number(r.getAttribute('data-x-end')),
    }));
    expect(uBands.length).toBeGreaterThanOrEqual(1);
    for (const p of uSvg.querySelectorAll('path[data-segment-kind], path[data-segment-lit]')) {
      const xs = Array.from(
        (p.getAttribute('d') ?? '').matchAll(/[ML]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g),
      ).map((m) => Number(m[1]));
      const segMin = Math.min(...xs);
      const segMax = Math.max(...xs);
      for (const b of uBands) {
        const overlap = Math.min(segMax, b.x2) - Math.max(segMin, b.x1);
        expect(overlap).toBeLessThanOrEqual(0.15);
      }
    }

    // 2. Same geometry tagged 'structure' on Dec 21 -> ZERO filtered bands
    const decStructVm = buildSeasonViewModel(picton, structOff, structOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-11-29',
      forceLeaf: 'off',
    });
    expect(decStructVm.daySeriesFiltered?.some(Boolean)).toBe(false);
    await renderVm(decStructVm, '2026-12-21', 'always-off');
    const structSvg = container.querySelector<SVGSVGElement>('.analysis-day-panel svg')!;
    expect(structSvg.querySelectorAll('rect[data-band-kind="filtered"]')).toHaveLength(0);
    expect(structSvg.querySelectorAll('path[data-segment-kind="filtered-high"]')).toHaveLength(0);
    expect(structSvg.querySelectorAll('path[data-segment-kind="filtered-low"]')).toHaveLength(0);
    expect(container.textContent).not.toContain('Filtered (bare branches)');

    // 3. Leaf-on Jun 21 -> ZERO filtered bands
    const junVegVm = buildSeasonViewModel(picton, vegOn, vegOff, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(junVegVm.daySeriesFiltered?.some(Boolean)).toBe(false);
    await renderVm(junVegVm, '2026-06-21', 'pec-default');
    const junSvg = container.querySelector<SVGSVGElement>('.analysis-day-panel svg')!;
    expect(junSvg.querySelectorAll('rect[data-band-kind="filtered"]')).toHaveLength(0);
    expect(junSvg.querySelectorAll('path[data-segment-kind="filtered-high"]')).toHaveLength(0);
    expect(junSvg.querySelectorAll('path[data-segment-kind="filtered-low"]')).toHaveLength(0);

    await act(async () => {
      root.unmount();
    });
  });
});
