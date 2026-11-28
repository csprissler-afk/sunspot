type Rational = [number, number];

export type ExifSpec = {
  make?: string;
  model?: string;
  software?: string;
  userComment?: string;
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  subSecTimeOriginal?: string;
  lat?: number;
  lon?: number;
  gpsDateStamp?: string;
  gpsTimeStamp?: [number, number, number];
  gpsImgDirection?: number;
  gpsImgDirectionRef?: 'T' | 'M';
};

type TiffEntry = {
  tag: number;
  type: number; // 2=ASCII, 4=LONG, 5=RATIONAL, 7=UNDEFINED
  count: number;
  inlineOrData: Uint8Array;
};

function asciiBytes(str: string): Uint8Array {
  const bytes = new Uint8Array(str.length + 1);
  for (let i = 0; i < str.length; i++) {
    bytes[i] = str.charCodeAt(i) & 0x7f;
  }
  bytes[str.length] = 0;
  return bytes;
}

function rationalBytes(values: readonly Rational[]): Uint8Array {
  const buf = new ArrayBuffer(values.length * 8);
  const view = new DataView(buf);
  values.forEach(([num, den], idx) => {
    view.setUint32(idx * 8, num >>> 0, true);
    view.setUint32(idx * 8 + 4, den >>> 0, true);
  });
  return new Uint8Array(buf);
}

function decimalToDmsRationals(deg: number): [Rational, Rational, Rational] {
  const abs = Math.abs(deg);
  const d = Math.floor(abs);
  const minFloat = (abs - d) * 60;
  const m = Math.floor(minFloat);
  const s = Math.round((minFloat - m) * 60 * 10000);
  return [
    [d, 1],
    [m, 1],
    [s, 10000],
  ];
}

function longValueBytes(val: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, val >>> 0, true);
  return new Uint8Array(buf);
}

function serializeIfd(entries: TiffEntry[], baseOffset: number): {
  bytes: Uint8Array;
  nextOffset: number;
} {
  const sorted = entries.slice().sort((a, b) => a.tag - b.tag);
  const dirSize = 2 + sorted.length * 12 + 4;
  let dataCursor = baseOffset + dirSize;
  const extraChunks: Uint8Array[] = [];

  const dirBuf = new ArrayBuffer(dirSize);
  const view = new DataView(dirBuf);
  view.setUint16(0, sorted.length, true);

  sorted.forEach((entry, idx) => {
    const pos = 2 + idx * 12;
    view.setUint16(pos, entry.tag, true);
    view.setUint16(pos + 2, entry.type, true);
    view.setUint32(pos + 4, entry.count, true);

    if (entry.inlineOrData.length <= 4) {
      const target = new Uint8Array(dirBuf, pos + 8, 4);
      target.set(entry.inlineOrData);
    } else {
      view.setUint32(pos + 8, dataCursor, true);
      extraChunks.push(entry.inlineOrData);
      dataCursor += entry.inlineOrData.length;
      if (dataCursor % 2 !== 0) {
        extraChunks.push(new Uint8Array([0]));
        dataCursor += 1;
      }
    }
  });

  // Next IFD offset = 0
  view.setUint32(2 + sorted.length * 12, 0, true);

  const total = new Uint8Array(new ArrayBuffer(dataCursor - baseOffset));
  total.set(new Uint8Array(dirBuf), 0);
  let cursor = dirSize;
  for (const chunk of extraChunks) {
    total.set(chunk, cursor);
    cursor += chunk.length;
  }
  return { bytes: total, nextOffset: dataCursor };
}

function buildTiffExif(spec: ExifSpec): Uint8Array {
  const exifEntries: TiffEntry[] = [];
  if (spec.dateTimeOriginal) {
    const b = asciiBytes(spec.dateTimeOriginal);
    exifEntries.push({ tag: 0x9003, type: 2, count: b.length, inlineOrData: b });
  }
  if (spec.offsetTimeOriginal) {
    const b = asciiBytes(spec.offsetTimeOriginal);
    exifEntries.push({ tag: 0x9011, type: 2, count: b.length, inlineOrData: b });
  }
  if (spec.userComment) {
    const prefix = new Uint8Array([0x41, 0x53, 0x43, 0x49, 0x49, 0x00, 0x00, 0x00]);
    const text = new TextEncoder().encode(spec.userComment);
    const merged = new Uint8Array(prefix.length + text.length);
    merged.set(prefix, 0);
    merged.set(text, prefix.length);
    exifEntries.push({
      tag: 0x9286,
      type: 7,
      count: merged.length,
      inlineOrData: merged,
    });
  }
  if (spec.subSecTimeOriginal) {
    const b = asciiBytes(spec.subSecTimeOriginal);
    exifEntries.push({ tag: 0x9291, type: 2, count: b.length, inlineOrData: b });
  }

  const gpsEntries: TiffEntry[] = [];
  if (spec.lat !== undefined && spec.lon !== undefined) {
    const latRef = asciiBytes(spec.lat >= 0 ? 'N' : 'S');
    const lonRef = asciiBytes(spec.lon >= 0 ? 'E' : 'W');
    const latRat = rationalBytes(decimalToDmsRationals(spec.lat));
    const lonRat = rationalBytes(decimalToDmsRationals(spec.lon));
    gpsEntries.push(
      { tag: 0x0001, type: 2, count: latRef.length, inlineOrData: latRef },
      { tag: 0x0002, type: 5, count: 3, inlineOrData: latRat },
      { tag: 0x0003, type: 2, count: lonRef.length, inlineOrData: lonRef },
      { tag: 0x0004, type: 5, count: 3, inlineOrData: lonRat },
    );
  }
  if (spec.gpsTimeStamp) {
    const [h, m, s] = spec.gpsTimeStamp;
    const rat = rationalBytes([
      [h, 1],
      [m, 1],
      [Math.round(s * 1000), 1000],
    ]);
    gpsEntries.push({ tag: 0x0007, type: 5, count: 3, inlineOrData: rat });
  }
  if (spec.gpsImgDirection !== undefined) {
    const ref = asciiBytes(spec.gpsImgDirectionRef ?? 'T');
    const dir = rationalBytes([[Math.round(spec.gpsImgDirection * 100), 100]]);
    gpsEntries.push(
      { tag: 0x0010, type: 2, count: ref.length, inlineOrData: ref },
      { tag: 0x0011, type: 5, count: 1, inlineOrData: dir },
    );
  }
  if (spec.gpsDateStamp) {
    const b = asciiBytes(spec.gpsDateStamp);
    gpsEntries.push({ tag: 0x001d, type: 2, count: b.length, inlineOrData: b });
  }

  // Two-pass IFD0 sizing to compute exact ExifIFD and GPSIFD offsets.
  const baseIfd0Entries: TiffEntry[] = [];
  if (spec.make) {
    const b = asciiBytes(spec.make);
    baseIfd0Entries.push({ tag: 0x010f, type: 2, count: b.length, inlineOrData: b });
  }
  if (spec.model) {
    const b = asciiBytes(spec.model);
    baseIfd0Entries.push({ tag: 0x0110, type: 2, count: b.length, inlineOrData: b });
  }
  if (spec.software) {
    const b = asciiBytes(spec.software);
    baseIfd0Entries.push({ tag: 0x0131, type: 2, count: b.length, inlineOrData: b });
  }
  if (exifEntries.length > 0) {
    baseIfd0Entries.push({ tag: 0x8769, type: 4, count: 1, inlineOrData: longValueBytes(0) });
  }
  if (gpsEntries.length > 0) {
    baseIfd0Entries.push({ tag: 0x8825, type: 4, count: 1, inlineOrData: longValueBytes(0) });
  }

  const dryIfd0 = serializeIfd(baseIfd0Entries, 8);
  let cursor = dryIfd0.nextOffset;

  let exifBlock: Uint8Array = new Uint8Array(0);
  if (exifEntries.length > 0) {
    const ptr = baseIfd0Entries.find((e) => e.tag === 0x8769)!;
    ptr.inlineOrData = longValueBytes(cursor);
    const ser = serializeIfd(exifEntries, cursor);
    exifBlock = ser.bytes;
    cursor = ser.nextOffset;
  }

  let gpsBlock: Uint8Array = new Uint8Array(0);
  if (gpsEntries.length > 0) {
    const ptr = baseIfd0Entries.find((e) => e.tag === 0x8825)!;
    ptr.inlineOrData = longValueBytes(cursor);
    const ser = serializeIfd(gpsEntries, cursor);
    gpsBlock = ser.bytes;
    cursor = ser.nextOffset;
  }

  const finalIfd0 = serializeIfd(baseIfd0Entries, 8);

  const out = new Uint8Array(cursor);
  // TIFF little-endian header: II, 0x002A, offset=8
  out.set([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00], 0);
  out.set(finalIfd0.bytes, 8);
  out.set(exifBlock, dryIfd0.nextOffset);
  out.set(gpsBlock, dryIfd0.nextOffset + exifBlock.length);
  return out;
}

export function buildJpeg(spec?: ExifSpec): Uint8Array {
  const segments: Uint8Array[] = [new Uint8Array([0xff, 0xd8])];

  if (spec) {
    const tiff = buildTiffExif(spec);
    const app1Len = 2 + 6 + tiff.length;
    const app1 = new Uint8Array(2 + app1Len);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1[2] = (app1Len >> 8) & 0xff;
    app1[3] = app1Len & 0xff;
    app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4); // "Exif\0\0"
    app1.set(tiff, 10);
    segments.push(app1);
  }

  // Minimal 1x1 greyscale SOF0 + DHT/SOS/EOI placeholder payload
  const body = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f,
    0xff, 0xd9,
  ]);
  segments.push(body);

  const totalLen = segments.reduce((sum, s) => sum + s.length, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const s of segments) {
    out.set(s, pos);
    pos += s.length;
  }
  return out;
}

function box(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function fullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
  const body = new Uint8Array(4 + payload.length);
  body[0] = version;
  body[1] = (flags >> 16) & 0xff;
  body[2] = (flags >> 8) & 0xff;
  body[3] = flags & 0xff;
  body.set(payload, 4);
  return box(type, body);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const len = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(len);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function buildHeic(spec?: ExifSpec): Uint8Array {
  // ftyp box: major 'heic', minor 0, compat ['mif1', 'heic']
  const ftypPayload = new Uint8Array(16);
  ftypPayload.set([0x68, 0x65, 0x69, 0x63], 0); // 'heic'
  ftypPayload.set([0x6d, 0x69, 0x66, 0x31], 8); // 'mif1'
  ftypPayload.set([0x68, 0x65, 0x69, 0x63], 12); // 'heic'
  const ftypBox = box('ftyp', ftypPayload);

  // hdlr box ('pict')
  const hdlrPayload = new Uint8Array(24);
  hdlrPayload.set([0x70, 0x69, 0x63, 0x74], 4); // 'pict'
  const hdlrBox = fullBox('hdlr', 0, 0, hdlrPayload);

  if (!spec) {
    const emptyMeta = fullBox('meta', 0, 0, hdlrBox);
    return concatBytes(ftypBox, emptyMeta);
  }

  // infe box v2 for 'Exif', item_ID = 1
  const infePayload = new Uint8Array([
    0x00, 0x01, // item_ID = 1
    0x00, 0x00, // item_protection_index = 0
    0x45, 0x78, 0x69, 0x66, // 'Exif'
    0x00, // item_name ""
  ]);
  const infeBox = fullBox('infe', 2, 0, infePayload);
  const iinfBox = fullBox('iinf', 0, 0, concatBytes(new Uint8Array([0x00, 0x01]), infeBox));

  // Exif payload inside mdat: uint32(6) + "Exif\0\0" + TIFF
  const tiff = buildTiffExif(spec);
  const exifHeader = new Uint8Array([
    0x00, 0x00, 0x00, 0x06,
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
  ]);
  const exifItemPayload = concatBytes(exifHeader, tiff);
  const mdatBox = box('mdat', exifItemPayload);

  const buildIloc = (extentOffset: number, extentLength: number) => {
    const buf = new ArrayBuffer(18);
    const view = new DataView(buf);
    view.setUint8(0, 0x44); // offset_size=4, length_size=4
    view.setUint8(1, 0x00); // base_offset_size=0, reserved=0
    view.setUint16(2, 1, false); // item_count = 1
    view.setUint16(4, 1, false); // item_ID = 1
    view.setUint16(6, 0, false); // data_reference_index = 0
    view.setUint16(8, 1, false); // extent_count = 1
    view.setUint32(10, extentOffset, false);
    view.setUint32(14, extentLength, false);
    return fullBox('iloc', 0, 0, new Uint8Array(buf));
  };

  // First pass to compute meta size -> exact mdat payload offset
  const dryIloc = buildIloc(0, exifItemPayload.length);
  const dryMeta = fullBox('meta', 0, 0, concatBytes(hdlrBox, iinfBox, dryIloc));
  const mdatPayloadOffset = ftypBox.length + dryMeta.length + 8;

  const finalIloc = buildIloc(mdatPayloadOffset, exifItemPayload.length);
  const finalMeta = fullBox('meta', 0, 0, concatBytes(hdlrBox, iinfBox, finalIloc));

  return concatBytes(ftypBox, finalMeta, mdatBox);
}

function buildMinimalPng(): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
    0xae, 0x42, 0x60, 0x82,
  ]);
}

export type FixtureManifestEntry = {
  fileName: string;
  mimeType: string;
  expectedStatus: 'accepted' | 'rejected' | 'pending';
  expectedUtc?: string;
  expectedUtcMethod?: string;
  expectedTz?: string;
  expectedRejectionReason?: string;
  spotGroupKey?: string;
  bytes: Uint8Array;
};

export function createFixtureSet(): FixtureManifestEntry[] {
  const PICTON_LAT = 44.0084;
  const PICTON_LON = -77.1406;

  return [
    {
      fileName: '01_picton_summer_offset.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-06-21T17:10:00.000Z',
      expectedUtcMethod: 'offsetTimeOriginal',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildJpeg({
        make: 'Apple',
        model: 'iPhone 15',
        dateTimeOriginal: '2026:06:21 13:10:00',
        offsetTimeOriginal: '-04:00',
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 180,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '02_picton_winter_offset.heic',
      mimeType: 'image/heic',
      expectedStatus: 'accepted',
      expectedUtc: '2026-12-21T17:07:00.000Z',
      expectedUtcMethod: 'offsetTimeOriginal',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildHeic({
        make: 'Apple',
        model: 'iPhone 15',
        dateTimeOriginal: '2026:12:21 12:07:00',
        offsetTimeOriginal: '-05:00',
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 182,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '03_gps_stamp_only.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-08-15T19:00:00.000Z',
      expectedUtcMethod: 'gpsTimestamp',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildJpeg({
        make: 'Google',
        model: 'Pixel 9',
        dateTimeOriginal: '2026:08:15 15:00:00',
        gpsDateStamp: '2026:08:15',
        gpsTimeStamp: [19, 0, 0],
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 175,
        gpsImgDirectionRef: 'M',
      }),
    },
    {
      fileName: '04_gps_stamp_no_dto.heic',
      mimeType: 'image/heic',
      expectedStatus: 'accepted',
      expectedUtc: '2026-09-22T20:00:00.000Z',
      expectedUtcMethod: 'gpsTimestamp',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildHeic({
        make: 'Apple',
        model: 'iPhone 14',
        gpsDateStamp: '2026:09:22',
        gpsTimeStamp: [20, 0, 0],
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 185,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '05_tz_lookup_summer_dst.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-06-21T14:00:00.000Z',
      expectedUtcMethod: 'gpsTimezoneLookup',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildJpeg({
        make: 'Samsung',
        model: 'Galaxy S24',
        dateTimeOriginal: '2026:06:21 10:00:00',
        lat: PICTON_LAT,
        lon: PICTON_LON,
      }),
    },
    {
      fileName: '06_tz_lookup_winter_std.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-12-21T20:30:00.000Z',
      expectedUtcMethod: 'gpsTimezoneLookup',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildJpeg({
        make: 'Canon',
        model: 'EOS R8',
        dateTimeOriginal: '2026:12:21 15:30:00',
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 180,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '07_tz_lookup_london_bst.heic',
      mimeType: 'image/heic',
      expectedStatus: 'accepted',
      expectedUtc: '2026-07-10T11:00:00.000Z',
      expectedUtcMethod: 'gpsTimezoneLookup',
      expectedTz: 'Europe/London',
      spotGroupKey: 'C',
      bytes: buildHeic({
        make: 'Apple',
        model: 'iPhone 15 Pro',
        dateTimeOriginal: '2026:07:10 12:00:00',
        lat: 51.5074,
        lon: -0.1278,
        gpsImgDirection: 90,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '08_spot_a_partner_8m.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-06-21T22:30:00.000Z',
      expectedUtcMethod: 'offsetTimeOriginal',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildJpeg({
        make: 'Apple',
        model: 'iPhone 15',
        dateTimeOriginal: '2026:06:21 18:30:00',
        offsetTimeOriginal: '-04:00',
        lat: 44.00847, // ~7.8 m north of Picton spot
        lon: -77.1406,
        gpsImgDirection: 192,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '09_spot_opposite_heading.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-06-21T17:15:00.000Z',
      expectedUtcMethod: 'offsetTimeOriginal',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'B',
      bytes: buildJpeg({
        make: 'Apple',
        model: 'iPhone 15',
        dateTimeOriginal: '2026:06:21 13:15:00',
        offsetTimeOriginal: '-04:00',
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 15, // facing NNE (opposite of 180 S)
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '10_spot_far_40m_android.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-06-21T17:20:00.000Z',
      expectedUtcMethod: 'gpsTimezoneLookup',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'D',
      bytes: buildJpeg({
        make: 'Google',
        model: 'Pixel 8',
        dateTimeOriginal: '2026:06:21 13:20:00',
        lat: 44.00876, // ~40 m north of Picton spot
        lon: -77.1406,
      }),
    },
    {
      fileName: '18_clock_skew_gps_trusted.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'accepted',
      expectedUtc: '2026-08-15T19:00:00.000Z',
      expectedUtcMethod: 'gpsTimestamp',
      expectedTz: 'America/Toronto',
      spotGroupKey: 'A',
      bytes: buildJpeg({
        make: 'Canon',
        model: 'PowerShot',
        dateTimeOriginal: '2026:08:15 11:00:00', // camera clock 4h off local 15:00 EDT
        gpsDateStamp: '2026:08:15',
        gpsTimeStamp: [19, 0, 0],
        lat: PICTON_LAT,
        lon: PICTON_LON,
        gpsImgDirection: 180,
        gpsImgDirectionRef: 'T',
      }),
    },
    {
      fileName: '11_dst_ambiguous_fallback.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'pending',
      expectedTz: 'America/Toronto',
      bytes: buildJpeg({
        make: 'Nikon',
        model: 'Z6',
        dateTimeOriginal: '2026:11:01 01:30:00',
        lat: PICTON_LAT,
        lon: PICTON_LON,
      }),
    },
    {
      fileName: '12_stripped_whatsapp.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'rejected',
      expectedRejectionReason: 'stripped_exif',
      bytes: buildJpeg(undefined),
    },
    {
      fileName: '13_screenshot_iphone.png',
      mimeType: 'image/png',
      expectedStatus: 'rejected',
      expectedRejectionReason: 'stripped_exif',
      bytes: buildMinimalPng(),
    },
    {
      fileName: '14_missing_location.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'rejected',
      expectedRejectionReason: 'missing_location',
      bytes: buildJpeg({
        make: 'Sony',
        model: 'A7 IV',
        dateTimeOriginal: '2026:06:21 13:10:00',
        offsetTimeOriginal: '-04:00',
      }),
    },
    {
      fileName: '15_missing_timestamp.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'rejected',
      expectedRejectionReason: 'missing_timestamp',
      bytes: buildJpeg({
        make: 'Apple',
        model: 'iPhone 13',
        lat: PICTON_LAT,
        lon: PICTON_LON,
      }),
    },
    {
      fileName: '16_corrupt_truncated.jpg',
      mimeType: 'image/jpeg',
      expectedStatus: 'rejected',
      expectedRejectionReason: 'corrupt_file',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10, 0x45, 0x78]),
    },
    {
      fileName: '17_unsupported_document.pdf',
      mimeType: 'application/pdf',
      expectedStatus: 'rejected',
      expectedRejectionReason: 'unsupported_format',
      bytes: new TextEncoder().encode('%PDF-1.4\n%Mock document\n'),
    },
  ];
}
