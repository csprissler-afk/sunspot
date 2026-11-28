import type { ExifFreeCropPayload, NormalizedPoint, RgbImageData } from './types';

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/** Downsamples an RGBA image via area/bilinear resampling to `maxDim` (keeping aspect ratio). */
export function downsampleRgb(image: RgbImageData, maxDim: number): RgbImageData {
  const { width, height, data } = image;
  const maxSide = Math.max(width, height);
  if (maxSide <= maxDim || width <= 0 || height <= 0) {
    return image;
  }

  const scale = maxDim / maxSide;
  const outW = Math.max(1, Math.round(width * scale));
  const outH = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(outW * outH * 4);

  const ratioX = width / outW;
  const ratioY = height / outH;

  for (let y = 0; y < outH; y++) {
    const srcY = Math.min(height - 1, (y + 0.5) * ratioY - 0.5);
    const y0 = Math.max(0, Math.floor(srcY));
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = Math.max(0, srcY - y0);

    for (let x = 0; x < outW; x++) {
      const srcX = Math.min(width - 1, (x + 0.5) * ratioX - 0.5);
      const x0 = Math.max(0, Math.floor(srcX));
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = Math.max(0, srcX - x0);

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;
      const dst = (y * outW + x) * 4;

      out[dst] = clampByte(
        data[i00]! * w00 + data[i10]! * w10 + data[i01]! * w01 + data[i11]! * w11,
      );
      out[dst + 1] = clampByte(
        data[i00 + 1]! * w00 +
          data[i10 + 1]! * w10 +
          data[i01 + 1]! * w01 +
          data[i11 + 1]! * w11,
      );
      out[dst + 2] = clampByte(
        data[i00 + 2]! * w00 +
          data[i10 + 2]! * w10 +
          data[i01 + 2]! * w01 +
          data[i11 + 2]! * w11,
      );
      out[dst + 3] = clampByte(
        data[i00 + 3]! * w00 +
          data[i10 + 3]! * w10 +
          data[i01 + 3]! * w01 +
          data[i11 + 3]! * w11,
      );
    }
  }

  return { width: outW, height: outH, data: out };
}

/** Decodes a browser image `Blob`, `File`, or preview URL into RGBA `RgbImageData` (respecting orientation). */
export async function decodeImageSource(
  source: Blob | File | string,
  maxDim = 1024,
): Promise<RgbImageData> {
  if (typeof document === 'undefined') {
    throw new Error('decodeImageSource requires a browser DOM/Canvas environment.');
  }

  let bitmap: ImageBitmap | undefined;
  let objectUrl: string | undefined;

  try {
    if (typeof createImageBitmap === 'function' && source instanceof Blob) {
      bitmap = await createImageBitmap(source);
    } else {
      const img = new Image();
      const srcUrl =
        typeof source === 'string'
          ? source
          : ((objectUrl = URL.createObjectURL(source)), objectUrl);
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Failed to decode image for analysis.'));
        img.src = srcUrl;
      });

      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
      const width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
      const height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable.');
      ctx.drawImage(img, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      return { width, height, data: imageData.data };
    }

    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(bitmap, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return { width, height, data: imageData.data };
  } finally {
    bitmap?.close();
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function makePngChunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.length);
  writeUint32BE(out, 0, payload.length);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(payload, 8);
  const crc = crc32(out, 4, 8 + payload.length);
  writeUint32BE(out, 8 + payload.length, crc);
  return out;
}

/**
 * Pure-TS lossless RGBA -> PNG encoder using uncompressed RFC 1951 deflate blocks.
 * Produces standard PNG bytes containing zero EXIF, GPS, XMP, or text metadata.
 */
export function encodeRgbaToPngBytes(image: RgbImageData): Uint8Array {
  const { width, height, data } = image;
  const rowStride = width * 4 + 1;
  const raw = new Uint8Array(height * rowStride);
  for (let y = 0; y < height; y++) {
    const dstRow = y * rowStride;
    raw[dstRow] = 0; // filter None
    const srcStart = y * width * 4;
    raw.set(data.subarray(srcStart, srcStart + width * 4), dstRow + 1);
  }

  const maxBlock = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const zlibPayload = new Uint8Array(2 + numBlocks * 5 + raw.length + 4);
  zlibPayload[0] = 0x78;
  zlibPayload[1] = 0x01;

  let zCursor = 2;
  let rawCursor = 0;
  for (let b = 0; b < numBlocks; b++) {
    const remaining = raw.length - rawCursor;
    const len = Math.min(maxBlock, remaining);
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    zlibPayload[zCursor++] = isFinal;
    zlibPayload[zCursor++] = len & 0xff;
    zlibPayload[zCursor++] = (len >>> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    zlibPayload[zCursor++] = nlen & 0xff;
    zlibPayload[zCursor++] = (nlen >>> 8) & 0xff;
    zlibPayload.set(raw.subarray(rawCursor, rawCursor + len), zCursor);
    zCursor += len;
    rawCursor += len;
  }
  writeUint32BE(zlibPayload, zCursor, adler32(raw));

  const ihdrPayload = new Uint8Array(13);
  writeUint32BE(ihdrPayload, 0, width);
  writeUint32BE(ihdrPayload, 4, height);
  ihdrPayload[8] = 8; // bit depth
  ihdrPayload[9] = 6; // RGBA
  ihdrPayload[10] = 0;
  ihdrPayload[11] = 0;
  ihdrPayload[12] = 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = makePngChunk('IHDR', ihdrPayload);
  const idat = makePngChunk('IDAT', zlibPayload);
  const iend = makePngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdr.length + idat.length + iend.length);
  let pos = 0;
  for (const part of [sig, ihdr, idat, iend]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function drawReticleOnCrop(
  crop: RgbImageData,
  centerX: number,
  centerY: number,
): void {
  const { width, height, data } = crop;
  const rInner = 11;
  const rOuter = 14;
  for (let y = Math.max(0, centerY - rOuter); y <= Math.min(height - 1, centerY + rOuter); y++) {
    for (let x = Math.max(0, centerX - rOuter); x <= Math.min(width - 1, centerX + rOuter); x++) {
      const dx = x - centerX;
      const dy = y - centerY;
      const dist = Math.hypot(dx, dy);
      // Leave small 4-gap crosshair breaks & keep inner 10 px completely unmodified.
      const onGap = Math.abs(dx) <= 1 || Math.abs(dy) <= 1;
      if (onGap) continue;
      if (dist >= rInner && dist <= rOuter) {
        const idx = (y * width + x) * 4;
        const isBorder = dist < rInner + 1.2 || dist > rOuter - 1.2;
        data[idx] = isBorder ? 0 : 230; // Okabe-Ito #E69F00 w/ #000000 border
        data[idx + 1] = isBorder ? 0 : 159;
        data[idx + 2] = 0;
        data[idx + 3] = 255;
      }
    }
  }
}

/**
 * Extracts a pixel-only crop around `center` and re-encodes strictly from raw RGBA pixels,
 * guaranteeing zero EXIF, GPS, device, or filename metadata survives.
 */
export async function extractExifFreeCrop(
  image: RgbImageData,
  center: NormalizedPoint,
  cropSizePx = 256,
  options: {
    markCenter?: boolean;
    preferredMimeType?: 'image/jpeg' | 'image/png';
    jpegQuality?: number;
  } = {},
): Promise<ExifFreeCropPayload> {
  const size = Math.max(64, Math.min(512, Math.round(cropSizePx)));
  const half = Math.floor(size / 2);
  const cxImg = Math.round(Math.max(0, Math.min(1, center.xNorm)) * (image.width - 1));
  const cyImg = Math.round(Math.max(0, Math.min(1, center.yNorm)) * (image.height - 1));

  const startX = cxImg - half;
  const startY = cyImg - half;
  const cropData = new Uint8ClampedArray(size * size * 4);

  for (let y = 0; y < size; y++) {
    const srcY = Math.max(0, Math.min(image.height - 1, startY + y));
    for (let x = 0; x < size; x++) {
      const srcX = Math.max(0, Math.min(image.width - 1, startX + x));
      const srcIdx = (srcY * image.width + srcX) * 4;
      const dstIdx = (y * size + x) * 4;
      cropData[dstIdx] = image.data[srcIdx]!;
      cropData[dstIdx + 1] = image.data[srcIdx + 1]!;
      cropData[dstIdx + 2] = image.data[srcIdx + 2]!;
      cropData[dstIdx + 3] = 255;
    }
  }

  const cropImg: RgbImageData = { width: size, height: size, data: cropData };
  if (options.markCenter !== false) {
    drawReticleOnCrop(cropImg, half, half);
  }

  // In real browsers, encode compact EXIF-free JPEG via <canvas> when requested;
  // fallback cleanly to pure-TS PNG encoder (works in Node, jsdom, and browsers).
  if (options.preferredMimeType === 'image/jpeg' && typeof document !== 'undefined') {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const imgData = new ImageData(new Uint8ClampedArray(cropData), size, size);
        ctx.putImageData(imgData, 0, 0);
        const blob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, 'image/jpeg', options.jpegQuality ?? 0.88),
        );
        if (blob) {
          const bytes = new Uint8Array(await blob.arrayBuffer());
          return {
            bytes,
            base64: bytesToBase64(bytes),
            mimeType: 'image/jpeg',
            width: size,
            height: size,
          };
        }
      }
    } catch {
      // Fall back to pure-TS PNG encoder below.
    }
  }

  const pngBytes = encodeRgbaToPngBytes(cropImg);
  return {
    bytes: pngBytes,
    base64: bytesToBase64(pngBytes),
    mimeType: 'image/png',
    width: size,
    height: size,
  };
}
