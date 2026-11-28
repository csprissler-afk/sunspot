import { inflateSync } from 'node:zlib';
import type { RgbImageData } from './types';

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function channelsForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Palette index
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }
}

/**
 * Pure-TS + `node:zlib` PNG decoder (zero native bindings).
 * Supports non-interlaced PNGs with bit depth 1/2/4/8/16 and color types 0, 2, 3, 4, 6.
 */
export function decodePngNode(bytes: Uint8Array): RgbImageData {
  if (bytes.length < 33) {
    throw new Error('PNG buffer too small.');
  }
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new Error('Invalid PNG signature.');
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  const idatChunks: Uint8Array[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readUint32BE(bytes, offset);
    const chunkType = readAscii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Truncated PNG chunk "${chunkType}".`);
    }

    if (chunkType === 'IHDR') {
      width = readUint32BE(bytes, dataStart);
      height = readUint32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filterMethod = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`Unsupported PNG compression/filter method.`);
      }
      if (interlace !== 0) {
        throw new Error('Interlaced Adam7 PNG is not supported by minimal Node decoder.');
      }
    } else if (chunkType === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (chunkType === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('Missing IHDR or IDAT data in PNG.');
  }

  const totalIdatLen = idatChunks.reduce((sum, c) => sum + c.length, 0);
  const compressed = new Uint8Array(totalIdatLen);
  let cursor = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, cursor);
    cursor += chunk.length;
  }

  const raw = new Uint8Array(inflateSync(compressed));
  const channels = channelsForColorType(colorType);
  const bitsPerPixel = channels * bitDepth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const bppFilter = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const expectedLen = height * (1 + rowBytes);
  if (raw.length < expectedLen) {
    throw new Error(`Inflated PNG payload too short (${raw.length} < ${expectedLen}).`);
  }

  const recon = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const srcRow = y * (1 + rowBytes);
    const dstRow = y * rowBytes;
    const filterType = raw[srcRow]!;
    for (let x = 0; x < rowBytes; x++) {
      const filt = raw[srcRow + 1 + x]!;
      const a = x >= bppFilter ? recon[dstRow + x - bppFilter]! : 0;
      const b = y > 0 ? recon[dstRow - rowBytes + x]! : 0;
      const c = y > 0 && x >= bppFilter ? recon[dstRow - rowBytes + x - bppFilter]! : 0;

      let val = filt;
      switch (filterType) {
        case 0:
          val = filt;
          break;
        case 1:
          val = (filt + a) & 0xff;
          break;
        case 2:
          val = (filt + b) & 0xff;
          break;
        case 3:
          val = (filt + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          val = (filt + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
      }
      recon[dstRow + x] = val;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);

  if (bitDepth < 8) {
    const mask = (1 << bitDepth) - 1;
    const scale = colorType === 3 ? 1 : Math.round(255 / mask);
    for (let y = 0; y < height; y++) {
      const rowOffset = y * rowBytes;
      for (let x = 0; x < width; x++) {
        const bitIndex = x * bitDepth;
        const byteVal = recon[rowOffset + (bitIndex >> 3)]!;
        const shift = 8 - bitDepth - (bitIndex & 7);
        const sample = (byteVal >> shift) & mask;
        const outIdx = (y * width + x) * 4;
        if (colorType === 3 && palette) {
          const pIdx = sample * 3;
          rgba[outIdx] = palette[pIdx] ?? 0;
          rgba[outIdx + 1] = palette[pIdx + 1] ?? 0;
          rgba[outIdx + 2] = palette[pIdx + 2] ?? 0;
          rgba[outIdx + 3] = 255;
        } else {
          const v = sample * scale;
          rgba[outIdx] = v;
          rgba[outIdx + 1] = v;
          rgba[outIdx + 2] = v;
          rgba[outIdx + 3] = 255;
        }
      }
    }
    return { width, height, data: rgba };
  }

  const byteStep = bitDepth === 16 ? 2 : 1;
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const inIdx = rowOffset + x * channels * byteStep;
      const outIdx = (y * width + x) * 4;
      if (colorType === 0) {
        const g = recon[inIdx]!;
        rgba[outIdx] = g;
        rgba[outIdx + 1] = g;
        rgba[outIdx + 2] = g;
        rgba[outIdx + 3] = 255;
      } else if (colorType === 2) {
        rgba[outIdx] = recon[inIdx]!;
        rgba[outIdx + 1] = recon[inIdx + byteStep]!;
        rgba[outIdx + 2] = recon[inIdx + 2 * byteStep]!;
        rgba[outIdx + 3] = 255;
      } else if (colorType === 3) {
        const idx = recon[inIdx]! * 3;
        rgba[outIdx] = palette?.[idx] ?? 0;
        rgba[outIdx + 1] = palette?.[idx + 1] ?? 0;
        rgba[outIdx + 2] = palette?.[idx + 2] ?? 0;
        rgba[outIdx + 3] = 255;
      } else if (colorType === 4) {
        const g = recon[inIdx]!;
        rgba[outIdx] = g;
        rgba[outIdx + 1] = g;
        rgba[outIdx + 2] = g;
        rgba[outIdx + 3] = recon[inIdx + byteStep]!;
      } else if (colorType === 6) {
        rgba[outIdx] = recon[inIdx]!;
        rgba[outIdx + 1] = recon[inIdx + byteStep]!;
        rgba[outIdx + 2] = recon[inIdx + 2 * byteStep]!;
        rgba[outIdx + 3] = recon[inIdx + 3 * byteStep]!;
      }
    }
  }

  return { width, height, data: rgba };
}
