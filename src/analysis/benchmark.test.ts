import { describe, expect, it } from 'vitest';
import {
  computeConfusionMatrix,
  DEFAULT_BENCHMARK_SEED,
  evaluateClassifierOnSamples,
  formatBenchmarkMarkdown,
  samplePointsFromMask,
} from './benchmark';
import { classifyPatchPixels } from './classicalClassifier';
import { encodeRgbaToPngBytes } from './imageDecode';
import { decodePngNode } from './pngDecode';
import {
  hasSbuSplit,
  loadAndSampleSbuSplit,
  resolveDefaultSbuSplitDir,
} from './sbuBenchmarkRunner';
import type { RgbImageData } from './types';

function makeSyntheticShadowPair(
  width = 160,
  height = 120,
): { image: RgbImageData; mask: RgbImageData } {
  const imgData = new Uint8ClampedArray(width * height * 4);
  const mskData = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const isShadow = x >= width * 0.5 && y >= 20 && y <= height - 20;
      if (isShadow) {
        imgData[idx] = 38;
        imgData[idx + 1] = 62;
        imgData[idx + 2] = 74;
        mskData[idx] = 255;
        mskData[idx + 1] = 255;
        mskData[idx + 2] = 255;
      } else {
        imgData[idx] = 145;
        imgData[idx + 1] = 185;
        imgData[idx + 2] = 90;
        mskData[idx] = 0;
        mskData[idx + 1] = 0;
        mskData[idx + 2] = 0;
      }
      imgData[idx + 3] = 255;
      mskData[idx + 3] = 255;
    }
  }
  return {
    image: { width, height, data: imgData },
    mask: { width, height, data: mskData },
  };
}

describe('shadow benchmark sampling, PNG codec & confusion matrix', () => {
  it('round-trips RGBA -> pure-TS PNG -> decodePngNode and samples eroded interior + edge points', () => {
    const { image, mask } = makeSyntheticShadowPair();
    const encoded = encodeRgbaToPngBytes(mask);
    const decoded = decodePngNode(encoded);
    expect(decoded.width).toBe(mask.width);
    expect(decoded.height).toBe(mask.height);
    expect(decoded.data[0]).toBe(0);

    const sampled1 = samplePointsFromMask('syn-1', decoded, {
      pointsPerClassPerImage: 5,
      edgePointsPerImage: 2,
      seed: DEFAULT_BENCHMARK_SEED,
    });
    const sampled2 = samplePointsFromMask('syn-1', decoded, {
      pointsPerClassPerImage: 5,
      edgePointsPerImage: 2,
      seed: DEFAULT_BENCHMARK_SEED,
    });

    // Fixed seed determinism
    expect(sampled1).toEqual(sampled2);
    expect(sampled1.interior.filter((p) => p.groundTruth === 'lit')).toHaveLength(5);
    expect(sampled1.interior.filter((p) => p.groundTruth === 'shaded')).toHaveLength(5);
    expect(sampled1.edge.length).toBe(2);

    const map = new Map([['syn-1', image]]);
    return evaluateClassifierOnSamples(
      'Classical synthetic',
      map,
      sampled1.interior,
      sampled1.edge,
      (im, pt) => classifyPatchPixels(im, pt),
    ).then((summary) => {
      expect(summary.interiorMatrix.accuracyAll).toBe(1);
      expect(summary.edgeAbstained).toBeGreaterThanOrEqual(1);
    });
  });

  it('computes exact 2x2 confusion matrix counts and metrics', () => {
    const m = computeConfusionMatrix([
      { groundTruth: 'lit', predicted: 'lit', confidence: 0.9 },
      { groundTruth: 'lit', predicted: 'shaded', confidence: 0.8 },
      { groundTruth: 'shaded', predicted: 'lit', confidence: 0.4 }, // abstained
      { groundTruth: 'shaded', predicted: 'shaded', confidence: 0.95 },
    ]);
    expect(m.tp).toBe(1);
    expect(m.fn).toBe(1);
    expect(m.fp).toBe(1);
    expect(m.tn).toBe(1);
    expect(m.abstained).toBe(1);
    expect(m.evaluated).toBe(3);
    expect(m.accuracyAll).toBeCloseTo(0.5, 4);
    expect(m.accuracyNonAbstained).toBeCloseTo(2 / 3, 4);
  });

  const sbuTestDir = resolveDefaultSbuSplitDir('SBU-Test');
  const sbuTestFn = hasSbuSplit(sbuTestDir) ? it : it.skip;

  sbuTestFn(
    'achieves >= 90% accuracy on held-out SBU-Test (>= 200 balanced points across >= 50 images) and prints full confusion matrix',
    async () => {
      const loaded = loadAndSampleSbuSplit(sbuTestDir, {
        targetImageCount: 100,
        seed: DEFAULT_BENCHMARK_SEED,
        sampleOptions: {
          erosionRadiusPx: 3,
          borderMarginPx: 10,
          pointsPerClassPerImage: 2,
          edgePointsPerImage: 1,
        },
      });

      expect(loaded.imagesById.size).toBeGreaterThanOrEqual(50);
      expect(loaded.interiorSamples.length).toBeGreaterThanOrEqual(200);
      const litCount = loaded.interiorSamples.filter((s) => s.groundTruth === 'lit').length;
      const shdCount = loaded.interiorSamples.filter((s) => s.groundTruth === 'shaded').length;
      expect(litCount).toBe(shdCount);

      const summary = await evaluateClassifierOnSamples(
        'Classical Luminance/Chroma (SBU-Test Held-Out)',
        loaded.imagesById,
        loaded.interiorSamples,
        loaded.edgeSamples,
        (img, pt) => classifyPatchPixels(img, pt),
      );

      console.info('\n' + formatBenchmarkMarkdown(summary) + '\n');

      expect(summary.interiorMatrix.accuracyAll).toBeGreaterThanOrEqual(0.9);
      expect(summary.interiorMatrix.accuracyNonAbstained).toBeGreaterThanOrEqual(0.9);
      expect(summary.edgeAbstentionRate).toBeGreaterThan(0.5);
    },
    60_000,
  );
});
