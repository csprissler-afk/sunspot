/**
 * Completely independent PNG chunk/CRC inspector, PNG decoder, JPEG decoder wrapper,
 * xorshift32 PRNG, eroded interior/edge SBU point sampler, and confusion matrix tally.
 *
 * Uses zero code from `/src/analysis` (`benchmark.ts`, `pngDecode.ts`, `sbuBenchmarkRunner.ts`).
 */
import { inflateSync } from 'node:zlib';

export type IndependentRgba = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

export type PngChunkInfo = {
  type: string;
  length: number;
  crcOk: boolean;
  data: Uint8Array;
};

export type IndependentSamplePoint = {
  imageId: string;
  xPx: number;
  yPx: number;
  xNorm: number;
  yNorm: number;
  groundTruth: 'lit' | 'shaded';
  subset: 'interior' | 'edge';
};

export type IndependentConfusionMetrics = {
  total: number;
  evaluated: number;
  abstained: number;
  abstentionRate: number;
  tp: number;
  fn: number;
  fp: number;
  tn: number;
  accuracyAll: number;
  accuracyNonAbstained: number;
  balancedAccuracy: number;
  precisionLit: number;
  recallLit: number;
  f1Lit: number;
  precisionShaded: number;
  recallShaded: number;
  f1Shaded: number;
};

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CRC32_LUT = (() => {
  const lut = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let b = 0; b < 8; b++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    lut[i] = c >>> 0;
  }
  return lut;
})();

export function independentCrc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC32_LUT[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32BE(bytes: Uint8Array, off: number): number {
  return (
    ((bytes[off]! << 24) |
      (bytes[off + 1]! << 16) |
      (bytes[off + 2]! << 8) |
      bytes[off + 3]!) >>>
    0
  );
}

export function inspectPngChunks(bytes: Uint8Array): PngChunkInfo[] {
  if (bytes.length < 8) {
    throw new Error(`PNG too short (${bytes.length} bytes).`);
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) {
      throw new Error(`Invalid PNG signature byte at index ${i}.`);
    }
  }

  const chunks: PngChunkInfo[] = [];
  let pos = 8;
  while (pos < bytes.length) {
    if (pos + 12 > bytes.length) {
      throw new Error(`Truncated PNG chunk header at offset ${pos}.`);
    }
    const length = readU32BE(bytes, pos);
    const type = String.fromCharCode(
      bytes[pos + 4]!,
      bytes[pos + 5]!,
      bytes[pos + 6]!,
      bytes[pos + 7]!,
    );
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Truncated PNG chunk "${type}" data.`);
    }
    const storedCrc = readU32BE(bytes, dataEnd);
    const computedCrc = independentCrc32(bytes, pos + 4, dataEnd);
    chunks.push({
      type,
      length,
      crcOk: storedCrc === computedCrc,
      data: bytes.subarray(dataStart, dataEnd),
    });
    pos = dataEnd + 4;
    if (type === 'IEND') break;
  }
  if (pos !== bytes.length) {
    throw new Error(`Unexpected ${bytes.length - pos} trailing bytes after IEND.`);
  }
  return chunks;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const da = Math.abs(p - a);
  const db = Math.abs(p - b);
  const dc = Math.abs(p - c);
  if (da <= db && da <= dc) return a;
  return db <= dc ? b : c;
}

export function independentDecodePng(bytes: Uint8Array): IndependentRgba {
  const chunks = inspectPngChunks(bytes);
  if (chunks.length < 3 || chunks[0]!.type !== 'IHDR' || chunks[chunks.length - 1]!.type !== 'IEND') {
    throw new Error('PNG must start with IHDR and end with IEND.');
  }
  for (const ch of chunks) {
    if (!ch.crcOk) {
      throw new Error(`PNG chunk "${ch.type}" failed CRC32 verification.`);
    }
  }

  const ihdr = chunks[0]!.data;
  if (ihdr.length !== 13) throw new Error('Invalid IHDR chunk length.');
  const width = readU32BE(ihdr, 0);
  const height = readU32BE(ihdr, 4);
  const bitDepth = ihdr[8]!;
  const colorType = ihdr[9]!;
  const compMethod = ihdr[10]!;
  const filterMethod = ihdr[11]!;
  const interlace = ihdr[12]!;

  if (compMethod !== 0 || filterMethod !== 0 || interlace !== 0) {
    throw new Error(`Unsupported PNG mode (comp=${compMethod}, filter=${filterMethod}, interlace=${interlace}).`);
  }

  let palette: Uint8Array | undefined;
  const idatParts: Uint8Array[] = [];
  for (const ch of chunks) {
    if (ch.type === 'PLTE') palette = ch.data;
    else if (ch.type === 'IDAT') idatParts.push(ch.data);
  }
  if (idatParts.length === 0) throw new Error('PNG has zero IDAT chunks.');

  const totalIdat = idatParts.reduce((s, p) => s + p.length, 0);
  const merged = new Uint8Array(totalIdat);
  let off = 0;
  for (const p of idatParts) {
    merged.set(p, off);
    off += p.length;
  }

  const raw = new Uint8Array(inflateSync(merged));
  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : -1;
  if (channels < 0) throw new Error(`Unsupported PNG colorType=${colorType}.`);

  const bppBits = channels * bitDepth;
  const rowBytes = Math.ceil((width * bppBits) / 8);
  const strideBytes = Math.max(1, Math.ceil(bppBits / 8));
  if (raw.length < height * (1 + rowBytes)) {
    throw new Error(`Decompressed PNG payload too short.`);
  }

  const pixels = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcStart = y * (1 + rowBytes);
    const filter = raw[srcStart]!;
    const dstStart = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const f = raw[srcStart + 1 + x]!;
      const left = x >= strideBytes ? pixels[dstStart + x - strideBytes]! : 0;
      const up = y > 0 ? pixels[dstStart - rowBytes + x]! : 0;
      const upLeft = y > 0 && x >= strideBytes ? pixels[dstStart - rowBytes + x - strideBytes]! : 0;
      let val = f;
      if (filter === 0) val = f;
      else if (filter === 1) val = (f + left) & 0xff;
      else if (filter === 2) val = (f + up) & 0xff;
      else if (filter === 3) val = (f + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (f + paeth(left, up, upLeft)) & 0xff;
      else throw new Error(`Unknown PNG scanline filter=${filter}.`);
      pixels[dstStart + x] = val;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`Independent decoder expects 8-bit or 16-bit PNGs (got ${bitDepth}).`);
  }
  const step = bitDepth === 16 ? 2 : 1;

  for (let y = 0; y < height; y++) {
    const rOff = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const i = rOff + x * channels * step;
      const o = (y * width + x) * 4;
      if (colorType === 0) {
        const g = pixels[i]!;
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = 255;
      } else if (colorType === 2) {
        rgba[o] = pixels[i]!;
        rgba[o + 1] = pixels[i + step]!;
        rgba[o + 2] = pixels[i + 2 * step]!;
        rgba[o + 3] = 255;
      } else if (colorType === 3) {
        const pIdx = pixels[i]! * 3;
        rgba[o] = palette?.[pIdx] ?? 0;
        rgba[o + 1] = palette?.[pIdx + 1] ?? 0;
        rgba[o + 2] = palette?.[pIdx + 2] ?? 0;
        rgba[o + 3] = 255;
      } else if (colorType === 4) {
        const g = pixels[i]!;
        rgba[o] = g;
        rgba[o + 1] = g;
        rgba[o + 2] = g;
        rgba[o + 3] = pixels[i + step]!;
      } else if (colorType === 6) {
        rgba[o] = pixels[i]!;
        rgba[o + 1] = pixels[i + step]!;
        rgba[o + 2] = pixels[i + 2 * step]!;
        rgba[o + 3] = pixels[i + 3 * step]!;
      }
    }
  }

  return { width, height, data: rgba };
}

/** Independent xorshift32 PRNG (different algorithm & seed from Mulberry32). */
export function createXorshift32(seed: number): () => number {
  let x = seed >>> 0;
  if (x === 0) x = 0x9e3779b9;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

/**
 * Independent eroded interior & boundary point sampler using direct local
 * neighborhood checks (no integral images).
 */
export function independentSampleSbuPoints(
  imageId: string,
  mask: IndependentRgba,
  options: {
    erosionPx?: number;
    borderMarginPx?: number;
    interiorPerClass?: number;
    edgeCount?: number;
    seed: number;
  },
): { interior: IndependentSamplePoint[]; edge: IndependentSamplePoint[] } {
  const erosionPx = options.erosionPx ?? 3;
  const margin = Math.max(erosionPx + 2, options.borderMarginPx ?? 10);
  const perClass = options.interiorPerClass ?? 2;
  const edgeTarget = options.edgeCount ?? 1;
  const rng = createXorshift32(options.seed);

  const { width, height, data } = mask;
  if (width <= margin * 2 + 2 || height <= margin * 2 + 2) {
    return { interior: [], edge: [] };
  }

  const bin = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    const avg = (data[p]! + data[p + 1]! + data[p + 2]!) / 3;
    bin[i] = avg >= 128 ? 1 : 0;
  }

  const litCands: number[] = [];
  const shadedCands: number[] = [];
  const edgeCands: number[] = [];

  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const centerVal = bin[y * width + x]!;
      let uniform = true;
      for (let dy = -erosionPx; dy <= erosionPx && uniform; dy++) {
        const row = (y + dy) * width;
        for (let dx = -erosionPx; dx <= erosionPx; dx++) {
          if (bin[row + x + dx] !== centerVal) {
            uniform = false;
            break;
          }
        }
      }
      const flat = y * width + x;
      if (uniform) {
        if (centerVal === 0) litCands.push(flat);
        else shadedCands.push(flat);
      } else {
        // Check 5x5 boundary transition (<= 2 px from edge)
        let ones = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const row = (y + dy) * width;
          for (let dx = -2; dx <= 2; dx++) {
            ones += bin[row + x + dx]!;
          }
        }
        if (ones >= 6 && ones <= 19) {
          edgeCands.push(flat);
        }
      }
    }
  }

  const drawDistinct = (pool: readonly number[], count: number): number[] => {
    if (pool.length < count) return [];
    const chosen: number[] = [];
    const used = new Set<number>();
    let tries = 0;
    while (chosen.length < count && tries < count * 30) {
      tries++;
      const idx = Math.floor(rng() * pool.length);
      if (!used.has(idx)) {
        used.add(idx);
        chosen.push(pool[idx]!);
      }
    }
    return chosen.length === count ? chosen : [];
  };

  const interior: IndependentSamplePoint[] = [];
  if (litCands.length >= 25 && shadedCands.length >= 25) {
    const pickedLit = drawDistinct(litCands, perClass);
    const pickedShaded = drawDistinct(shadedCands, perClass);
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

  const edge: IndependentSamplePoint[] = [];
  if (edgeCands.length > 0 && edgeTarget > 0) {
    const picked = drawDistinct(edgeCands, Math.min(edgeTarget, edgeCands.length));
    for (const flat of picked) {
      const xPx = flat % width;
      const yPx = Math.floor(flat / width);
      edge.push({
        imageId,
        xPx,
        yPx,
        xNorm: xPx / (width - 1),
        yNorm: yPx / (height - 1),
        groundTruth: bin[flat] === 1 ? 'shaded' : 'lit',
        subset: 'edge',
      });
    }
  }

  return { interior, edge };
}

export function independentTallyConfusion(
  rows: ReadonlyArray<{
    groundTruth: 'lit' | 'shaded';
    predicted: 'lit' | 'shaded';
    confidence: number;
  }>,
  abstentionThreshold = 0.5,
): IndependentConfusionMetrics {
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  let abstained = 0;
  let nonAbstainedCorrect = 0;

  for (const r of rows) {
    const isAbst = r.confidence < abstentionThreshold;
    if (isAbst) abstained++;
    else if (r.groundTruth === r.predicted) nonAbstainedCorrect++;

    if (r.groundTruth === 'lit' && r.predicted === 'lit') tp++;
    else if (r.groundTruth === 'lit' && r.predicted === 'shaded') fn++;
    else if (r.groundTruth === 'shaded' && r.predicted === 'lit') fp++;
    else tn++;
  }

  const total = rows.length;
  const evaluated = total - abstained;
  const accuracyAll = total > 0 ? (tp + tn) / total : 0;
  const accuracyNonAbstained = evaluated > 0 ? nonAbstainedCorrect / evaluated : 0;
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
    balancedAccuracy,
    precisionLit,
    recallLit,
    f1Lit,
    precisionShaded,
    recallShaded,
    f1Shaded,
  };
}
