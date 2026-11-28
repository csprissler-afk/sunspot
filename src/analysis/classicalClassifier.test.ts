import { describe, expect, it } from 'vitest';
import type { Spot } from '@contracts/types';
import { classifyPatchPixels, classifyPointClassical } from './classicalClassifier';
import type { RgbImageData } from './types';

function makeSunAndShadeYardScene(width = 240, height = 180): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inShade = x >= width * 0.5;
      // Left half: warm sunlit lawn; right half: blue-sky cast shadow on same lawn
      const tex = Math.round(6 * Math.sin(x * 0.9) * Math.cos(y * 0.9));
      if (!inShade) {
        data[idx] = Math.max(0, Math.min(255, 130 + tex));
        data[idx + 1] = Math.max(0, Math.min(255, 178 + tex));
        data[idx + 2] = Math.max(0, Math.min(255, 82 + tex));
      } else {
        data[idx] = Math.max(0, Math.min(255, 42 + tex));
        data[idx + 1] = Math.max(0, Math.min(255, 68 + tex));
        data[idx + 2] = Math.max(0, Math.min(255, 76 + tex));
      }
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeDappledCanopyScene(width = 240, height = 180): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      // 14 px sunfleck patches across the scene
      const fleck = Math.sin(x * 0.35) * Math.sin(y * 0.35) > 0;
      if (fleck) {
        data[idx] = 175;
        data[idx + 1] = 205;
        data[idx + 2] = 115;
      } else {
        data[idx] = 45;
        data[idx + 1] = 68;
        data[idx + 2] = 80;
      }
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

const PICTON_SPOT: Spot = {
  id: 'picton-yard',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

describe('classicalClassifier', () => {
  it('classifies sunlit vs shaded grass accurately and emits contract-valid Observations using /src/engine', () => {
    const img = makeSunAndShadeYardScene();
    const litRes = classifyPointClassical({
      image: img,
      point: { xNorm: 0.25, yNorm: 0.5 },
      spot: PICTON_SPOT,
      photo: { photoId: 'photo-lit', utc: '2026-06-21T17:10:00+00:00' },
    });

    expect(litRes.kind).toBe('lit');
    expect(litRes.isDappled).toBe(false);
    expect(litRes.confidence).toBeGreaterThanOrEqual(0.7);
    expect(litRes.observation.kind).toBe('lit');
    expect(litRes.observation.leaf).toBe('on');
    // Matches contracts/fixtures/picton_reference.json 2026-06-21T17:10Z within engine tolerance
    expect(litRes.observation.sunElDeg).toBeCloseTo(69.434, 1);
    expect(litRes.observation.sunAzDeg).toBeCloseTo(179.721, 1);

    const shadedRes = classifyPointClassical({
      image: img,
      point: { xNorm: 0.75, yNorm: 0.5 },
      spot: PICTON_SPOT,
      photo: { photoId: 'photo-shd', utc: '2026-03-20T13:00:00+00:00' },
    });

    expect(shadedRes.kind).toBe('shaded');
    expect(shadedRes.isDappled).toBe(false);
    expect(shadedRes.confidence).toBeGreaterThanOrEqual(0.7);
    expect(shadedRes.observation.kind).toBe('shaded');
    expect(shadedRes.observation.leaf).toBe('off');
    expect(shadedRes.observation.sunElDeg).toBeCloseTo(18.407, 1);
    expect(shadedRes.observation.sunAzDeg).toBeCloseTo(108.743, 1);
  });

  it('returns confidence < 0.5 rather than guessing in dappled canopy light', () => {
    const dappled = makeDappledCanopyScene();
    const res = classifyPatchPixels(dappled, { xNorm: 0.5, yNorm: 0.5 });

    expect(res.isDappled).toBe(true);
    expect(res.confidence).toBeLessThan(0.5);
  });
});
