import { describe, expect, it } from 'vitest';
import { reidentifySpot, reidentifySpotBatch } from './reidentify';
import type { RgbImageData } from './types';

function makeRichGardenScene(
  width: number,
  height: number,
  shiftX = 0,
  shiftY = 0,
  shadeRightHalf = false,
): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = x - shiftX;
      const sy = y - shiftY;
      // Distinct landmark structures: garden bed border, stepping stones, multi-frequency grass texture
      let r = 95 + 22 * Math.sin(sx * 0.14) * Math.cos(sy * 0.11);
      let g = 145 + 28 * Math.sin(sx * 0.14) * Math.cos(sy * 0.11);
      let b = 60 + 16 * Math.cos(sx * 0.09 + sy * 0.08);

      // Stepping stone landmark near (120, 100)
      const dStone = Math.hypot(sx - 120, sy - 100);
      if (dStone < 18) {
        r = 185 + 15 * Math.sin(sx * 0.5);
        g = 180 + 15 * Math.cos(sy * 0.5);
        b = 168;
      }
      // Corner paver border near (70, 60)
      if (Math.abs(sx - 70) < 12 && Math.abs(sy - 60) < 12) {
        r = 170;
        g = 100;
        b = 75;
      }
      // Dark mulch patch near (170, 130)
      if (Math.hypot(sx - 170, sy - 130) < 22) {
        r = 78 + 12 * Math.sin(sx * 0.6);
        g = 56 + 10 * Math.cos(sy * 0.6);
        b = 42;
      }

      if (shadeRightHalf && x > width * 0.45) {
        r *= 0.48;
        g *= 0.52;
        b *= 0.68;
      }

      const idx = (y * width + x) * 4;
      data[idx] = Math.max(0, Math.min(255, Math.round(r)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function makeBlankImage(width: number, height: number, val = 120): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = val;
    data[i * 4 + 1] = val;
    data[i * 4 + 2] = val;
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

describe('reidentifySpot', () => {
  it('matches identical ghost-aligned framing with high confidence (>= 0.85)', () => {
    const refImg = makeRichGardenScene(240, 180, 0, 0, false);
    const refPt = { xNorm: 120 / 239, yNorm: 100 / 179 };
    const prop = reidentifySpot(refImg, refPt, refImg, { targetPhotoId: 'p2' });

    expect(prop.photoId).toBe('p2');
    expect(Math.abs(prop.xNorm - refPt.xNorm)).toBeLessThan(0.02);
    expect(Math.abs(prop.yNorm - refPt.yNorm)).toBeLessThan(0.02);
    expect(prop.confidence).toBeGreaterThanOrEqual(0.85);
    expect(prop.needsConfirmation).toBe(false);
  });

  it('tracks shifted spot even under cast shadow illumination change', () => {
    const refImg = makeRichGardenScene(240, 180, 0, 0, false);
    const shiftedShaded = makeRichGardenScene(240, 180, 14, -9, true);
    const refPt = { xNorm: 120 / 239, yNorm: 100 / 179 };

    const prop = reidentifySpot(refImg, refPt, shiftedShaded, { targetPhotoId: 'p3' });
    const expectedX = (120 + 14) / 239;
    const expectedY = (100 - 9) / 179;

    expect(Math.abs(prop.xNorm - expectedX)).toBeLessThan(0.03);
    expect(Math.abs(prop.yNorm - expectedY)).toBeLessThan(0.03);
    expect(prop.znccScore).toBeGreaterThan(0.6);
  });

  it('flags ambiguous or unrelated blank images with confidence < 0.7 (needsConfirmation = true)', () => {
    const refImg = makeRichGardenScene(240, 180, 0, 0, false);
    const unrelated = makeBlankImage(240, 180, 130);
    const refPt = { xNorm: 0.5, yNorm: 0.5 };

    const prop = reidentifySpot(refImg, refPt, unrelated, { targetPhotoId: 'p-bad' });
    expect(prop.confidence).toBeLessThan(0.7);
    expect(prop.needsConfirmation).toBe(true);
  });

  it('supports batch re-identification across multiple target photos', () => {
    const refImg = makeRichGardenScene(240, 180, 0, 0, false);
    const t1 = makeRichGardenScene(240, 180, 0, 0, false);
    const t2 = makeBlankImage(240, 180, 90);
    const batch = reidentifySpotBatch(refImg, { xNorm: 0.5, yNorm: 0.55 }, [
      { photoId: 'ok', image: t1 },
      { photoId: 'unclear', image: t2 },
    ]);
    expect(batch).toHaveLength(2);
    expect(batch[0]!.needsConfirmation).toBe(false);
    expect(batch[1]!.needsConfirmation).toBe(true);
  });
});
