import type {
  BenchmarkEvalSummary,
  BenchmarkPointSample,
  ConfusionMatrix,
  RawPixelClassification,
  RgbImageData,
} from './types';

export const DEFAULT_BENCHMARK_SEED = 20261128;

/** Deterministic Mulberry32 PRNG returning floats in `[0, 1)`. */
export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type SamplePointsOptions = {
  erosionRadiusPx?: number; // default 3 px (7x7 unambiguous interior)
  borderMarginPx?: number; // default 10 px away from image borders
  pointsPerClassPerImage?: number; // default 2 lit + 2 shaded
  edgePointsPerImage?: number; // default 1 boundary/dappled edge point
  minInteriorPixels?: number; // default 25
  shadowThreshold?: number; // default 128 (mask >= 128 means shadow)
  seed?: number;
};

function buildShadowIntegral(mask: RgbImageData, threshold: number): {
  width: number;
  height: number;
  isShadow: Uint8Array;
  integral: Int32Array;
} {
  const { width, height, data } = mask;
  const isShadow = new Uint8Array(width * height);
  const stride = width + 1;
  const integral = new Int32Array((width + 1) * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const lum = (data[idx]! + data[idx + 1]! + data[idx + 2]!) / 3;
      const s = lum >= threshold ? 1 : 0;
      isShadow[y * width + x] = s;
      rowSum += s;
      integral[(y + 1) * stride + (x + 1)] =
        integral[y * stride + (x + 1)]! + rowSum;
    }
  }
  return { width, height, isShadow, integral };
}

function boxShadowCount(
  integral: Int32Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  return (
    integral[(y1 + 1) * stride + (x1 + 1)]! -
    integral[y0 * stride + (x1 + 1)]! -
    integral[(y1 + 1) * stride + x0]! +
    integral[y0 * stride + x0]!
  );
}

function pickRandomIndices(
  candidates: readonly number[],
  count: number,
  rng: () => number,
): number[] {
  if (candidates.length === 0 || count <= 0) return [];
  const chosen: number[] = [];
  const used = new Set<number>();
  const target = Math.min(count, candidates.length);
  // Reservoir/hash draw avoids copying huge candidate arrays on 640x480 images.
  let attempts = 0;
  while (chosen.length < target && attempts < target * 20) {
    attempts++;
    const idx = Math.floor(rng() * candidates.length);
    if (!used.has(idx)) {
      used.add(idx);
      chosen.push(candidates[idx]!);
    }
  }
  return chosen;
}

/**
 * Deterministically samples balanced interior `lit` and `shaded` points (eroded away
 * from shadow mask boundaries) plus a separate boundary/edge subset for abstention testing.
 */
export function samplePointsFromMask(
  imageId: string,
  mask: RgbImageData,
  options: SamplePointsOptions = {},
): { interior: BenchmarkPointSample[]; edge: BenchmarkPointSample[] } {
  const erosionR = options.erosionRadiusPx ?? 3;
  const margin = Math.max(erosionR + 1, options.borderMarginPx ?? 10);
  const perClass = options.pointsPerClassPerImage ?? 2;
  const edgePerImg = options.edgePointsPerImage ?? 1;
  const minInterior = options.minInteriorPixels ?? 25;
  const threshold = options.shadowThreshold ?? 128;
  const rng = createMulberry32(options.seed ?? DEFAULT_BENCHMARK_SEED);

  const { width, height, isShadow, integral } = buildShadowIntegral(mask, threshold);
  if (width <= margin * 2 + 2 || height <= margin * 2 + 2) {
    return { interior: [], edge: [] };
  }

  const stride = width + 1;
  const interiorBoxArea = (2 * erosionR + 1) * (2 * erosionR + 1);
  const edgeR = 3;
  const edgeBoxArea = (2 * edgeR + 1) * (2 * edgeR + 1);

  const litCandidates: number[] = [];
  const shadedCandidates: number[] = [];
  const edgeCandidates: number[] = [];

  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const cnt = boxShadowCount(
        integral,
        stride,
        x - erosionR,
        y - erosionR,
        x + erosionR,
        y + erosionR,
      );
      const flatIdx = y * width + x;
      if (cnt === 0) {
        litCandidates.push(flatIdx);
      } else if (cnt === interiorBoxArea) {
        shadedCandidates.push(flatIdx);
      } else {
        const edgeCnt = boxShadowCount(
          integral,
          stride,
          x - edgeR,
          y - edgeR,
          x + edgeR,
          y + edgeR,
        );
        const frac = edgeCnt / edgeBoxArea;
        if (frac >= 0.2 && frac <= 0.8) {
          edgeCandidates.push(flatIdx);
        }
      }
    }
  }

  const interior: BenchmarkPointSample[] = [];
  if (litCandidates.length >= minInterior && shadedCandidates.length >= minInterior) {
    const pickedLit = pickRandomIndices(litCandidates, perClass, rng);
    const pickedShaded = pickRandomIndices(shadedCandidates, perClass, rng);
    if (pickedLit.length === perClass && pickedShaded.length === perClass) {
      for (const flat of pickedLit) {
        const xPx = flat % width;
        const yPx = Math.floor(flat / width);
        interior.push({
          imageId,
          xPx,
          yPx,
          xNorm: xPx / (width - 1),
          yNorm: yPx / (height - 1),
          groundTruth: 'lit',
          subset: 'interior',
        });
      }
      for (const flat of pickedShaded) {
        const xPx = flat % width;
        const yPx = Math.floor(flat / width);
        interior.push({
          imageId,
          xPx,
          yPx,
          xNorm: xPx / (width - 1),
          yNorm: yPx / (height - 1),
          groundTruth: 'shaded',
          subset: 'interior',
        });
      }
    }
  }

  const edge: BenchmarkPointSample[] = [];
  if (edgeCandidates.length > 0 && edgePerImg > 0) {
    const pickedEdge = pickRandomIndices(edgeCandidates, edgePerImg, rng);
    for (const flat of pickedEdge) {
      const xPx = flat % width;
      const yPx = Math.floor(flat / width);
      edge.push({
        imageId,
        xPx,
        yPx,
        xNorm: xPx / (width - 1),
        yNorm: yPx / (height - 1),
        groundTruth: isShadow[flat] === 1 ? 'shaded' : 'lit',
        subset: 'edge',
      });
    }
  }

  return { interior, edge };
}

/**
 * Computes a complete `2x2` confusion matrix (`tp/fn/fp/tn` across all samples,
 * plus abstention-aware `accuracyNonAbstained` and per-class precision/recall/F1).
 */
export function computeConfusionMatrix(
  records: ReadonlyArray<{
    groundTruth: 'lit' | 'shaded';
    predicted: 'lit' | 'shaded';
    confidence: number;
  }>,
  abstentionThreshold = 0.5,
): ConfusionMatrix {
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  let abstained = 0;
  let evalCorrect = 0;

  for (const r of records) {
    const isAbstained = r.confidence < abstentionThreshold;
    if (isAbstained) {
      abstained++;
    } else if (r.groundTruth === r.predicted) {
      evalCorrect++;
    }

    if (r.groundTruth === 'lit' && r.predicted === 'lit') tp++;
    else if (r.groundTruth === 'lit' && r.predicted === 'shaded') fn++;
    else if (r.groundTruth === 'shaded' && r.predicted === 'lit') fp++;
    else tn++;
  }

  const total = records.length;
  const evaluated = total - abstained;
  const accuracyAll = total > 0 ? (tp + tn) / total : 0;
  const accuracyNonAbstained = evaluated > 0 ? evalCorrect / evaluated : 0;
  const precisionLit = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recallLit = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1Lit =
    precisionLit + recallLit > 0
      ? (2 * precisionLit * recallLit) / (precisionLit + recallLit)
      : 0;
  const precisionShaded = tn + fn > 0 ? tn / (tn + fn) : 0;
  const recallShaded = tn + fp > 0 ? tn / (tn + fp) : 0;
  const f1Shaded =
    precisionShaded + recallShaded > 0
      ? (2 * precisionShaded * recallShaded) / (precisionShaded + recallShaded)
      : 0;
  const balancedAccuracy = 0.5 * (recallLit + recallShaded);

  return {
    total,
    evaluated,
    abstained,
    abstentionRate: total > 0 ? abstained / total : 0,
    tp,
    fn,
    fp,
    tn,
    accuracyAll,
    accuracyNonAbstained,
    precisionLit,
    recallLit,
    f1Lit,
    precisionShaded,
    recallShaded,
    f1Shaded,
    balancedAccuracy,
  };
}

/** Evaluates any patch classifier (`classifyPatchPixels` or `classifyPatchGemini`) on sampled points. */
export async function evaluateClassifierOnSamples(
  classifierName: string,
  imagesById: ReadonlyMap<string, RgbImageData>,
  interiorSamples: readonly BenchmarkPointSample[],
  edgeSamples: readonly BenchmarkPointSample[],
  classifyFn: (
    image: RgbImageData,
    point: { xNorm: number; yNorm: number },
  ) => RawPixelClassification | Promise<RawPixelClassification>,
  abstentionThreshold = 0.5,
): Promise<BenchmarkEvalSummary> {
  const interiorRecords: Array<{
    groundTruth: 'lit' | 'shaded';
    predicted: 'lit' | 'shaded';
    confidence: number;
  }> = [];

  for (const sample of interiorSamples) {
    const img = imagesById.get(sample.imageId);
    if (!img) throw new Error(`Missing benchmark image "${sample.imageId}".`);
    const res = await classifyFn(img, { xNorm: sample.xNorm, yNorm: sample.yNorm });
    interiorRecords.push({
      groundTruth: sample.groundTruth,
      predicted: res.kind,
      confidence: res.confidence,
    });
  }

  let edgeAbstained = 0;
  for (const sample of edgeSamples) {
    const img = imagesById.get(sample.imageId);
    if (!img) throw new Error(`Missing benchmark image "${sample.imageId}".`);
    const res = await classifyFn(img, { xNorm: sample.xNorm, yNorm: sample.yNorm });
    if (res.confidence < abstentionThreshold) {
      edgeAbstained++;
    }
  }

  return {
    classifierName,
    interiorCount: interiorSamples.length,
    edgeCount: edgeSamples.length,
    interiorMatrix: computeConfusionMatrix(interiorRecords, abstentionThreshold),
    edgeAbstained,
    edgeAbstentionRate:
      edgeSamples.length > 0 ? edgeAbstained / edgeSamples.length : 0,
  };
}

export function formatBenchmarkMarkdown(summary: BenchmarkEvalSummary): string {
  const m = summary.interiorMatrix;
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  return [
    `### ${summary.classifierName}`,
    `- Interior samples: ${summary.interiorCount} (evaluated: ${m.evaluated}, abstained <0.5: ${m.abstained} [${pct(m.abstentionRate)}])`,
    `- Accuracy (all points): **${pct(m.accuracyAll)}** | Accuracy (non-abstained): **${pct(m.accuracyNonAbstained)}** | Balanced Accuracy: **${pct(m.balancedAccuracy)}**`,
    `- Edge/dappled subset (${summary.edgeCount} points): abstained \`confidence < 0.5\` on **${summary.edgeAbstained}/${summary.edgeCount} (${pct(summary.edgeAbstentionRate)})**`,
    '',
    '| Actual \\ Predicted | Lit | Shaded |',
    '|---|---|---|',
    `| **Lit** | TP = ${m.tp} | FN = ${m.fn} |`,
    `| **Shaded** | FP = ${m.fp} | TN = ${m.tn} |`,
    '',
    `- Lit Precision: ${pct(m.precisionLit)} · Recall: ${pct(m.recallLit)} · F1: ${pct(m.f1Lit)}`,
    `- Shaded Precision: ${pct(m.precisionShaded)} · Recall: ${pct(m.recallShaded)} · F1: ${pct(m.f1Shaded)}`,
  ].join('\n');
}
