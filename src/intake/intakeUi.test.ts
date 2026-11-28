// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhotoIntakeFlow } from './index';
import { createFixtureSet } from './__fixtures__/generateFixtures';

const FIXTURES = createFixtureSet();

function loadFileFixture(fileName: string, type: string): File {
  const found = FIXTURES.find((f) => f.fileName === fileName);
  if (!found) throw new Error(`Missing fixture ${fileName}`);
  const copy = new Uint8Array(found.bytes.byteLength);
  copy.set(found.bytes);
  return new File([copy.buffer], fileName, { type });
}

describe('Phase 1b PhotoIntakeFlow React UI', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('renders the picker & camera actions, processes selected photos locally, and activates ghost overlay', async () => {
    // Enable React 19 act() environment flag for jsdom tests
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const mockStop = vi.fn();
    const mockStream = {
      getTracks: () => [{ stop: mockStop }],
    } as unknown as MediaStream;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue(mockStream),
      },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mock-preview-1'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(PhotoIntakeFlow));
    });

    // Screen 1: Add photos (zero jargon)
    expect(container.textContent).toContain('Add photos of your spot');
    expect(container.textContent).not.toMatch(/\b(EXIF|UTC|SVF|azimuth)\b/);

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    expect(fileInput?.multiple).toBe(true);
    expect(fileInput?.accept).toContain('.heic');

    const validJpg = loadFileFixture('01_picton_summer_offset.jpg', 'image/jpeg');
    const strippedJpg = loadFileFixture('12_stripped_whatsapp.jpg', 'image/jpeg');

    Object.defineProperty(fileInput!, 'files', {
      configurable: true,
      value: [validJpg, strippedJpg],
    });

    await act(async () => {
      fileInput!.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    // Screen 3: Review spots + friendly rejection + collapsed Details
    expect(container.textContent).toContain('1 spot found');
    expect(container.textContent).toContain('1 photo could not be used');
    expect(container.textContent).toContain('Take matching photo for Spot 1');

    // Details panel shows tag survival summary, 4 survival columns, and Copy diagnostic report button
    const detailsEl = container.querySelector<HTMLDetailsElement>('details.intake-details');
    expect(detailsEl).not.toBeNull();
    expect(detailsEl?.open).toBe(false);
    expect(detailsEl?.textContent).toContain(
      'GPS: 1/2 · DateTimeOriginal: 1/2 · OffsetTimeOriginal: 1/2 · GPSImgDirection: 1/2',
    );
    const headers = Array.from(detailsEl!.querySelectorAll('th')).map((th) => th.textContent);
    expect(headers).toEqual(
      expect.arrayContaining(['GPS', 'DTO', 'Offset', 'Heading']),
    );
    expect(detailsEl!.querySelectorAll('.intake-tag-ok')).toHaveLength(4);
    expect(detailsEl!.querySelectorAll('.intake-tag-miss')).toHaveLength(4);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const copyBtn = Array.from(detailsEl!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Copy diagnostic report'),
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = writeText.mock.calls[0]?.[0] as string;
    expect(copiedText).toContain('GPS: 1/2');
    expect(copiedText).toContain('01_picton_summer_offset.jpg');
    expect(copiedText).toContain('12_stripped_whatsapp.jpg');
    expect(detailsEl?.textContent).toContain('Copied diagnostic report!');

    // Click "Take matching photo for Spot 1" -> Screen 2 Camera with ghost overlay
    const ghostBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Take matching photo for Spot 1'),
    );
    expect(ghostBtn).toBeDefined();

    await act(async () => {
      ghostBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).toContain('Line up with your previous photo');
    const ghostImg = container.querySelector<HTMLImageElement>('img.intake-ghost-img');
    expect(ghostImg).not.toBeNull();
    expect(ghostImg?.getAttribute('src')).toBe('blob:mock-preview-1');

    await act(async () => {
      root.unmount();
    });
    expect(mockStop).toHaveBeenCalled();
  });

  it('displays "⚠ No usable photos yet" (never "Ready for your spot") when 0 photos are usable and uses singular "1 photo"', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(PhotoIntakeFlow));
    });

    // Pick 1 unusable stripped photo -> 0 accepted photos
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const strippedJpg = loadFileFixture('12_stripped_whatsapp.jpg', 'image/jpeg');
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [strippedJpg],
    });

    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(container.textContent).toContain('⚠ No usable photos yet');
    expect(container.textContent).not.toContain('Ready for your spot');
    expect(container.textContent).toContain('Try picking an original photo with a date');
    expect(container.textContent).toContain('1 photo could not be used');
    expect(container.textContent).not.toContain('1 photos');

    // Now add 1 valid photo -> transitions to "Ready for your spot" with singular count when 1 checked after reset
    const startOverBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start over'),
    );
    expect(startOverBtn).toBeDefined();
    await act(async () => {
      startOverBtn!.click();
    });

    const fileInput2 = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const validJpg = loadFileFixture('01_picton_summer_offset.jpg', 'image/jpeg');
    Object.defineProperty(fileInput2, 'files', {
      configurable: true,
      value: [validJpg],
    });

    await act(async () => {
      fileInput2.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(container.textContent).toContain('Ready for your spot');
    expect(container.textContent).toContain('Checked 1 photo on this device.');
    expect(container.textContent).not.toContain('1 photos');

    await act(async () => {
      root.unmount();
    });
  });

  it('supports "Use my location" spot fallback on Screen 1 and shows skipped pending counts', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const getCurrentPosition = vi.fn((success: PositionCallback) => {
      success({
        coords: {
          latitude: 44.0084,
          longitude: -77.1406,
          accuracy: 8,
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
          toJSON: () => ({}),
        },
        timestamp: Date.now(),
        toJSON: () => ({}),
      } as GeolocationPosition);
    });
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: { getCurrentPosition },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(PhotoIntakeFlow));
    });

    // Screen 1 spot bar: Use my location -> Spot location set + Clear
    const useLocBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Use my location'),
    );
    expect(useLocBtn).toBeDefined();

    await act(async () => {
      useLocBtn!.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Spot location set');
    expect(container.textContent).not.toMatch(/\b(EXIF|UTC|SVF|azimuth)\b/);

    // Pick a GPS-stripped photo (14_missing_location.jpg) while activeSpot is set -> accepted!
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const missingLocJpg = loadFileFixture('14_missing_location.jpg', 'image/jpeg');
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [missingLocJpg],
    });

    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(container.textContent).toContain('Ready for your spot');
    expect(container.textContent).toContain('Checked 1 photo on this device.');
    expect(container.textContent).toContain('1 spot found');
    expect(container.textContent).toContain('GPS: 0/1');

    // Start over & skip a pending DST photo -> shows "⚠ No usable photos yet" + "1 photo skipped"
    const startOverBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start over'),
    );
    await act(async () => {
      startOverBtn!.click();
    });

    const clearBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Clear'),
    );
    expect(clearBtn).toBeDefined();
    await act(async () => {
      clearBtn!.click();
    });
    expect(container.textContent).toContain('Use my location');

    const fileInput3 = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const ambiguousJpg = loadFileFixture('11_dst_ambiguous_fallback.jpg', 'image/jpeg');
    Object.defineProperty(fileInput3, 'files', {
      configurable: true,
      value: [ambiguousJpg],
    });

    await act(async () => {
      fileInput3.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
    });

    const skipBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Skip'),
    );
    expect(skipBtn).toBeDefined();
    await act(async () => {
      skipBtn!.click();
    });

    expect(container.textContent).toContain('⚠ No usable photos yet');
    expect(container.textContent).not.toContain('Ready for your spot');
    expect(container.textContent).toContain('1 photo skipped');

    await act(async () => {
      root.unmount();
    });
  });
});
