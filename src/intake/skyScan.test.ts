// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sunPosition } from '@src/engine';
import {
  computeSunLockOffsetDeg,
  DEFAULT_PEC_MAGNETIC_DECLINATION_DEG,
  DEFAULT_SKY_SCAN_HALF_WIDTH_DEG,
  isAzInSpan,
  processSkyScan,
  SkyScanCapture,
  type SkyScanResult,
  type SkyScanSample,
} from './index';

const PICTON_LAT = 44.0084;
const PICTON_LON = -77.1406;

describe('Tier C Sky Scan processor (src/intake/skyScan.ts)', () => {
  it('applies PEC default -12° magnetic declination and smooths handheld sweep jitter', () => {
    const samples: SkyScanSample[] = [];
    // Sweep magnetic headings 102°..262° (which map to 90°..250° true with -12° declination)
    for (let magAz = 102; magAz <= 262; magAz++) {
      const jitter = magAz % 2 === 0 ? 3.0 : -3.0;
      samples.push({
        headingDeg: magAz,
        pitchDeg: 25 + jitter,
        timestampMs: 1_700_000_000_000 + magAz * 50,
      });
    }

    const res = processSkyScan({
      spotId: 'spot-1',
      captureUtc: '2026-07-15T16:00:00Z',
      tz: 'America/Toronto',
      samples,
    });

    expect(res.scanMethod).toBe('sweep');
    expect(res.compassMethod).toBe('magnetic');
    expect(res.effectiveOffsetDeg).toBe(DEFAULT_PEC_MAGNETIC_DECLINATION_DEG);
    expect(res.leaf).toBe('on');
    expect(res.totalMeasuredBins).toBe(161); // 90..250 inclusive
    expect(res.bins[89]?.elDeg).toBeNull();
    expect(res.bins[90]?.elDeg).not.toBeNull();
    expect(res.bins[250]?.elDeg).not.toBeNull();
    expect(res.bins[251]?.elDeg).toBeNull();

    // Smoothing should bring ±3° alternating jitter within ±0.8° of 25°
    const interior = res.bins.slice(95, 246).map((b) => b.elDeg!);
    for (const el of interior) {
      expect(Math.abs(el - 25)).toBeLessThanOrEqual(0.8);
    }

    expect(res.observations.length).toBeGreaterThan(0);
    for (const obs of res.observations) {
      expect(obs.kind).toBe('skyScan');
      expect(obs.maskElHalfWidthDeg).toBe(DEFAULT_SKY_SCAN_HALF_WIDTH_DEG);
      expect(obs.confidence).toBeGreaterThanOrEqual(0.8);
      expect(obs.source).toEqual({ scanMethod: 'sweep', compassMethod: 'magnetic' });
    }
  });

  it('calibrates true north via 1-tap Sun Lock (using sunPosition(utc, lat, lon)) and supports heading nudge', () => {
    const tapUtc = '2026-06-21T17:10:00Z';
    const expectedSun = sunPosition(tapUtc, PICTON_LAT, PICTON_LON);
    // Suppose raw phone compass reads 195° when aimed straight at the sun (~179.72°)
    const cal = computeSunLockOffsetDeg({
      observedSunHeadingDeg: 195,
      tapUtc,
      lat: PICTON_LAT,
      lon: PICTON_LON,
    });
    expect(cal.trueSunAzDeg).toBeCloseTo(expectedSun.azDeg, 1);

    const res = processSkyScan({
      spotId: 'spot-sunlock',
      captureUtc: '2026-12-10T17:10:00Z', // leaf-off date
      tz: 'America/Toronto',
      samples: [{ headingDeg: 195, pitchDeg: 30, timestampMs: 1 }],
      sunLock: {
        observedSunHeadingDeg: 195,
        tapUtc,
        lat: PICTON_LAT,
        lon: PICTON_LON,
      },
      headingNudgeDeg: 2,
    });

    expect(res.leaf).toBe('off');
    expect(res.compassMethod).toBe('sun-lock');
    expect(res.observations).toHaveLength(1);
    const obs = res.observations[0]!;
    // 195 + (expectedSun.azDeg - 195) + 2 ≈ expectedSun.azDeg + 2 ≈ 182
    expect(obs.azRangeDeg).toEqual([
      Math.round(expectedSun.azDeg + 2),
      Math.round(expectedSun.azDeg + 2),
    ]);
    expect(obs.confidence).toBe(0.9);
    expect(obs.source.compassMethod).toBe('sun-lock');
  });

  it('interpolates circular gaps <= 10° (including 359->0 wrap) and leaves wider gaps unmeasured', () => {
    const manualPoints = [
      { azDeg: 356, elDeg: 10 },
      // 7° wrap gap: 357..359, 0..3 -> 7 interior bins (<= 10°) -> interpolated
      { azDeg: 4, elDeg: 18 },
      // 15° gap: 5..19 -> 15 interior bins (> 10°) -> left null
      { azDeg: 20, elDeg: 30 },
    ];

    const res = processSkyScan({
      spotId: 'spot-gap',
      captureUtc: '2026-07-01T15:00:00Z',
      manualPoints,
    });

    expect(res.scanMethod).toBe('manual-points');
    expect(res.compassMethod).toBe('manual');
    expect(res.bins[0]?.interpolated).toBe(true);
    expect(res.bins[0]?.elDeg).toBeGreaterThan(10);
    expect(res.bins[0]?.elDeg).toBeLessThan(18);
    expect(res.bins[12]?.elDeg).toBeNull();
    expect(res.bins[20]?.elDeg).toBe(30);
  });

  it('applies wrap-safe occluder span tags and never collapses a full 360° flat scan to [0, 0]', () => {
    expect(isAzInSpan(355, 340, 20)).toBe(true);
    expect(isAzInSpan(10, 340, 20)).toBe(true);
    expect(isAzInSpan(180, 340, 20)).toBe(false);

    // Full 360° flat scan with all 4 occluder tags
    const samples: SkyScanSample[] = Array.from({ length: 360 }, (_, az) => ({
      headingDeg: az,
      pitchDeg: 15,
      timestampMs: az * 10,
    }));

    const fullUniform = processSkyScan({
      spotId: 'spot-full',
      captureUtc: '2026-06-21T16:00:00Z',
      samples,
      declinationDeg: 0,
      spanTags: [{ startAzDeg: 0, endAzDeg: 359, occluder: 'vegetation' }],
    });

    // Critical guard: full 360° run must emit [0, 359], never [0, 0]
    expect(fullUniform.observations).toHaveLength(1);
    expect(fullUniform.observations[0]?.azRangeDeg).toEqual([0, 359]);
    expect(fullUniform.observations[0]?.occluder).toBe('vegetation');
    expect(fullUniform.sunArcCoverageRatio).toBe(1);

    const multiTag = processSkyScan({
      spotId: 'spot-tags',
      captureUtc: '2026-06-21T16:00:00Z',
      samples,
      declinationDeg: 0,
      spanTags: [
        { startAzDeg: 340, endAzDeg: 20, occluder: 'terrain' },
        { startAzDeg: 80, endAzDeg: 140, occluder: 'vegetation' },
        { startAzDeg: 141, endAzDeg: 190, occluder: 'bare_all_year' },
        { startAzDeg: 191, endAzDeg: 260, occluder: 'structure' },
      ],
    });

    const occluders = new Set(multiTag.observations.map((o) => o.occluder));
    expect(occluders).toEqual(
      new Set(['terrain', 'vegetation', 'bare_all_year', 'structure', 'unknown']),
    );
  });
});

describe('Tier C SkyScanCapture React UI', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('captures sweep + manual points, sun-locks, nudges, tags spans, and hides raw GPS coordinates', async () => {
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

    const onComplete = vi.fn<(res: SkyScanResult) => void>();
    const onCancel = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(SkyScanCapture, {
          spotId: 'corridor-south',
          lat: PICTON_LAT,
          lon: PICTON_LON,
          tz: 'America/Toronto',
          onComplete,
          onCancel,
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    // Privacy invariant: raw GPS lat/lon must never appear in rendered text
    expect(container.textContent).not.toContain('44.0084');
    expect(container.textContent).not.toContain('-77.1406');

    // Viewfinder reticle + coverage strip rendered with >= 15 SVG font-size labels
    expect(container.querySelector('.skyscan-reticle')).not.toBeNull();
    const covSvg = container.querySelector('.skyscan-coverage-svg');
    expect(covSvg).not.toBeNull();
    const covTexts = Array.from(covSvg!.querySelectorAll('text'));
    expect(covTexts.length).toBe(5);
    for (const t of covTexts) {
      expect(Number(t.getAttribute('font-size'))).toBeGreaterThanOrEqual(15);
    }

    // Start sweep and dispatch DeviceOrientationEvent samples
    const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start sweep'),
    )!;
    expect(startBtn).toBeDefined();

    await act(async () => {
      startBtn.click();
    });

    await act(async () => {
      for (const heading of [180, 182, 185]) {
        const evt = new Event('deviceorientationabsolute') as Event & {
          alpha: number;
          beta: number;
          gamma: number;
          absolute: boolean;
        };
        evt.alpha = 360 - heading;
        evt.beta = 115; // pitch = 25°
        evt.gamma = 0;
        evt.absolute = true;
        window.dispatchEvent(evt);
      }
    });

    // Trigger 1-tap Sun Lock
    const sunLockBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('1-tap Sun Lock'),
    )!;
    await act(async () => {
      sunLockBtn.click();
    });
    expect(container.textContent).toContain('Locked to the sun');

    // Also add a manual point via "+ Mark point"
    const markBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Mark point'),
    )!;
    await act(async () => {
      markBtn.click();
    });

    // Proceed to Skyline Review Strip
    const reviewBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Review & tag skyline'),
    )!;
    expect(reviewBtn.disabled).toBe(false);

    await act(async () => {
      reviewBtn.click();
    });

    expect(container.textContent).toContain('Tag your skyline');
    const reviewSvg = container.querySelector('.skyscan-svg');
    expect(reviewSvg).not.toBeNull();
    const reviewTexts = Array.from(reviewSvg!.querySelectorAll('text'));
    expect(reviewTexts.length).toBe(5);
    for (const t of reviewTexts) {
      expect(Number(t.getAttribute('font-size'))).toBeGreaterThanOrEqual(15);
    }

    // Adjust heading nudge slider
    const slider = container.querySelector<HTMLInputElement>('#skyscan-nudge-slider')!;
    expect(slider).not.toBeNull();

    // Tag whole scan as "Dead trees — bare all year"
    const wholeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Whole scan'),
    )!;
    const bareBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Dead trees — bare all year'),
    )!;
    expect(bareBtn).toBeDefined();

    await act(async () => {
      wholeBtn.click();
      bareBtn.click();
    });

    // Save sky scan
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save sky scan'),
    )!;
    await act(async () => {
      saveBtn.click();
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    const saved = onComplete.mock.calls[0]![0];
    expect(saved.observations.length).toBeGreaterThan(0);
    expect(saved.observations[0]?.kind).toBe('skyScan');
    expect(saved.observations[0]?.occluder).toBe('bare_all_year');
    expect(saved.observations[0]?.source.compassMethod).toBe('sun-lock');
    expect(saved.observations[0]?.confidence).toBeGreaterThanOrEqual(0.8);

    await act(async () => {
      root.unmount();
    });
  });

  it('defers iOS DeviceOrientationEvent.requestPermission() until user tap gesture (Start sweep / 1-tap Sun Lock)', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const requestPermission = vi.fn().mockResolvedValue('granted');
    const origCtor = (
      window as unknown as { DeviceOrientationEvent?: unknown }
    ).DeviceOrientationEvent;
    Object.defineProperty(window, 'DeviceOrientationEvent', {
      configurable: true,
      writable: true,
      value: { requestPermission },
    });

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: undefined,
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(SkyScanCapture, {
            spotId: 'ios-spot',
            lat: PICTON_LAT,
            lon: PICTON_LON,
            onComplete: vi.fn(),
            onCancel: vi.fn(),
          }),
        );
        await new Promise((r) => setTimeout(r, 15));
      });

      // Must NOT fire without a user gesture on mount
      expect(requestPermission).not.toHaveBeenCalled();

      // Clicking "Start sweep" triggers requestPermission inside user gesture and attaches listener
      const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Start sweep'),
      )!;
      await act(async () => {
        startBtn.click();
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(requestPermission).toHaveBeenCalledTimes(1);

      // Dispatch an orientation reading after permission is granted
      await act(async () => {
        const evt = new Event('deviceorientation') as Event & {
          webkitCompassHeading: number;
          beta: number;
          gamma: number;
        };
        evt.webkitCompassHeading = 192;
        evt.beta = 110;
        evt.gamma = 0;
        window.dispatchEvent(evt);
      });
      expect(container.textContent).toContain('Facing S · 180°');

      // Clicking "1-tap Sun Lock" also invokes requestCompassPermissionIfNeeded safely
      const sunLockBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('1-tap Sun Lock'),
      )!;
      await act(async () => {
        sunLockBtn.click();
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(requestPermission).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('Locked to the sun');
    } finally {
      await act(async () => {
        root.unmount();
      });
      Object.defineProperty(window, 'DeviceOrientationEvent', {
        configurable: true,
        writable: true,
        value: origCtor,
      });
    }
  });
});
