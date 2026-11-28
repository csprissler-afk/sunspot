import exifr from 'exifr';
import type {
  ParsedImageMetadata,
  RawExifMetadata,
  SupportedContainerFormat,
} from './types';

export type ImageByteInput = File | Blob | ArrayBuffer | Uint8Array;

const HEIC_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
  'heim',
  'heis',
]);

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = '';
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

/** Sniff container format from leading magic bytes. */
export function sniffContainerFormat(bytes: Uint8Array): SupportedContainerFormat {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return 'jpeg';
  }
  if (bytes.length >= 16 && readAscii(bytes, 4, 4) === 'ftyp') {
    const boxLen =
      ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    const scanEnd = Math.min(bytes.length, Math.max(16, Math.min(boxLen, 64)));
    for (let offset = 8; offset + 4 <= scanEnd; offset += 4) {
      if (offset === 12) continue; // minor_version uint32
      const brand = readAscii(bytes, offset, 4);
      if (HEIC_BRANDS.has(brand)) return 'heic';
    }
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'png';
  }
  if (
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    return 'webp';
  }
  if (bytes.length >= 6) {
    const head = readAscii(bytes, 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  }
  return 'unknown';
}

function inferMimeFromFormat(format: SupportedContainerFormat, fileName: string): string {
  switch (format) {
    case 'jpeg':
      return 'image/jpeg';
    case 'heic':
      return fileName.toLowerCase().endsWith('.heif') ? 'image/heif' : 'image/heic';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    default:
      return 'application/octet-stream';
  }
}

function hasImageHint(fileName: string, mimeType: string): boolean {
  const lower = fileName.toLowerCase();
  if (
    mimeType.startsWith('image/') &&
    !mimeType.includes('svg')
  ) {
    return true;
  }
  return /\.(jpe?g|heic|heif|png|webp|gif)$/i.test(lower);
}

function hasJpegOrHeicHint(fileName: string, mimeType: string): 'jpeg' | 'heic' | undefined {
  const lower = fileName.toLowerCase();
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg' || /\.jpe?g$/i.test(lower)) {
    return 'jpeg';
  }
  if (
    mimeType === 'image/heic' ||
    mimeType === 'image/heif' ||
    /\.(heic|heif)$/i.test(lower)
  ) {
    return 'heic';
  }
  return undefined;
}

function decodeStringValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const cleaned = value.replace(/\0+$/g, '').trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (value instanceof Uint8Array) {
    // Handle EXIF UserComment 8-byte encoding prefix (e.g. "ASCII\0\0\0").
    let slice = value;
    if (value.length >= 8) {
      const prefix = readAscii(value, 0, 5);
      if (prefix === 'ASCII' || prefix === 'JIS\0\0') {
        slice = value.subarray(8);
      }
    }
    const decoded = new TextDecoder('utf-8', { fatal: false })
      .decode(slice)
      .replace(/\0+$/g, '')
      .trim();
    return decoded.length > 0 ? decoded : undefined;
  }
  return undefined;
}

function decodeExifDateString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const cleaned = value.replace(/\0+$/g, '').trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad2 = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}:${pad2(value.getMonth() + 1)}:${pad2(value.getDate())} ${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(value.getSeconds())}`;
  }
  return undefined;
}

function dmsToDecimal(dms: unknown, ref?: unknown): number | undefined {
  if (typeof dms === 'number' && Number.isFinite(dms)) {
    const sign = ref === 'S' || ref === 'W' ? -1 : 1;
    return sign * Math.abs(dms);
  }
  if (Array.isArray(dms) && dms.length >= 3) {
    const [d, m, s] = dms.map(Number);
    if (
      d === undefined ||
      m === undefined ||
      s === undefined ||
      !Number.isFinite(d) ||
      !Number.isFinite(m) ||
      !Number.isFinite(s)
    ) {
      return undefined;
    }
    const mag = Math.abs(d) + m / 60 + s / 3600;
    const sign = ref === 'S' || ref === 'W' || d < 0 ? -1 : 1;
    return sign * mag;
  }
  return undefined;
}

function normalizeGpsTimeStamp(value: unknown): [number, number, number] | string | undefined {
  if (Array.isArray(value) && value.length >= 3) {
    const h = Number(value[0]);
    const m = Number(value[1]);
    const s = Number(value[2]);
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      return [h, m, s];
    }
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(/\0+$/g, '').trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
}

function normalizeHeadingDeg(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const wrapped = ((value % 360) + 360) % 360;
  return wrapped;
}

function isValidCoordinates(lat?: number, lon?: number): boolean {
  if (lat === undefined || lon === undefined) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
  // Uninitialized GPS IFDs frequently write (0, 0).
  if (lat === 0 && lon === 0) return false;
  return true;
}

function hasJpegEoiMarker(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 24) return false;
  // Scan backward for EOI (0xFF 0xD9) anywhere after byte 20 so valid JPEGs with
  // trailing 0x00 padding, Motion Photo MP4 trailers, or vendor trailers still parse.
  for (let i = bytes.byteLength - 2; i >= 20; i--) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      return true;
    }
  }
  return false;
}

async function toUint8Array(input: ImageByteInput): Promise<{
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
}> {
  if (input instanceof Uint8Array) {
    return { bytes: input, fileName: 'photo.jpg', mimeType: '' };
  }
  if (input instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(input), fileName: 'photo.jpg', mimeType: '' };
  }
  const buf = await input.arrayBuffer();
  const maybeFile = input as { name?: string; type?: string };
  return {
    bytes: new Uint8Array(buf),
    fileName: maybeFile.name ?? 'photo.jpg',
    mimeType: maybeFile.type ?? '',
  };
}

/**
 * Parse JPEG/HEIC/image metadata strictly on-device using `exifr`.
 * Never reads or alters machine timezone (`reviveValues: false`).
 */
export async function parseImageMetadata(
  input: ImageByteInput,
  metaOverride?: { fileName?: string; mimeType?: string },
): Promise<ParsedImageMetadata> {
  const loaded = await toUint8Array(input);
  const fileName = metaOverride?.fileName ?? loaded.fileName;
  const bytes = loaded.bytes;
  const sniffed = sniffContainerFormat(bytes);
  const mimeType =
    metaOverride?.mimeType ||
    loaded.mimeType ||
    inferMimeFromFormat(sniffed, fileName);

  const hinted = hasJpegOrHeicHint(fileName, mimeType);
  const imageHint = hasImageHint(fileName, mimeType);

  if (!imageHint && sniffed === 'unknown') {
    return {
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      format: 'unknown',
      isCorrupt: false,
      isUnsupported: true,
      raw: {},
    };
  }

  // Empty or truncated image file.
  if (bytes.byteLength < 16) {
    return {
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      format: sniffed,
      isCorrupt: true,
      isUnsupported: false,
      raw: {},
    };
  }

  if (hinted && sniffed !== hinted) {
    return {
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      format: sniffed,
      isCorrupt: true,
      isUnsupported: false,
      raw: {},
    };
  }

  if (sniffed === 'jpeg') {
    if (!hasJpegEoiMarker(bytes)) {
      return {
        fileName,
        mimeType,
        sizeBytes: bytes.byteLength,
        format: 'jpeg',
        isCorrupt: true,
        isUnsupported: false,
        raw: {},
      };
    }
  }

  if (sniffed === 'unknown') {
    return {
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      format: 'unknown',
      isCorrupt: imageHint,
      isUnsupported: !imageHint,
      raw: {},
    };
  }

  let parsed: Record<string, unknown> | undefined;
  let gpsResult: { latitude?: number; longitude?: number } | undefined;

  try {
    parsed = await exifr.parse(bytes, {
      tiff: true,
      ifd0: {},
      exif: true,
      gps: true,
      xmp: true,
      reviveValues: false,
      translateKeys: true,
      translateValues: false,
      userComment: true,
    });
  } catch {
    return {
      fileName,
      mimeType,
      sizeBytes: bytes.byteLength,
      format: sniffed,
      isCorrupt: true,
      isUnsupported: false,
      raw: {},
    };
  }

  try {
    gpsResult = await exifr.gps(bytes);
  } catch {
    gpsResult = undefined;
  }

  const tags = parsed ?? {};
  const fallbackLat = dmsToDecimal(tags.GPSLatitude, tags.GPSLatitudeRef);
  const fallbackLon = dmsToDecimal(tags.GPSLongitude, tags.GPSLongitudeRef);
  const candidateLat =
    typeof gpsResult?.latitude === 'number' && Number.isFinite(gpsResult.latitude)
      ? gpsResult.latitude
      : fallbackLat;
  const candidateLon =
    typeof gpsResult?.longitude === 'number' && Number.isFinite(gpsResult.longitude)
      ? gpsResult.longitude
      : fallbackLon;

  const coordsValid = isValidCoordinates(candidateLat, candidateLon);

  const raw: RawExifMetadata = {
    dateTimeOriginal: decodeExifDateString(tags.DateTimeOriginal),
    offsetTimeOriginal: decodeStringValue(tags.OffsetTimeOriginal),
    dateTimeDigitized: decodeExifDateString(tags.DateTimeDigitized),
    offsetTimeDigitized: decodeStringValue(tags.OffsetTimeDigitized),
    createDate: decodeExifDateString(tags.CreateDate),
    subSecTimeOriginal: decodeStringValue(tags.SubSecTimeOriginal),
    gpsDateStamp: decodeStringValue(tags.GPSDateStamp),
    gpsTimeStamp: normalizeGpsTimeStamp(tags.GPSTimeStamp),
    lat: coordsValid ? candidateLat : undefined,
    lon: coordsValid ? candidateLon : undefined,
    headingDeg: normalizeHeadingDeg(tags.GPSImgDirection),
    headingRef: decodeStringValue(tags.GPSImgDirectionRef),
    make: decodeStringValue(tags.Make),
    model: decodeStringValue(tags.Model),
    software: decodeStringValue(tags.Software),
    userComment: decodeStringValue(tags.UserComment),
    width: typeof tags.ExifImageWidth === 'number' ? tags.ExifImageWidth : undefined,
    height: typeof tags.ExifImageHeight === 'number' ? tags.ExifImageHeight : undefined,
  };

  let thumbnailBytes: Uint8Array | undefined;
  if (sniffed === 'heic') {
    try {
      const thumb = await exifr.thumbnail(bytes);
      if (thumb && thumb.byteLength > 0) {
        thumbnailBytes = thumb instanceof Uint8Array ? thumb : new Uint8Array(thumb);
      }
    } catch {
      thumbnailBytes = undefined;
    }
  }

  return {
    fileName,
    mimeType,
    sizeBytes: bytes.byteLength,
    format: sniffed,
    isCorrupt: false,
    isUnsupported: false,
    raw,
    thumbnailBytes,
  };
}
