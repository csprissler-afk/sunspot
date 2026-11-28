/**
 * Independent raw binary JPEG/HEIC/TIFF/EXIF parser & generator + independent
 * Haversine, circular heading, and UTC conversion helpers.
 *
 * Uses zero code from `/src/intake` and zero `exifr` calls.
 */

export type IndependentRawTags = {
  container: 'jpeg' | 'heic' | 'png' | 'unknown';
  byteOrder?: 'II' | 'MM';
  hasTiff: boolean;
  make?: string;
  model?: string;
  software?: string;
  userComment?: string;
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  dateTimeDigitized?: string;
  offsetTimeDigitized?: string;
  subSecTimeOriginal?: string;
  gpsDateStamp?: string;
  gpsTimeStamp?: [number, number, number];
  lat?: number;
  lon?: number;
  headingDeg?: number;
  headingRef?: string;
};

function readU16(bytes: Uint8Array, off: number, le: boolean): number {
  return le
    ? (bytes[off]! | (bytes[off + 1]! << 8)) >>> 0
    : ((bytes[off]! << 8) | bytes[off + 1]!) >>> 0;
}

function readU32(bytes: Uint8Array, off: number, le: boolean): number {
  return le
    ? (bytes[off]! |
        (bytes[off + 1]! << 8) |
        (bytes[off + 2]! << 16) |
        (bytes[off + 3]! << 24)) >>>
        0
    : ((bytes[off]! << 24) |
        (bytes[off + 1]! << 16) |
        (bytes[off + 2]! << 8) |
        bytes[off + 3]!) >>>
        0;
}

function ascii(bytes: Uint8Array, start: number, len: number): string {
  let s = '';
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) {
    s += String.fromCharCode(bytes[i]!);
  }
  return s;
}

function extractTiffFromJpeg(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let pos = 2;
  while (pos + 4 <= bytes.length) {
    if (bytes[pos] !== 0xff) break;
    const marker = bytes[pos + 1]!;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    const segLen = readU16(bytes, pos + 2, false);
    if (segLen < 2 || pos + 2 + segLen > bytes.length) break;
    if (marker === 0xe1 && segLen >= 8 && ascii(bytes, pos + 4, 6) === 'Exif\0\0') {
      return bytes.subarray(pos + 10, pos + 2 + segLen);
    }
    pos += 2 + segLen;
  }
  return undefined;
}

function findBoxes(
  bytes: Uint8Array,
  start: number,
  end: number,
): { type: string; start: number; end: number; headerSize: number }[] {
  const out: { type: string; start: number; end: number; headerSize: number }[] = [];
  let p = start;
  while (p + 8 <= end) {
    const size = readU32(bytes, p, false);
    const type = ascii(bytes, p + 4, 4);
    if (size < 8 || p + size > end) break;
    out.push({ type, start: p, end: p + size, headerSize: 8 });
    p += size;
  }
  return out;
}

function extractTiffFromHeic(bytes: Uint8Array): Uint8Array | undefined {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== 'ftyp') return undefined;
  const top = findBoxes(bytes, 0, bytes.length);
  const meta = top.find((b) => b.type === 'meta');
  if (!meta) return undefined;

  const metaChildren = findBoxes(bytes, meta.start + 12, meta.end);
  const iinf = metaChildren.find((b) => b.type === 'iinf');
  const iloc = metaChildren.find((b) => b.type === 'iloc');
  if (!iinf || !iloc) return undefined;

  const iinfVersion = bytes[iinf.start + 8]!;
  let cursor = iinf.start + 12;
  const entryCount = iinfVersion === 0 ? readU16(bytes, cursor, false) : readU32(bytes, cursor, false);
  cursor += iinfVersion === 0 ? 2 : 4;

  let exifItemId: number | undefined;
  const infeBoxes = findBoxes(bytes, cursor, iinf.end);
  for (let i = 0; i < Math.min(entryCount, infeBoxes.length); i++) {
    const infe = infeBoxes[i]!;
    if (infe.type !== 'infe') continue;
    const ver = bytes[infe.start + 8]!;
    const id = ver >= 3 ? readU32(bytes, infe.start + 12, false) : readU16(bytes, infe.start + 12, false);
    const typeOff = ver >= 3 ? infe.start + 18 : infe.start + 16;
    const itemType = ascii(bytes, typeOff, 4);
    if (itemType === 'Exif') {
      exifItemId = id;
      break;
    }
  }
  if (exifItemId === undefined) return undefined;

  const ilocVer = bytes[iloc.start + 8]!;
  let p = iloc.start + 12;
  const sizeByte1 = bytes[p++]!;
  const sizeByte2 = bytes[p++]!;
  const offsetSize = (sizeByte1 >> 4) & 0xf;
  const lengthSize = sizeByte1 & 0xf;
  const baseOffsetSize = (sizeByte2 >> 4) & 0xf;
  const indexSize = ilocVer === 1 || ilocVer === 2 ? sizeByte2 & 0xf : 0;

  const readSized = (sz: number): number => {
    let val = 0;
    for (let i = 0; i < sz; i++) {
      val = val * 256 + bytes[p++]!;
    }
    return val;
  };

  const itemCount = ilocVer < 2 ? readU16(bytes, p, false) : readU32(bytes, p, false);
  p += ilocVer < 2 ? 2 : 4;

  for (let i = 0; i < itemCount; i++) {
    const itemId = ilocVer < 2 ? readU16(bytes, p, false) : readU32(bytes, p, false);
    p += ilocVer < 2 ? 2 : 4;
    if (ilocVer === 1 || ilocVer === 2) p += 2;
    p += 2;
    const baseOffset = readSized(baseOffsetSize);
    const extentCount = readU16(bytes, p, false);
    p += 2;
    for (let e = 0; e < extentCount; e++) {
      if (indexSize > 0) p += indexSize;
      const extentOffset = readSized(offsetSize);
      const extentLength = readSized(lengthSize);
      if (itemId === exifItemId && extentLength >= 10) {
        const absStart = baseOffset + extentOffset;
        const itemBytes = bytes.subarray(absStart, absStart + extentLength);
        const tiffHeaderRel = readU32(itemBytes, 0, false);
        const tiffCandidate = itemBytes.subarray(4 + tiffHeaderRel);
        if (
          tiffCandidate.length >= 8 &&
          ((tiffCandidate[0] === 0x49 && tiffCandidate[1] === 0x49) ||
            (tiffCandidate[0] === 0x4d && tiffCandidate[1] === 0x4d))
        ) {
          return tiffCandidate;
        }
        if (ascii(itemBytes, 4, 6) === 'Exif\0\0') {
          return itemBytes.subarray(10);
        }
      }
    }
  }
  return undefined;
}

type IfdMap = Map<number, { type: number; count: number; data: Uint8Array }>;

function parseIfd(tiff: Uint8Array, offset: number, le: boolean): IfdMap {
  const map: IfdMap = new Map();
  if (offset + 2 > tiff.length) return map;
  const count = readU16(tiff, offset, le);
  const typeSizes: Record<number, number> = {
    1: 1,
    2: 1,
    3: 2,
    4: 4,
    5: 8,
    7: 1,
    9: 4,
    10: 8,
  };
  for (let i = 0; i < count; i++) {
    const entryOff = offset + 2 + i * 12;
    if (entryOff + 12 > tiff.length) break;
    const tag = readU16(tiff, entryOff, le);
    const type = readU16(tiff, entryOff + 2, le);
    const num = readU32(tiff, entryOff + 4, le);
    const unitSize = typeSizes[type] ?? 1;
    const totalBytes = num * unitSize;
    let slice: Uint8Array;
    if (totalBytes <= 4) {
      slice = tiff.subarray(entryOff + 8, entryOff + 8 + totalBytes);
    } else {
      const valOff = readU32(tiff, entryOff + 8, le);
      if (valOff + totalBytes > tiff.length) continue;
      slice = tiff.subarray(valOff, valOff + totalBytes);
    }
    map.set(tag, { type, count: num, data: slice });
  }
  return map;
}

function readTagAscii(ifd: IfdMap, tag: number): string | undefined {
  const entry = ifd.get(tag);
  if (!entry) return undefined;
  return ascii(entry.data, 0, entry.data.length).replace(/\0+$/g, '').trim() || undefined;
}

function readTagRationals(ifd: IfdMap, tag: number, le: boolean): number[] | undefined {
  const entry = ifd.get(tag);
  if (!entry || entry.data.length < 8) return undefined;
  const out: number[] = [];
  for (let i = 0; i + 8 <= entry.data.length; i += 8) {
    const num = readU32(entry.data, i, le);
    const den = readU32(entry.data, i + 4, le);
    out.push(den === 0 ? 0 : num / den);
  }
  return out;
}

function readTagU32(ifd: IfdMap, tag: number, le: boolean): number | undefined {
  const entry = ifd.get(tag);
  if (!entry) return undefined;
  if (entry.type === 3 && entry.data.length >= 2) return readU16(entry.data, 0, le);
  if (entry.data.length >= 4) return readU32(entry.data, 0, le);
  return undefined;
}

/**
 * Independent raw binary metadata inspector (no `exifr`, no `/src/intake`).
 */
export function inspectRawImageBinary(bytes: Uint8Array): IndependentRawTags {
  let container: IndependentRawTags['container'] = 'unknown';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    container = 'jpeg';
  } else if (bytes.length >= 16 && ascii(bytes, 4, 4) === 'ftyp') {
    container = 'heic';
  } else if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    container = 'png';
  }

  const tiff =
    container === 'jpeg'
      ? extractTiffFromJpeg(bytes)
      : container === 'heic'
        ? extractTiffFromHeic(bytes)
        : undefined;

  if (!tiff || tiff.length < 8) {
    return { container, hasTiff: false };
  }

  const orderStr = ascii(tiff, 0, 2);
  if (orderStr !== 'II' && orderStr !== 'MM') {
    return { container, hasTiff: false };
  }
  const le = orderStr === 'II';
  if (readU16(tiff, 2, le) !== 42) {
    return { container, hasTiff: false };
  }

  const ifd0Off = readU32(tiff, 4, le);
  const ifd0 = parseIfd(tiff, ifd0Off, le);
  const exifPtr = readTagU32(ifd0, 0x8769, le);
  const gpsPtr = readTagU32(ifd0, 0x8825, le);
  const exifIfd = exifPtr !== undefined ? parseIfd(tiff, exifPtr, le) : new Map();
  const gpsIfd = gpsPtr !== undefined ? parseIfd(tiff, gpsPtr, le) : new Map();

  const latRef = readTagAscii(gpsIfd, 0x0001);
  const latDms = readTagRationals(gpsIfd, 0x0002, le);
  const lonRef = readTagAscii(gpsIfd, 0x0003);
  const lonDms = readTagRationals(gpsIfd, 0x0004, le);
  const gpsTime = readTagRationals(gpsIfd, 0x0007, le);
  const headingRef = readTagAscii(gpsIfd, 0x0010);
  const headingRat = readTagRationals(gpsIfd, 0x0011, le);

  const dmsToDec = (dms?: number[], ref?: string): number | undefined => {
    if (!dms || dms.length < 3) return undefined;
    const dec = dms[0]! + dms[1]! / 60 + dms[2]! / 3600;
    return ref === 'S' || ref === 'W' ? -dec : dec;
  };

  let userComment: string | undefined;
  const ucEntry = exifIfd.get(0x9286);
  if (ucEntry) {
    const rawStr = ascii(ucEntry.data, 0, ucEntry.data.length);
    userComment = rawStr.startsWith('ASCII\0\0\0')
      ? rawStr.slice(8).replace(/\0+$/g, '').trim()
      : rawStr.replace(/\0+$/g, '').trim();
  }

  return {
    container,
    byteOrder: orderStr,
    hasTiff: true,
    make: readTagAscii(ifd0, 0x010f),
    model: readTagAscii(ifd0, 0x0110),
    software: readTagAscii(ifd0, 0x0131),
    userComment,
    dateTimeOriginal: readTagAscii(exifIfd, 0x9003),
    offsetTimeOriginal: readTagAscii(exifIfd, 0x9011),
    dateTimeDigitized: readTagAscii(exifIfd, 0x9004),
    offsetTimeDigitized: readTagAscii(exifIfd, 0x9012),
    subSecTimeOriginal: readTagAscii(exifIfd, 0x9291),
    gpsDateStamp: readTagAscii(gpsIfd, 0x001d),
    gpsTimeStamp:
      gpsTime && gpsTime.length >= 3
        ? [gpsTime[0]!, gpsTime[1]!, gpsTime[2]!]
        : undefined,
    lat: dmsToDec(latDms, latRef),
    lon: dmsToDec(lonDms, lonRef),
    headingDeg: headingRat ? ((headingRat[0]! % 360) + 360) % 360 : undefined,
    headingRef,
  };
}

// --- Fresh independent binary JPEG / HEIC builder (supports both 'II' and 'MM' TIFF!) ---

export type BuildExifSpec = {
  byteOrder?: 'II' | 'MM';
  make?: string;
  model?: string;
  software?: string;
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  dateTimeDigitized?: string;
  offsetTimeDigitized?: string;
  subSecTimeOriginal?: string;
  gpsDateStamp?: string;
  gpsTimeStamp?: [number, number, number];
  lat?: number;
  lon?: number;
  headingDeg?: number;
  headingRef?: 'T' | 'M';
};

type TiffEntrySpec = {
  tag: number;
  type: number;
  count: number;
  inlineOrPayload: Uint8Array;
};

function encodeAscii(str: string): Uint8Array {
  const out = new Uint8Array(str.length + 1);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  out[str.length] = 0;
  return out;
}

function encodeRationals(vals: [number, number][], le: boolean): Uint8Array {
  const buf = new Uint8Array(vals.length * 8);
  const dv = new DataView(buf.buffer);
  vals.forEach(([num, den], idx) => {
    dv.setUint32(idx * 8, num >>> 0, le);
    dv.setUint32(idx * 8 + 4, den >>> 0, le);
  });
  return buf;
}

function toDmsRationals(deg: number): [number, number][] {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const mFull = (abs - d) * 60;
  const m = Math.floor(mFull);
  const s = Math.round((mFull - m) * 60 * 1000);
  return [
    [d, 1],
    [m, 1],
    [s, 1000],
  ];
}

function buildTiffBytes(spec: BuildExifSpec): Uint8Array {
  const le = (spec.byteOrder ?? 'II') === 'II';
  const ifd0: TiffEntrySpec[] = [];
  const exifIfd: TiffEntrySpec[] = [];
  const gpsIfd: TiffEntrySpec[] = [];

  const pushAscii = (list: TiffEntrySpec[], tag: number, val?: string) => {
    if (val === undefined) return;
    const payload = encodeAscii(val);
    list.push({ tag, type: 2, count: payload.length, inlineOrPayload: payload });
  };

  pushAscii(ifd0, 0x010f, spec.make);
  pushAscii(ifd0, 0x0110, spec.model);
  pushAscii(ifd0, 0x0131, spec.software);

  pushAscii(exifIfd, 0x9003, spec.dateTimeOriginal);
  pushAscii(exifIfd, 0x9004, spec.dateTimeDigitized);
  pushAscii(exifIfd, 0x9011, spec.offsetTimeOriginal);
  pushAscii(exifIfd, 0x9012, spec.offsetTimeDigitized);
  pushAscii(exifIfd, 0x9291, spec.subSecTimeOriginal);

  if (spec.lat !== undefined && spec.lon !== undefined) {
    pushAscii(gpsIfd, 0x0001, spec.lat < 0 ? 'S' : 'N');
    gpsIfd.push({
      tag: 0x0002,
      type: 5,
      count: 3,
      inlineOrPayload: encodeRationals(toDmsRationals(spec.lat), le),
    });
    pushAscii(gpsIfd, 0x0003, spec.lon < 0 ? 'W' : 'E');
    gpsIfd.push({
      tag: 0x0004,
      type: 5,
      count: 3,
      inlineOrPayload: encodeRationals(toDmsRationals(spec.lon), le),
    });
  }
  if (spec.gpsTimeStamp) {
    gpsIfd.push({
      tag: 0x0007,
      type: 5,
      count: 3,
      inlineOrPayload: encodeRationals(
        [
          [Math.round(spec.gpsTimeStamp[0]), 1],
          [Math.round(spec.gpsTimeStamp[1]), 1],
          [Math.round(spec.gpsTimeStamp[2] * 1000), 1000],
        ],
        le,
      ),
    });
  }
  if (spec.headingDeg !== undefined) {
    pushAscii(gpsIfd, 0x0010, spec.headingRef ?? 'T');
    gpsIfd.push({
      tag: 0x0011,
      type: 5,
      count: 1,
      inlineOrPayload: encodeRationals([[Math.round(spec.headingDeg * 100), 100]], le),
    });
  }
  pushAscii(gpsIfd, 0x001d, spec.gpsDateStamp);

  const hasExif = exifIfd.length > 0;
  const hasGps = gpsIfd.length > 0;
  const ifd0TotalCount = ifd0.length + (hasExif ? 1 : 0) + (hasGps ? 1 : 0);

  const ifdSize = (n: number) => 2 + n * 12 + 4;
  const ifd0Offset = 8;
  let cursor = ifd0Offset + ifdSize(ifd0TotalCount);
  const exifOffset = hasExif ? cursor : 0;
  if (hasExif) cursor += ifdSize(exifIfd.length);
  const gpsOffset = hasGps ? cursor : 0;
  if (hasGps) cursor += ifdSize(gpsIfd.length);

  if (hasExif) {
    const p = new Uint8Array(4);
    new DataView(p.buffer).setUint32(0, exifOffset, le);
    ifd0.push({ tag: 0x8769, type: 4, count: 1, inlineOrPayload: p });
  }
  if (hasGps) {
    const p = new Uint8Array(4);
    new DataView(p.buffer).setUint32(0, gpsOffset, le);
    ifd0.push({ tag: 0x8825, type: 4, count: 1, inlineOrPayload: p });
  }

  const outOfLineChunks: Uint8Array[] = [];
  const serializeIfd = (entries: TiffEntrySpec[]): Uint8Array => {
    const sorted = entries.slice().sort((a, b) => a.tag - b.tag);
    const buf = new Uint8Array(ifdSize(sorted.length));
    const dv = new DataView(buf.buffer);
    dv.setUint16(0, sorted.length, le);
    sorted.forEach((e, idx) => {
      const base = 2 + idx * 12;
      dv.setUint16(base, e.tag, le);
      dv.setUint16(base + 2, e.type, le);
      dv.setUint32(base + 4, e.count, le);
      if (e.inlineOrPayload.length <= 4) {
        buf.set(e.inlineOrPayload, base + 8);
      } else {
        dv.setUint32(base + 8, cursor, le);
        outOfLineChunks.push(e.inlineOrPayload);
        cursor += e.inlineOrPayload.length;
      }
    });
    return buf;
  };

  const ifd0Bytes = serializeIfd(ifd0);
  const exifBytes = hasExif ? serializeIfd(exifIfd) : new Uint8Array(0);
  const gpsBytes = hasGps ? serializeIfd(gpsIfd) : new Uint8Array(0);

  const total = new Uint8Array(cursor);
  const dv = new DataView(total.buffer);
  total[0] = le ? 0x49 : 0x4d;
  total[1] = le ? 0x49 : 0x4d;
  dv.setUint16(2, 42, le);
  dv.setUint32(4, ifd0Offset, le);
  total.set(ifd0Bytes, ifd0Offset);
  if (hasExif) total.set(exifBytes, exifOffset);
  if (hasGps) total.set(gpsBytes, gpsOffset);
  let writePos =
    ifd0Offset + ifd0Bytes.length + exifBytes.length + gpsBytes.length;
  for (const chunk of outOfLineChunks) {
    total.set(chunk, writePos);
    writePos += chunk.length;
  }
  return total;
}

/** Build an independent minimal valid JPEG containing the specified EXIF tags (or stripped if spec is undefined). */
export function buildIndependentJpeg(spec?: BuildExifSpec): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  const stub = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f,
    0xff, 0xd9,
  ]);
  if (!spec) {
    const out = new Uint8Array(soi.length + stub.length);
    out.set(soi, 0);
    out.set(stub, soi.length);
    return out;
  }
  const tiff = buildTiffBytes(spec);
  const segLen = 2 + 6 + tiff.length;
  const app1 = new Uint8Array(4 + 6 + tiff.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (segLen >> 8) & 0xff;
  app1[3] = segLen & 0xff;
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  app1.set(tiff, 10);

  const out = new Uint8Array(soi.length + app1.length + stub.length);
  out.set(soi, 0);
  out.set(app1, soi.length);
  out.set(stub, soi.length + app1.length);
  return out;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function makeFullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
  const full = new Uint8Array(4 + payload.length);
  full[0] = version;
  full[1] = (flags >> 16) & 0xff;
  full[2] = (flags >> 8) & 0xff;
  full[3] = flags & 0xff;
  full.set(payload, 4);
  return makeBox(type, full);
}

/** Build an independent minimal valid HEIC (`ftyp` + `meta`/`iinf`/`iloc` + `mdat`) with EXIF tags. */
export function buildIndependentHeic(spec: BuildExifSpec, majorBrand = 'heic'): Uint8Array {
  // Include 'mif1' and 'heic' in compatible_brands per Apple/ISO-BMFF HEIC convention.
  const ftypPayload = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    ftypPayload[i] = majorBrand.charCodeAt(i);
    ftypPayload[8 + i] = 'mif1'.charCodeAt(i);
    ftypPayload[12 + i] = 'heic'.charCodeAt(i);
  }
  const ftyp = makeBox('ftyp', ftypPayload);

  const tiff = buildTiffBytes(spec);
  const exifItem = new Uint8Array(4 + 6 + tiff.length);
  new DataView(exifItem.buffer).setUint32(0, 6, false);
  exifItem.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  exifItem.set(tiff, 10);

  const infePayload = new Uint8Array(9);
  const infeDv = new DataView(infePayload.buffer);
  infeDv.setUint16(0, 1, false);
  infeDv.setUint16(2, 0, false);
  for (let i = 0; i < 4; i++) infePayload[4 + i] = 'Exif'.charCodeAt(i);
  const infe = makeFullBox('infe', 2, 0, infePayload);

  const iinfPayload = new Uint8Array(2 + infe.length);
  new DataView(iinfPayload.buffer).setUint16(0, 1, false);
  iinfPayload.set(infe, 2);
  const iinf = makeFullBox('iinf', 0, 0, iinfPayload);

  const ilocPayload = new Uint8Array(18);
  const ilocDv = new DataView(ilocPayload.buffer);
  ilocPayload[0] = 0x44;
  ilocPayload[1] = 0x00;
  ilocDv.setUint16(2, 1, false);
  ilocDv.setUint16(4, 1, false);
  ilocDv.setUint16(6, 0, false);
  ilocDv.setUint16(8, 1, false);
  ilocDv.setUint32(14, exifItem.length, false);

  const hdlrPayload = new Uint8Array(21);
  for (let i = 0; i < 4; i++) hdlrPayload[4 + i] = 'pict'.charCodeAt(i);
  const hdlr = makeFullBox('hdlr', 0, 0, hdlrPayload);
  const iloc = makeFullBox('iloc', 0, 0, ilocPayload);
  const metaBodyLen = 4 + hdlr.length + iinf.length + iloc.length;
  const metaLen = 8 + metaBodyLen;
  const mdatOffset = ftyp.length + metaLen + 8;

  new DataView(iloc.buffer).setUint32(12 + 10, mdatOffset, false);

  const metaChildren = new Uint8Array(hdlr.length + iinf.length + iloc.length);
  metaChildren.set(hdlr, 0);
  metaChildren.set(iinf, hdlr.length);
  metaChildren.set(iloc, hdlr.length + iinf.length);
  const meta = makeFullBox('meta', 0, 0, metaChildren);
  const mdat = makeBox('mdat', exifItem);

  const out = new Uint8Array(ftyp.length + meta.length + mdat.length);
  out.set(ftyp, 0);
  out.set(meta, ftyp.length);
  out.set(mdat, ftyp.length + meta.length);
  return out;
}

// --- Independent Haversine & UTC helpers ---

export function independentHaversineM(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function independentOffsetUtc(localExif: string, offset: string): string {
  const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(localExif.trim());
  const om = /^([+-])(\d{2}):?(\d{2})$/.exec(offset.trim());
  if (!m || !om) throw new Error(`Bad input ${localExif} / ${offset}`);
  const wallMs = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
  const sign = om[1] === '-' ? -1 : 1;
  const offMin = sign * (+om[2]! * 60 + +om[3]!);
  return new Date(wallMs - offMin * 60_000).toISOString();
}
