// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

    // SCREEN 3: Season-first Result Card
    expect(container.textContent).toContain('Can I plant a full-sun plant here?');
    expect(container.textContent).toContain('Growing season (May–Sep)');
    expect(container.textContent).toContain('Clear day (max possible)');
    expect(container.textContent).toContain('Typical day (est., monthly average)');
    expect(container.textContent).toContain('kWh/m²');
    expect(container.textContent).toContain('W/m²');
    expect(container.textContent).toContain('DLI');

    // Main path (outside closed <details>) must contain zero banned jargon
    const detailsEl = container.querySelector<HTMLDetailsElement>('details.analysis-details');
    expect(detailsEl).not.toBeNull();
    expect(detailsEl!.open).toBe(false);
    const mainClone = container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    expect(mainClone.textContent).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI)\b/i,
    );

    // SVG Okabe-Ito greyscale-safe checks: >= 2 px curve & axes, <pattern> fills + text labels
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-sun')).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-shade')).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-uncertain')).not.toBeNull();
    const curvePaths = Array.from(svg!.querySelectorAll('path'));
    expect(curvePaths.length).toBeGreaterThan(0);
    for (const p of curvePaths) {
      expect(Number(p.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(2);
    }

    // Details contains leaf schedule override + opt-in Gemini toggle + SVF
    expect(detailsEl!.textContent).toContain('May 20 – Oct 20');
    expect(detailsEl!.textContent).toContain('SVF');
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

    // Unnarrowed [0, 90] mask -> intervals = [], directSunH = [0.0, 15.4]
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

    await act(async () => {
      root.render(
        createElement(SunResultCard, {
          viewModel: uncertainVm,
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

    expect(container.textContent).not.toContain(
      'No direct sun reaches the spot on this date.',
    );
    expect(container.textContent).toContain(
      "Exact sun arrival and departure times aren't narrowed down yet",
    );

    // Confirmed full shade all day -> intervals = [], directSunH = [0, 0]
    const fullShadeMask = createEmptyHorizonMask(spot.id, 'on');
    fullShadeMask.lo.fill(89);
    fullShadeMask.hi.fill(90);
    const shadeVm = buildSeasonViewModel(spot, fullShadeMask, fullShadeMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    expect(shadeVm.day.intervals).toHaveLength(0);
    expect(shadeVm.day.directSunH[1]).toBe(0);

    await act(async () => {
      root.render(
        createElement(SunResultCard, {
          viewModel: shadeVm,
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

    expect(container.textContent).toContain(
      'No direct sun reaches the spot on this date.',
    );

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
});
