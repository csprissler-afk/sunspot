// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SunSpotFlow, type RgbImageData } from '../../src/analysis';
import { buildIndependentJpeg } from './independentExif';

function makeSplitYardImage(width = 240, height = 180): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const tex =
        Math.round(14 * Math.sin(x * 0.21) * Math.cos(y * 0.19)) +
        (((x * 13 + y * 29) & 7) - 3);
      if (x < width * 0.5) {
        data[idx] = Math.max(0, Math.min(255, 165 + tex));
        data[idx + 1] = Math.max(0, Math.min(255, 198 + tex));
        data[idx + 2] = Math.max(0, Math.min(255, 102 + tex));
      } else {
        data[idx] = Math.max(0, Math.min(255, 36 + tex));
        data[idx + 1] = Math.max(0, Math.min(255, 58 + tex));
        data[idx + 2] = Math.max(0, Math.min(255, 76 + tex));
      }
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeFlatOccludedImage(width = 240, height = 180): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    data[p] = 45;
    data[p + 1] = 48;
    data[p + 2] = 52;
    data[p + 3] = 255;
  }
  return { width, height, data };
}

function makeFileFromBytes(bytes: Uint8Array, name: string, type = 'image/jpeg'): File {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return new File([buf], name, { type });
}

describe('Independent Verification — Phase 2 UI (3-screen SunSpotFlow + Option 1 + Privacy)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('runs Option 1 GPS-stripped photos -> Tap spot (<0.7 confirm) -> Season-first Result Card in <=3 screens with zero network calls', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected fetch during offline SunSpotFlow!');
    });
    const xhrProto = (globalThis as { XMLHttpRequest?: { prototype: { open: unknown } } })
      .XMLHttpRequest?.prototype;
    const xhrSpy = xhrProto ? vi.spyOn(xhrProto, 'open' as never) : undefined;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:ind-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    // Build two real GPS-stripped JPEGs without OffsetTimeOriginal (Android picker + no-TZ)
    const strippedNoonBytes = buildIndependentJpeg({
      make: 'Samsung',
      model: 'SM-S918W',
      dateTimeOriginal: '2026:06:21 13:10:00',
    });
    const strippedAfternoonBytes = buildIndependentJpeg({
      make: 'Samsung',
      model: 'SM-S918W',
      dateTimeOriginal: '2026:08:15 16:30:00',
    });

    const decodePhoto = vi.fn(async (item: { record: { fileName: string } }) => {
      if (item.record.fileName.includes('afternoon')) {
        return makeFlatOccludedImage();
      }
      return makeSplitYardImage();
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(SunSpotFlow, { decodePhoto }));
    });

    // SCREEN 1: Photos (initially without activeSpot)
    expect(container.textContent).toContain('1. Photos');
    expect(container.textContent).toContain('Add photos of your spot');

    // Upload GPS-stripped photo before saving spot -> shows friendly missing_location message
    const fileInput1 = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput1).not.toBeNull();
    const f1 = makeFileFromBytes(strippedNoonBytes, '1000039883_noon.jpg');
    Object.defineProperty(fileInput1!, 'files', {
      configurable: true,
      value: [f1],
    });
    await act(async () => {
      fileInput1!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(container.textContent).toContain("doesn't say where it was taken");
    expect(container.textContent).toContain('take a new photo at the spot');

    // Save Option 1 spot location via manual coordinate entry -> recover pending photo
    const enterCoordsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Enter spot coordinates'),
    );
    expect(enterCoordsBtn).toBeDefined();
    await act(async () => {
      enterCoordsBtn!.click();
    });
    const saveSpotBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save spot location'),
    );
    expect(saveSpotBtn).toBeDefined();
    await act(async () => {
      saveSpotBtn!.click();
    });
    expect(container.textContent).toContain('Spot location saved');

    const attachBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Use location for 1 photo'),
    );
    expect(attachBtn).toBeDefined();
    await act(async () => {
      attachBtn!.click();
      await new Promise((r) => setTimeout(r, 60));
    });

    // Automatically advanced to SCREEN 2: Tap spot
    expect(container.textContent).toContain('Tap where you want to plant');

    // Go back briefly to add the 2nd GPS-stripped photo (occluded scene -> low re-id confidence)
    const backBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Back'),
    );
    await act(async () => {
      backBtn!.click();
    });
    const fileInput2 = container.querySelector<HTMLInputElement>('input[type="file"]');
    const f2 = makeFileFromBytes(strippedAfternoonBytes, '1000039884_afternoon.jpg');
    Object.defineProperty(fileInput2!, 'files', {
      configurable: true,
      value: [f2],
    });
    await act(async () => {
      fileInput2!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
    });

    // Back on SCREEN 2 with 2 photos
    expect(container.textContent).toContain('Tap where you want to plant');
    const stage = container.querySelector<HTMLElement>('.analysis-tap-stage');
    expect(stage).not.toBeNull();
    vi.spyOn(stage!, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 240,
      height: 180,
      right: 240,
      bottom: 180,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Tap left sunlit region (x = 48/240 = 0.2)
    await act(async () => {
      stage!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 48, clientY: 90 }),
      );
    });

    expect(container.textContent).toContain('In sun');
    expect(container.textContent).toContain('Check this spot');

    // 1-tap confirmation on low-confidence second photo
    const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Spot looks right'),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    expect(container.textContent).toContain('Spot matched');

    // Advance to SCREEN 3: Season-first Result Card
    const resultsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('See sun results'),
    );
    expect(resultsBtn).toBeDefined();
    await act(async () => {
      resultsBtn!.click();
    });

    expect(container.textContent).toContain('Can I plant a full-sun plant here?');
    expect(container.textContent).toContain('Growing season (May–Sep)');
    expect(container.textContent).toContain('Not enough photos yet: between 0.0 and 15.4 h');
    expect(container.textContent).toContain('Add a photo taken around');
    expect(container.textContent).toContain(
      "Daily energy and peak light will appear once more photos narrow today's sun range to 2 hours or less.",
    );
    expect(container.textContent).not.toContain('No direct sun reaches the spot on this date.');
    expect(container.textContent).toContain('EDT');

    // Main visible path (outside closed <details>) must be jargon-free and hide single-value energy tiles while span > 2 h
    const details = container.querySelector<HTMLDetailsElement>('details.analysis-details');
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    expect(details!.textContent).toContain('Extreme mask bounds for 2026-06-21');
    expect(details!.textContent).toContain('kWh/m²');
    expect(details!.textContent).toContain('W/m²');
    expect(details!.textContent).toContain('DLI');
    const mainClone = container.cloneNode(true) as HTMLElement;
    mainClone.querySelector('details.analysis-details')?.remove();
    expect(mainClone.querySelectorAll('.analysis-day-panel .analysis-metric-tile')).toHaveLength(0);
    expect(mainClone.textContent).not.toContain('Clear day (max possible)');
    expect(mainClone.textContent).not.toMatch(
      /\b(EXIF|UTC|SVF|azimuth|irradiance|homography|DNI|DHI)\b/i,
    );

    // SVG Okabe-Ito greyscale-safe checks: patterns, >= 2 px axis strokes, non-color labels, zero curve paths inside uncertain bands
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    const svgMarkup = svg!.outerHTML;
    expect(svgMarkup).toContain('#E69F00');
    expect(svgMarkup).toContain('#0072B2');
    expect(svgMarkup).toContain('#56B4E9');
    expect(svgMarkup).toContain('#000000');
    expect(svg!.querySelector('#sunspot-pat-sun')).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-shade')).not.toBeNull();
    expect(svg!.querySelector('#sunspot-pat-uncertain')).not.toBeNull();
    const axisLines = Array.from(svg!.querySelectorAll(':scope > line[stroke="#000000"]'));
    expect(axisLines.length).toBeGreaterThanOrEqual(2);
    for (const axis of axisLines) {
      expect(Number(axis.getAttribute('stroke-width'))).toBeGreaterThanOrEqual(2);
    }
    expect(svg!.querySelectorAll('rect[data-band-kind="uncertain"]').length).toBeGreaterThan(0);
    expect(svg!.querySelectorAll('path[data-segment-lit]')).toHaveLength(0);

    // Switch single-day tab to Sep 22 and confirm chart + hours update without error
    const sepBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sep 22'),
    );
    expect(sepBtn).toBeDefined();
    await act(async () => {
      sepBtn!.click();
    });
    expect(container.textContent).toContain('Single-day breakdown · 2026-09-22');

    // Opt-in Gemini button inside Details must stay disabled without BOTH consent & key
    const geminiBtn = Array.from(details!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Check crops with Gemini'),
    );
    expect(geminiBtn).toBeDefined();
    expect(geminiBtn!.disabled).toBe(true);

    // Zero network requests throughout entire flow
    expect(fetchSpy).not.toHaveBeenCalled();
    if (xhrSpy) {
      expect(xhrSpy).not.toHaveBeenCalled();
      xhrSpy.mockRestore();
    }

    await act(async () => {
      root.unmount();
    });
  });
});
