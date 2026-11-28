import { downsampleRgb } from './imageDecode';
import type { NormalizedPoint, RgbImageData, SpotProposal } from './types';

const MAX_REID_DIM = 320;
const CONFIRM_THRESHOLD = 0.7;

type GrayImage = {
  width: number;
  height: number;
  gray: Float32Array;
  smooth: Float32Array;
  gradMag: Float32Array;
};

function toGrayImage(rgb: RgbImageData): GrayImage {
  const work = downsampleRgb(rgb, MAX_REID_DIM);
  const { width, height, data } = work;
  const n = width * height;
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    gray[i] = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
  }

  const smooth = new Float32Array(n);
  const gradMag = new Float32Array(n);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y2 = Math.min(height - 1, y + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - 1);
      const x2 = Math.min(width - 1, x + 1);
      smooth[y * width + x] =
        (gray[y0 * width + x0]! +
          2 * gray[y0 * width + x]! +
          gray[y0 * width + x2]! +
          2 * gray[y * width + x0]! +
          4 * gray[y * width + x]! +
          2 * gray[y * width + x2]! +
          gray[y2 * width + x0]! +
          2 * gray[y2 * width + x]! +
          gray[y2 * width + x2]!) /
        16;
      const gx = gray[y * width + x2]! - gray[y * width + x0]!;
      const gy = gray[y2 * width + x]! - gray[y0 * width + x]!;
      gradMag[y * width + x] = Math.hypot(gx, gy);
    }
  }

  return { width, height, gray, smooth, gradMag };
}

// Bresenham 16-pixel FAST circle offsets
const FAST_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, -3], [1, -3], [2, -2], [3, -1],
  [3, 0], [3, 1], [2, 2], [1, 3],
  [0, 3], [-1, 3], [-2, 2], [-3, 1],
  [-3, 0], [-3, -1], [-2, -2], [-1, -3],
];

// Deterministic 128 rotated-BRIEF test pairs inside radius 12 px
const BRIEF_PAIRS: ReadonlyArray<readonly [number, number, number, number]> = (() => {
  let state = 0x517cc1b7;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pairs: Array<[number, number, number, number]> = [];
  for (let i = 0; i < 128; i++) {
    const r1 = 2 + Math.floor(nextRand() * 10);
    const a1 = nextRand() * Math.PI * 2;
    const r2 = 2 + Math.floor(nextRand() * 10);
    const a2 = nextRand() * Math.PI * 2;
    pairs.push([
      Math.round(r1 * Math.cos(a1)),
      Math.round(r1 * Math.sin(a1)),
      Math.round(r2 * Math.cos(a2)),
      Math.round(r2 * Math.sin(a2)),
    ]);
  }
  return pairs;
})();

type Keypoint = {
  x: number;
  y: number;
  score: number;
  desc: [number, number, number, number];
};

function detectOrbKeypoints(img: GrayImage, maxFeatures = 220): Keypoint[] {
  const { width, height, smooth, gradMag } = img;
  const border = 16;
  if (width <= border * 2 + 4 || height <= border * 2 + 4) return [];

  const thresh = 14;
  const raw: Array<{ x: number; y: number; score: number }> = [];

  for (let y = border; y < height - border; y++) {
    for (let x = border; x < width - border; x++) {
      const c = smooth[y * width + x]!;
      const hi = c + thresh;
      const lo = c - thresh;

      // Quick reject on cardinal 4 points (0, 4, 8, 12)
      let hiCardinal = 0;
      let loCardinal = 0;
      for (const idx of [0, 4, 8, 12]) {
        const [dx, dy] = FAST_OFFSETS[idx]!;
        const v = smooth[(y + dy) * width + (x + dx)]!;
        if (v > hi) hiCardinal++;
        else if (v < lo) loCardinal++;
      }
      if (hiCardinal < 3 && loCardinal < 3) continue;

      let runHi = 0;
      let maxRunHi = 0;
      let runLo = 0;
      let maxRunLo = 0;
      let sumDiff = 0;
      for (let k = 0; k < 24; k++) {
        const [dx, dy] = FAST_OFFSETS[k & 15]!;
        const v = smooth[(y + dy) * width + (x + dx)]!;
        if (v > hi) {
          runHi++;
          if (runHi > maxRunHi) maxRunHi = runHi;
        } else {
          runHi = 0;
        }
        if (v < lo) {
          runLo++;
          if (runLo > maxRunLo) maxRunLo = runLo;
        } else {
          runLo = 0;
        }
        if (k < 16) sumDiff += Math.abs(v - c);
      }
      if (maxRunHi >= 9 || maxRunLo >= 9) {
        const score = sumDiff + 0.5 * gradMag[y * width + x]!;
        raw.push({ x, y, score });
      }
    }
  }

  // Sort by score descending & apply 6 px radius NMS
  raw.sort((a, b) => b.score - a.score);
  const kept: Array<{ x: number; y: number; score: number }> = [];
  for (const cand of raw) {
    let suppressed = false;
    for (const prev of kept) {
      if (Math.abs(cand.x - prev.x) <= 6 && Math.abs(cand.y - prev.y) <= 6) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(cand);
      if (kept.length >= maxFeatures) break;
    }
  }

  // Compute orientation + rotated 128-bit BRIEF descriptors
  const out: Keypoint[] = [];
  for (const kp of kept) {
    let m10 = 0;
    let m01 = 0;
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = -6; dx <= 6; dx++) {
        if (dx * dx + dy * dy > 36) continue;
        const v = smooth[(kp.y + dy) * width + (kp.x + dx)]!;
        m10 += dx * v;
        m01 += dy * v;
      }
    }
    const angle = Math.atan2(m01, m10);
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);

    let d0 = 0;
    let d1 = 0;
    let d2 = 0;
    let d3 = 0;
    for (let i = 0; i < 128; i++) {
      const [x1, y1, x2, y2] = BRIEF_PAIRS[i]!;
      const rx1 = Math.max(0, Math.min(width - 1, Math.round(kp.x + cosA * x1 - sinA * y1)));
      const ry1 = Math.max(0, Math.min(height - 1, Math.round(kp.y + sinA * x1 + cosA * y1)));
      const rx2 = Math.max(0, Math.min(width - 1, Math.round(kp.x + cosA * x2 - sinA * y2)));
      const ry2 = Math.max(0, Math.min(height - 1, Math.round(kp.y + sinA * x2 + cosA * y2)));

      if (smooth[ry1 * width + rx1]! < smooth[ry2 * width + rx2]!) {
        const word = i >>> 5;
        const bit = 1 << (i & 31);
        if (word === 0) d0 |= bit;
        else if (word === 1) d1 |= bit;
        else if (word === 2) d2 |= bit;
        else d3 |= bit;
      }
    }
    out.push({ x: kp.x, y: kp.y, score: kp.score, desc: [d0, d1, d2, d3] });
  }

  return out;
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0xff;
}

function hammingDistance128(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  return (
    popcount32(a[0] ^ b[0]) +
    popcount32(a[1] ^ b[1]) +
    popcount32(a[2] ^ b[2]) +
    popcount32(a[3] ^ b[3])
  );
}

type MatchPair = {
  rx: number;
  ry: number;
  tx: number;
  ty: number;
};

type SimilarityModel = {
  a: number;
  b: number;
  tx: number;
  ty: number;
  inliers: number;
};

function fitSimilarityRansac(matches: readonly MatchPair[]): SimilarityModel | null {
  if (matches.length < 4) return null;

  let state = 20261128;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let best: SimilarityModel | null = null;
  const maxIter = 200;
  const inlierThresh = 5.0;

  for (let iter = 0; iter < maxIter; iter++) {
    const i1 = Math.floor(nextRand() * matches.length);
    const i2 = Math.floor(nextRand() * matches.length);
    if (i1 === i2) continue;
    const m1 = matches[i1]!;
    const m2 = matches[i2]!;

    const dxR = m2.rx - m1.rx;
    const dyR = m2.ry - m1.ry;
    const denom = dxR * dxR + dyR * dyR;
    if (denom < 100) continue; // avoid tiny baseline

    const dxT = m2.tx - m1.tx;
    const dyT = m2.ty - m1.ty;

    const a = (dxR * dxT + dyR * dyT) / denom;
    const b = (dxR * dyT - dyR * dxT) / denom;
    const scale = Math.hypot(a, b);
    const angleDeg = Math.abs((Math.atan2(b, a) * 180) / Math.PI);
    if (scale < 0.65 || scale > 1.55 || angleDeg > 40) continue;

    const tx = m1.tx - (a * m1.rx - b * m1.ry);
    const ty = m1.ty - (b * m1.rx + a * m1.ry);

    let inliers = 0;
    for (const m of matches) {
      const px = a * m.rx - b * m.ry + tx;
      const py = b * m.rx + a * m.ry + ty;
      if (Math.hypot(px - m.tx, py - m.ty) <= inlierThresh) {
        inliers++;
      }
    }

    if (!best || inliers > best.inliers) {
      best = { a, b, tx, ty, inliers };
    }
  }

  return best && best.inliers >= 4 ? best : null;
}

function patchZnccAt(
  refImg: GrayImage,
  rx: number,
  ry: number,
  tgtImg: GrayImage,
  tx: number,
  ty: number,
  halfPatch: number,
): number {
  let sumR = 0;
  let sumT = 0;
  let sumGR = 0;
  let sumGT = 0;
  let count = 0;

  const rVals: number[] = [];
  const tVals: number[] = [];
  const grVals: number[] = [];
  const gtVals: number[] = [];

  for (let dy = -halfPatch; dy <= halfPatch; dy += 2) {
    const ryy = ry + dy;
    const tyy = ty + dy;
    if (ryy < 0 || ryy >= refImg.height || tyy < 0 || tyy >= tgtImg.height) continue;
    for (let dx = -halfPatch; dx <= halfPatch; dx += 2) {
      const rxx = rx + dx;
      const txx = tx + dx;
      if (rxx < 0 || rxx >= refImg.width || txx < 0 || txx >= tgtImg.width) continue;
      const rIdx = ryy * refImg.width + rxx;
      const tIdx = tyy * tgtImg.width + txx;
      const rv = refImg.gray[rIdx]!;
      const tv = tgtImg.gray[tIdx]!;
      const rgv = refImg.gradMag[rIdx]!;
      const tgv = tgtImg.gradMag[tIdx]!;
      rVals.push(rv);
      tVals.push(tv);
      grVals.push(rgv);
      gtVals.push(tgv);
      sumR += rv;
      sumT += tv;
      sumGR += rgv;
      sumGT += tgv;
      count++;
    }
  }

  if (count < 16) return -1;
  const meanR = sumR / count;
  const meanT = sumT / count;
  const meanGR = sumGR / count;
  const meanGT = sumGT / count;

  let num = 0;
  let denR = 0;
  let denT = 0;
  let numG = 0;
  let denGR = 0;
  let denGT = 0;

  for (let i = 0; i < count; i++) {
    const dr = rVals[i]! - meanR;
    const dt = tVals[i]! - meanT;
    num += dr * dt;
    denR += dr * dr;
    denT += dt * dt;

    const dgr = grVals[i]! - meanGR;
    const dgt = gtVals[i]! - meanGT;
    numG += dgr * dgt;
    denGR += dgr * dgr;
    denGT += dgt * dgt;
  }

  const znccGray =
    denR > 1e-3 && denT > 1e-3 ? num / Math.sqrt(denR * denT) : 0;
  const znccGrad =
    denGR > 1e-3 && denGT > 1e-3 ? numG / Math.sqrt(denGR * denGT) : 0;

  return 0.72 * znccGray + 0.28 * znccGrad;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Proposes the location of a spot tapped in `refImage` inside `targetImage` using
 * hybrid FAST+rBRIEF+RANSAC feature matching and illumination-invariant ZNCC refinement.
 * Sets `needsConfirmation = true` whenever confidence falls below `0.7`.
 */
export function reidentifySpot(
  refImage: RgbImageData,
  refPoint: NormalizedPoint,
  targetImage: RgbImageData,
  options: { targetPhotoId?: string } = {},
): SpotProposal {
  const targetPhotoId = options.targetPhotoId ?? 'target';
  const refGray = toGrayImage(refImage);
  const tgtGray = toGrayImage(targetImage);

  const rx = Math.round(clamp01(refPoint.xNorm) * (refGray.width - 1));
  const ry = Math.round(clamp01(refPoint.yNorm) * (refGray.height - 1));

  // Stage 1: FAST + rotated BRIEF + RANSAC similarity transform
  const refKps = detectOrbKeypoints(refGray);
  const tgtKps = detectOrbKeypoints(tgtGray);
  const matches: MatchPair[] = [];

  if (refKps.length >= 4 && tgtKps.length >= 4) {
    for (const rkp of refKps) {
      let bestDist = 129;
      let secondDist = 129;
      let bestTgt: Keypoint | undefined;
      for (const tkp of tgtKps) {
        const d = hammingDistance128(rkp.desc, tkp.desc);
        if (d < bestDist) {
          secondDist = bestDist;
          bestDist = d;
          bestTgt = tkp;
        } else if (d < secondDist) {
          secondDist = d;
        }
      }
      if (bestTgt && bestDist <= 38 && bestDist <= 0.78 * secondDist) {
        matches.push({ rx: rkp.x, ry: rkp.y, tx: bestTgt.x, ty: bestTgt.y });
      }
    }
  }

  const model = fitSimilarityRansac(matches);
  const useOrb = model !== null;
  const centerPropX = useOrb
    ? Math.round(model.a * rx - model.b * ry + model.tx)
    : Math.round(clamp01(refPoint.xNorm) * (tgtGray.width - 1));
  const centerPropY = useOrb
    ? Math.round(model.b * rx + model.a * ry + model.ty)
    : Math.round(clamp01(refPoint.yNorm) * (tgtGray.height - 1));

  // Stage 2: Coarse-to-fine illumination-invariant ZNCC verification
  const searchRadiusX = useOrb
    ? 22
    : Math.max(24, Math.round(tgtGray.width * 0.28));
  const searchRadiusY = useOrb
    ? 22
    : Math.max(24, Math.round(tgtGray.height * 0.28));
  const coarseStep = useOrb ? 2 : 3;
  const halfPatch = Math.max(8, Math.min(16, Math.round(Math.min(refGray.width, refGray.height) * 0.06)));

  const minX = Math.max(0, centerPropX - searchRadiusX);
  const maxX = Math.min(tgtGray.width - 1, centerPropX + searchRadiusX);
  const minY = Math.max(0, centerPropY - searchRadiusY);
  const maxY = Math.min(tgtGray.height - 1, centerPropY + searchRadiusY);

  const coarseCandidates: Array<{ x: number; y: number; score: number }> = [];
  let bestX = Math.max(0, Math.min(tgtGray.width - 1, centerPropX));
  let bestY = Math.max(0, Math.min(tgtGray.height - 1, centerPropY));
  let bestCoarse = -1;

  for (let ty = minY; ty <= maxY; ty += coarseStep) {
    for (let tx = minX; tx <= maxX; tx += coarseStep) {
      const s = patchZnccAt(refGray, rx, ry, tgtGray, tx, ty, halfPatch);
      coarseCandidates.push({ x: tx, y: ty, score: s });
      if (s > bestCoarse) {
        bestCoarse = s;
        bestX = tx;
        bestY = ty;
      }
    }
  }

  // Fine 1-px refinement around best coarse peak
  let bestScore = bestCoarse;
  const fineX0 = Math.max(0, bestX - coarseStep);
  const fineX1 = Math.min(tgtGray.width - 1, bestX + coarseStep);
  const fineY0 = Math.max(0, bestY - coarseStep);
  const fineY1 = Math.min(tgtGray.height - 1, bestY + coarseStep);

  for (let ty = fineY0; ty <= fineY1; ty++) {
    for (let tx = fineX0; tx <= fineX1; tx++) {
      const s = patchZnccAt(refGray, rx, ry, tgtGray, tx, ty, halfPatch);
      if (s > bestScore) {
        bestScore = s;
        bestX = tx;
        bestY = ty;
      }
    }
  }

  // Uniqueness margin outside a 10 px radius around best peak (penalizes repetitive/blank patches)
  let secondPeakOutside = -1;
  for (const c of coarseCandidates) {
    if (Math.hypot(c.x - bestX, c.y - bestY) >= 10 && c.score > secondPeakOutside) {
      secondPeakOutside = c.score;
    }
  }

  const znccNorm = clamp01((bestScore - 0.12) / 0.72);
  const margin = Math.max(0, bestScore - Math.max(0, secondPeakOutside));
  const uniqueness = clamp01(margin / 0.24);
  const inliers = model?.inliers ?? 0;
  const geomSupport = inliers >= 8 ? 1 : inliers >= 4 ? 0.82 : 0.48;

  let confidence = 0.48 * znccNorm + 0.30 * uniqueness + 0.22 * geomSupport;
  if (bestScore >= 0.9 && uniqueness >= 0.45 && (useOrb || Math.hypot(bestX - centerPropX, bestY - centerPropY) <= 4)) {
    confidence = Math.max(confidence, 0.88);
  }
  if (bestScore < 0.35 || margin < 0.04) {
    confidence = Math.min(confidence, 0.58);
  }
  confidence = Number(clamp01(confidence).toFixed(4));

  return {
    photoId: targetPhotoId,
    xNorm: tgtGray.width > 1 ? bestX / (tgtGray.width - 1) : 0.5,
    yNorm: tgtGray.height > 1 ? bestY / (tgtGray.height - 1) : 0.5,
    confidence,
    needsConfirmation: confidence < CONFIRM_THRESHOLD,
    method: useOrb ? 'orb+zncc' : 'zncc-fallback',
    inlierCount: inliers,
    znccScore: Number(bestScore.toFixed(4)),
  };
}

/** Batch spot re-identification across additional photos of the same spot. */
export function reidentifySpotBatch(
  refImage: RgbImageData,
  refPoint: NormalizedPoint,
  targets: ReadonlyArray<{ photoId: string; image: RgbImageData }>,
): SpotProposal[] {
  return targets.map((t) =>
    reidentifySpot(refImage, refPoint, t.image, { targetPhotoId: t.photoId }),
  );
}
