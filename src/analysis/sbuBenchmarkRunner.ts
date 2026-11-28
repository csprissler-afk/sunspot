import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import jpeg from 'jpeg-js';
import {
  createMulberry32,
  DEFAULT_BENCHMARK_SEED,
  samplePointsFromMask,
  type SamplePointsOptions,
} from './benchmark';
import { decodePngNode } from './pngDecode';
import type { BenchmarkPointSample, RgbImageData } from './types';

export type LoadedSbuPair = {
  imageId: string;
  image: RgbImageData;
  mask: RgbImageData;
};

/** Checks whether an SBU split folder (`ShadowImages` + `ShadowMasks`) is present on disk. */
export function hasSbuSplit(splitDir: string): boolean {
  try {
    const imgFiles = readdirSync(join(splitDir, 'ShadowImages'));
    const maskFiles = readdirSync(join(splitDir, 'ShadowMasks'));
    return imgFiles.length > 0 && maskFiles.length > 0;
  } catch {
    return false;
  }
}

/** Resolves standard staged SBU split directory relative to `cwd`. */
export function resolveDefaultSbuSplitDir(
  split: 'SBU-Test' | 'SBUTrainSample',
  cwd = process.cwd(),
): string {
  return resolve(cwd, 'data', 'shadow-benchmark', 'SBU-shadow', split);
}

/** Lists matching image/mask stems in lexicographical order. */
export function listSbuPairs(splitDir: string): Array<{
  imageId: string;
  imagePath: string;
  maskPath: string;
}> {
  const imgDir = join(splitDir, 'ShadowImages');
  const maskDir = join(splitDir, 'ShadowMasks');
  const maskSet = new Set(
    readdirSync(maskDir).filter((f) => f.toLowerCase().endsWith('.png')),
  );

  const imgs = readdirSync(imgDir)
    .filter((f) => /\.jpe?g$/i.test(f))
    .sort((a, b) => a.localeCompare(b));

  const pairs: Array<{ imageId: string; imagePath: string; maskPath: string }> = [];
  for (const imgFile of imgs) {
    const stem = imgFile.replace(/\.jpe?g$/i, '');
    const maskFile = `${stem}.png`;
    if (maskSet.has(maskFile)) {
      pairs.push({
        imageId: stem,
        imagePath: join(imgDir, imgFile),
        maskPath: join(maskDir, maskFile),
      });
    }
  }
  return pairs;
}

export function decodeJpegNode(bytes: Uint8Array): RgbImageData {
  const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
  return {
    width: decoded.width,
    height: decoded.height,
    data: new Uint8ClampedArray(decoded.data),
  };
}

/**
 * Deterministically loads `targetImageCount` valid SBU images (with both unambiguous
 * eroded lit and shaded interiors) and samples balanced benchmark points.
 */
export function loadAndSampleSbuSplit(
  splitDir: string,
  options: {
    targetImageCount?: number;
    seed?: number;
    sampleOptions?: SamplePointsOptions;
  } = {},
): {
  imagesById: Map<string, RgbImageData>;
  masksById: Map<string, RgbImageData>;
  interiorSamples: BenchmarkPointSample[];
  edgeSamples: BenchmarkPointSample[];
} {
  const targetCount = options.targetImageCount ?? 100;
  const seed = options.seed ?? DEFAULT_BENCHMARK_SEED;
  const allPairs = listSbuPairs(splitDir);

  // Deterministic seeded Fisher-Yates permutation over lexicographically sorted pairs.
  const rng = createMulberry32(seed);
  const shuffled = allPairs.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }

  const imagesById = new Map<string, RgbImageData>();
  const masksById = new Map<string, RgbImageData>();
  const interiorSamples: BenchmarkPointSample[] = [];
  const edgeSamples: BenchmarkPointSample[] = [];

  for (let idx = 0; idx < shuffled.length && imagesById.size < targetCount; idx++) {
    const pair = shuffled[idx]!;
    const maskBytes = readFileSync(pair.maskPath);
    const mask = decodePngNode(maskBytes);

    const sampled = samplePointsFromMask(pair.imageId, mask, {
      ...options.sampleOptions,
      seed: seed + idx + 1,
    });
    if (sampled.interior.length === 0) {
      continue;
    }

    const imgBytes = readFileSync(pair.imagePath);
    const image = decodeJpegNode(imgBytes);
    if (image.width !== mask.width || image.height !== mask.height) {
      continue;
    }

    imagesById.set(pair.imageId, image);
    masksById.set(pair.imageId, mask);
    interiorSamples.push(...sampled.interior);
    edgeSamples.push(...sampled.edge);
  }

  return { imagesById, masksById, interiorSamples, edgeSamples };
}
