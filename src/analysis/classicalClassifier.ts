import type { PhotoRecord, Spot, LeafState } from '@contracts/types';
import { sunPosition } from '@src/engine';
import { downsampleRgb } from './imageDecode';
import { resolveLeafState } from './leafSchedule';
import type {
  ClassificationResult,
  ClassicalFeatures,
  LeafScheduleConfig,
  NormalizedPoint,
  RawPixelClassification,
  RgbImageData,
} from './types';

const WORKING_MAX_DIM = 384;

export type ClassicalWeights = {
  bias: number;
  wCluster: number;
  wGlobalNormL: number;
  wSameMatPos: number;
  wLocalContrast: number;
  wBlueShift: number;
  wAbsL: number;
  wChromaSat: number;
};

// Calibrated strictly on SBUTrainSample (197 images / 788 points; zero SBU-Test tuning).
export const DEFAULT_CLASSICAL_WEIGHTS: ClassicalWeights = {
  bias: 1.8,
  wCluster: 1.8,
  wGlobalNormL: 1.4,
  wSameMatPos: 1.6,
  wLocalContrast: 0.9,
  wBlueShift: 1.4,
  wAbsL: 0.2,
  wChromaSat: 0.4,
};

// Precomputed sRGB [0..255] -> linear [0..1] lookup table.
const SRGB_TO_LINEAR = (() => {
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  return lut;
})();

function labF(t: number): number {
  return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

type LabGrid = {
  width: number;
  height: number;
  L: Float32Array;
  a: Float32Array;
  b: Float32Array;
  logRB: Float32Array;
  rgRatio: Float32Array;
  smoothL: Float32Array;
};

function computeLabGrid(img: RgbImageData): LabGrid {
  const { width, height, data } = img;
  const n = width * height;
  const L = new Float32Array(n);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  const logRB = new Float32Array(n);
  const rgRatio = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const rl = SRGB_TO_LINEAR[data[p]!]!;
    const gl = SRGB_TO_LINEAR[data[p + 1]!]!;
    const bl = SRGB_TO_LINEAR[data[p + 2]!]!;

    // CIE XYZ D65
    const x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
    const y = 0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl;
    const z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;

    const fx = labF(x);
    const fy = labF(y);
    const fz = labF(z);

    L[i] = 116 * fy - 16;
    a[i] = 500 * (fx - fy);
    b[i] = 200 * (fy - fz);
    logRB[i] = Math.log((rl + 0.02) / (bl + 0.02));
    rgRatio[i] = (rl - gl) / (rl + gl + 0.04);
  }

  // 3x3 Gaussian smooth of L* to separate dappled illumination from surface grain.
  const smoothL = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y2 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - 1);
      const x2 = Math.min(width - 1, x + 1);
      const v =
        (L[y0 * width + x0]! +
          2 * L[y0 * width + x]! +
          L[y0 * width + x2]! +
          2 * L[y * width + x0]! +
          4 * L[y * width + x]! +
          2 * L[y * width + x2]! +
          L[y2 * width + x0]! +
          2 * L[y2 * width + x]! +
          L[y2 * width + x2]!) /
        16;
      smoothL[y * width + x] = v;
    }
  }

  return { width, height, L, a, b, logRB, rgRatio, smoothL };
}

function medianSorted(arr: number[]): number {
  if (arr.length === 0) return 0;
  arr.sort((u, v) => u - v);
  const mid = arr.length >> 1;
  return arr.length % 2 === 1 ? arr[mid]! : 0.5 * (arr[mid - 1]! + arr[mid]!);
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const f = pos - lo;
  return sorted[lo]! * (1 - f) + sorted[hi]! * f;
}

function sigmoid(x: number): number {
  if (x > 20) return 1;
  if (x < -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

export type ClassicalClassifierOptions = {
  weights?: ClassicalWeights;
};

type PreparedScene = {
  grid: LabGrid;
  sceneSamples: number[];
  litL: number;
  litB: number;
  litRB: number;
  shadeL: number;
  shadeB: number;
  shadeRB: number;
  sceneContrastL: number;
  lowSceneContrast: boolean;
};

const SCENE_CACHE = new WeakMap<RgbImageData, PreparedScene>();

function prepareScene(image: RgbImageData): PreparedScene {
  const cached = SCENE_CACHE.get(image);
  if (cached) return cached;

  const workImg = downsampleRgb(image, WORKING_MAX_DIM);
  const grid = computeLabGrid(workImg);
  const { width, height, L, b, logRB } = grid;

  const stepX = Math.max(1, Math.floor(width / 48));
  const stepY = Math.max(1, Math.floor(height / 48));
  const sceneSamples: number[] = [];
  const sceneLValues: number[] = [];

  for (let y = 0; y < height; y += stepY) {
    const isUpper = y < height * 0.35;
    for (let x = 0; x < width; x += stepX) {
      const idx = y * width + x;
      const lv = L[idx]!;
      const bv = b[idx]!;
      if (isUpper && lv > 78 && bv < -3) continue; // blue sky
      if (lv > 98) continue; // blown specular highlight
      sceneSamples.push(idx);
      sceneLValues.push(lv);
    }
  }

  if (sceneSamples.length < 16) {
    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const idx = y * width + x;
        sceneSamples.push(idx);
        sceneLValues.push(L[idx]!);
      }
    }
  }

  const sortedSceneL = sceneLValues.slice().sort((u, v) => u - v);
  const p20Scene = quantileSorted(sortedSceneL, 0.2);
  const p80Scene = quantileSorted(sortedSceneL, 0.8);

  let c0L = p20Scene;
  let c0B = 0;
  let c0RB = 0;
  let c1L = p80Scene;
  let c1B = 0;
  let c1RB = 0;

  {
    let n0 = 0;
    let n1 = 0;
    for (const idx of sceneSamples) {
      if (L[idx]! <= p20Scene + 2) {
        c0B += b[idx]!;
        c0RB += logRB[idx]!;
        n0++;
      } else if (L[idx]! >= p80Scene - 2) {
        c1B += b[idx]!;
        c1RB += logRB[idx]!;
        n1++;
      }
    }
    if (n0 > 0) {
      c0B /= n0;
      c0RB /= n0;
    }
    if (n1 > 0) {
      c1B /= n1;
      c1RB /= n1;
    }
  }

  for (let iter = 0; iter < 8; iter++) {
    let s0L = 0, s0B = 0, s0RB = 0, n0 = 0;
    let s1L = 0, s1B = 0, s1RB = 0, n1 = 0;
    for (const idx of sceneSamples) {
      const lv = L[idx]!;
      const bv = b[idx]!;
      const rb = logRB[idx]!;
      const d0 =
        (lv - c0L) * (lv - c0L) +
        0.36 * (bv - c0B) * (bv - c0B) +
        256 * (rb - c0RB) * (rb - c0RB);
      const d1 =
        (lv - c1L) * (lv - c1L) +
        0.36 * (bv - c1B) * (bv - c1B) +
        256 * (rb - c1RB) * (rb - c1RB);
      if (d0 <= d1) {
        s0L += lv;
        s0B += bv;
        s0RB += rb;
        n0++;
      } else {
        s1L += lv;
        s1B += bv;
        s1RB += rb;
        n1++;
      }
    }
    if (n0 > 0) {
      c0L = s0L / n0;
      c0B = s0B / n0;
      c0RB = s0RB / n0;
    }
    if (n1 > 0) {
      c1L = s1L / n1;
      c1B = s1B / n1;
      c1RB = s1RB / n1;
    }
  }

  const litL = Math.max(c0L, c1L);
  const shadeL = Math.min(c0L, c1L);
  const litB = c1L >= c0L ? c1B : c0B;
  const shadeB = c1L >= c0L ? c0B : c1B;
  const litRB = c1L >= c0L ? c1RB : c0RB;
  const shadeRB = c1L >= c0L ? c0RB : c1RB;
  const sceneContrastL = Math.max(1, litL - shadeL);
  const lowSceneContrast = sceneContrastL < 10;

  const prepared: PreparedScene = {
    grid,
    sceneSamples,
    litL,
    litB,
    litRB,
    shadeL,
    shadeB,
    shadeRB,
    sceneContrastL,
    lowSceneContrast,
  };
  SCENE_CACHE.set(image, prepared);
  return prepared;
}

/**
 * Pure pixel-only Tier A classical luminance/chroma classifier.
 * Suitable for both real spot photos (via `classifyPointClassical`) and
 * public benchmark evaluation (`SBU-Test`) without GPS/timestamps.
 */
export function classifyPatchPixels(
  image: RgbImageData,
  point: NormalizedPoint,
  options: ClassicalClassifierOptions = {},
): RawPixelClassification {
  const weights = options.weights ?? DEFAULT_CLASSICAL_WEIGHTS;
  const scene = prepareScene(image);
  const {
    grid,
    sceneSamples,
    litL,
    litB,
    litRB,
    shadeL,
    shadeB,
    shadeRB,
    sceneContrastL,
    lowSceneContrast,
  } = scene;
  const { width, height, L, a, b, logRB, rgRatio, smoothL } = grid;

  const cx = Math.round(Math.max(0, Math.min(1, point.xNorm)) * (width - 1));
  const cy = Math.round(Math.max(0, Math.min(1, point.yNorm)) * (height - 1));
  const minSide = Math.min(width, height);

  // 1. Inner target patch median features
  const rIn = Math.max(2, Math.round(0.012 * minSide));
  const inL: number[] = [];
  const inA: number[] = [];
  const inB: number[] = [];
  const inLogRB: number[] = [];
  const inRg: number[] = [];

  for (let y = Math.max(0, cy - rIn); y <= Math.min(height - 1, cy + rIn); y++) {
    for (let x = Math.max(0, cx - rIn); x <= Math.min(width - 1, cx + rIn); x++) {
      const idx = y * width + x;
      inL.push(L[idx]!);
      inA.push(a[idx]!);
      inB.push(b[idx]!);
      inLogRB.push(logRB[idx]!);
      inRg.push(rgRatio[idx]!);
    }
  }

  const patchL = medianSorted(inL);
  const patchA = medianSorted(inA);
  const patchB = medianSorted(inB);
  const patchLogRB = medianSorted(inLogRB);
  const patchRg = medianSorted(inRg);

  // 2. Dappled-light / shadow-edge local illumination variance check
  const rDapple = Math.max(5, Math.round(0.024 * minSide));
  const dapL: number[] = [];
  let sumDap = 0;
  for (let y = Math.max(0, cy - rDapple); y <= Math.min(height - 1, cy + rDapple); y++) {
    for (let x = Math.max(0, cx - rDapple); x <= Math.min(width - 1, cx + rDapple); x++) {
      const val = smoothL[y * width + x]!;
      dapL.push(val);
      sumDap += val;
    }
  }
  const dapMean = sumDap / Math.max(1, dapL.length);
  let dapVar = 0;
  for (let i = 0; i < dapL.length; i++) {
    const d = dapL[i]! - dapMean;
    dapVar += d * d;
  }
  const patchSmoothStdL = Math.sqrt(dapVar / Math.max(1, dapL.length));
  dapL.sort((u, v) => u - v);
  const p10 = quantileSorted(dapL, 0.1);
  const p90 = quantileSorted(dapL, 0.9);
  const patchRangeL = p90 - p10;

  // Check bimodal sunfleck/shadow split around local midpoint
  const midLocal = 0.5 * (p10 + p90);
  let belowMid = 0;
  let aboveMid = 0;
  for (let i = 0; i < dapL.length; i++) {
    if (dapL[i]! < midLocal - 2) belowMid++;
    else if (dapL[i]! > midLocal + 2) aboveMid++;
  }
  const minSubFrac = Math.min(belowMid, aboveMid) / Math.max(1, dapL.length);
  const isDappled =
    (patchSmoothStdL >= 11.2 && patchRangeL >= 26 && minSubFrac >= 0.2) ||
    patchSmoothStdL >= 16.5;

  const dShade = Math.sqrt(
    (patchL - shadeL) ** 2 +
      0.36 * (patchB - shadeB) ** 2 +
      256 * (patchLogRB - shadeRB) ** 2,
  );
  const dLit = Math.sqrt(
    (patchL - litL) ** 2 +
      0.36 * (patchB - litB) ** 2 +
      256 * (patchLogRB - litRB) ** 2,
  );
  const clusterMargin = (dShade - dLit) / (dShade + dLit + 1e-6);

  const midSceneL = 0.5 * (litL + shadeL);
  const globalNormL = Math.max(-1.5, Math.min(1.5, (patchL - midSceneL) / (0.5 * sceneContrastL)));

  // 4. Albedo-invariant same-material neighbor cue across scene
  const sameMatL: number[] = [];
  for (const idx of sceneSamples) {
    if (
      Math.abs(a[idx]! - patchA) <= 6.5 &&
      Math.abs(rgRatio[idx]! - patchRg) <= 0.075
    ) {
      sameMatL.push(L[idx]!);
    }
  }
  let sameMatPos = 0;
  let sameMaterialDeltaL = 0;
  if (sameMatL.length >= 15) {
    sameMatL.sort((u, v) => u - v);
    const smLow = quantileSorted(sameMatL, 0.15);
    const smHigh = quantileSorted(sameMatL, 0.85);
    const smSpan = smHigh - smLow;
    sameMaterialDeltaL = patchL - 0.5 * (smLow + smHigh);
    if (smSpan >= 12) {
      sameMatPos = Math.max(-1.5, Math.min(1.5, (patchL - 0.5 * (smLow + smHigh)) / (0.5 * smSpan)));
    }
  }

  // 5. Medium-scale local ring contrast (center vs 24..96 px context)
  const localRingL: number[] = [];
  const rInnerExcl = Math.max(8, Math.round(0.03 * minSide));
  const rOuter = Math.max(24, Math.round(0.22 * minSide));
  const ringStep = Math.max(2, Math.floor(rOuter / 12));
  for (
    let y = Math.max(0, cy - rOuter);
    y <= Math.min(height - 1, cy + rOuter);
    y += ringStep
  ) {
    for (
      let x = Math.max(0, cx - rOuter);
      x <= Math.min(width - 1, cx + rOuter);
      x += ringStep
    ) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist >= rInnerExcl && dist <= rOuter) {
        localRingL.push(L[y * width + x]!);
      }
    }
  }
  let localContrast = 0;
  if (localRingL.length >= 8) {
    localRingL.sort((u, v) => u - v);
    const rLow = quantileSorted(localRingL, 0.2);
    const rHigh = quantileSorted(localRingL, 0.8);
    const rSpan = rHigh - rLow;
    if (rSpan >= 10) {
      localContrast = Math.max(-1.5, Math.min(1.5, (patchL - 0.5 * (rLow + rHigh)) / (0.5 * rSpan)));
    }
  }

  // 6. Chromaticity warmth relative to lit vs shaded centroids
  const blueShift =
    litRB > shadeRB + 0.03
      ? Math.max(-1.5, Math.min(1.5, ((patchLogRB - 0.5 * (litRB + shadeRB)) / (0.5 * (litRB - shadeRB)))))
      : Math.max(-1, Math.min(1, patchLogRB - litRB));

  const absLNorm = (patchL - 48) / 25;
  const chromaSat = Math.min(1.5, Math.hypot(patchA, patchB) / 40);

  const score =
    weights.bias +
    weights.wCluster * clusterMargin +
    weights.wGlobalNormL * globalNormL +
    weights.wSameMatPos * sameMatPos +
    weights.wLocalContrast * localContrast +
    weights.wBlueShift * blueShift +
    weights.wAbsL * absLNorm +
    weights.wChromaSat * chromaSat;

  const litProbability = sigmoid(score);
  const kind: 'lit' | 'shaded' = litProbability >= 0.5 ? 'lit' : 'shaded';

  let confidence = Math.abs(litProbability - 0.5) * 2;
  // Calibrate clean predictions into [0.55, 0.99] unless dappled or low scene contrast.
  confidence = 0.52 + 0.46 * confidence;

  let reason: string | undefined;
  if (isDappled) {
    confidence = Math.min(0.46, Math.max(0.12, 0.48 - 0.025 * (patchSmoothStdL - 11.2)));
    reason = 'Dappled light or shadow edge detected (high local luminance variation).';
  } else if (lowSceneContrast) {
    confidence = Math.min(confidence, 0.45);
    reason = 'Scene lighting is very flat (overcast or uniform diffuse light).';
  }

  const features: ClassicalFeatures = {
    patchMeanL: patchL,
    patchMeanA: patchA,
    patchMeanB: patchB,
    patchLogRB,
    patchSmoothStdL,
    patchRangeL,
    sceneLitCentroidL: litL,
    sceneShadedCentroidL: shadeL,
    sceneContrastL,
    sameMaterialDeltaL,
    isDappled,
    lowSceneContrast,
    litProbability,
  };

  return {
    kind,
    isDappled,
    confidence: Number(confidence.toFixed(4)),
    features,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Full Tier A classical classifier producing a contract-valid `Observation`
 * with solar azimuth/elevation computed strictly by `/src/engine`.
 */
export function classifyPointClassical(input: {
  image: RgbImageData;
  point: NormalizedPoint;
  spot: Spot;
  photo: Pick<PhotoRecord, 'photoId' | 'utc'>;
  leafConfig?: LeafScheduleConfig;
  leafOverride?: LeafState;
  options?: ClassicalClassifierOptions;
}): ClassificationResult {
  const { azDeg, elDegApparent } = sunPosition(
    input.photo.utc,
    input.spot.lat,
    input.spot.lon,
    input.spot.elevM ?? 0,
  );
  const leaf: LeafState =
    input.leafOverride ??
    resolveLeafState(input.photo.utc, input.spot.tz, input.leafConfig);

  const raw = classifyPatchPixels(input.image, input.point, input.options);

  return {
    kind: raw.kind,
    isDappled: raw.isDappled,
    confidence: raw.confidence,
    features: raw.features,
    reason: raw.reason,
    observation: {
      spotId: input.spot.id,
      utc: input.photo.utc,
      sunAzDeg: azDeg,
      sunElDeg: elDegApparent,
      kind: raw.kind,
      confidence: raw.confidence,
      leaf,
      source: { photoId: input.photo.photoId },
    },
  };
}
