import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import tzLookup from '@photostructure/tz-lookup';
import { describe, expect, it, vi } from 'vitest';
import type { PhotoRecord, PhotoRejectionReason } from '../../contracts/types';
import {
  getRejectionMessage,
  groupPhotosIntoCandidateSpots,
  processIntakeFiles,
  resolvePendingPhoto,
  resolvePhotoUtc,
} from '../../src/intake';
import {
  buildIndependentHeic,
  buildIndependentJpeg,
  independentHaversineM,
  independentOffsetUtc,
  inspectRawImageBinary,
} from './independentExif';

const FIXTURES_DIR = resolve(process.cwd(), 'src/intake/__fixtures__');

function independentTzLocalToUtc(exifDateTime: string, tz: string): string | undefined {
  const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(exifDateTime.trim());
  if (!m) return undefined;
  const target = {
    y: +m[1]!,
    mo: +m[2]!,
    d: +m[3]!,
    h: +m[4]!,
    mi: +m[5]!,
    s: +m[6]!,
  };
  const wallUtc = Date.UTC(target.y, target.mo - 1, target.d, target.h, target.mi, target.s);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const matches: number[] = [];
  // Brute-force scan ±15h at 15-min steps around wallUtc to handle all integer/half/quarter offsets
  for (let offMin = -15 * 60; offMin <= 15 * 60; offMin += 15) {
    const cand = wallUtc - offMin * 60_000;
    const parts = new Map(fmt.formatToParts(cand).map((p) => [p.type, p.value]));
    const hh = parts.get('hour') === '24' ? '00' : parts.get('hour');
    if (
      Number(parts.get('year')) === target.y &&
      Number(parts.get('month')) === target.mo &&
      Number(parts.get('day')) === target.d &&
      Number(hh) === target.h &&
      Number(parts.get('minute')) === target.mi &&
      Number(parts.get('second')) === target.s
    ) {
      matches.push(cand);
    }
  }
  return matches.length === 1 ? new Date(matches[0]!).toISOString() : undefined;
}

describe('Independent Verification — Phase 1b (Photo Intake)', () => {
  it('1b.1 Independently parses raw EXIF bytes of all 18 synthetic fixtures and cross-checks processIntakeFiles', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const files = readdirSync(FIXTURES_DIR)
      .filter((f) => /\.(jpe?g|heic|heif|png|pdf)$/i.test(f))
      .sort();
    expect(files.length).toBe(18);

    const inputs = files.map((fileName) => {
      const bytes = new Uint8Array(readFileSync(join(FIXTURES_DIR, fileName)));
      const ext = fileName.split('.').pop()?.toLowerCase();
      const mimeType =
        ext === 'jpg'
          ? 'image/jpeg'
          : ext === 'heic'
            ? 'image/heic'
            : ext === 'png'
              ? 'image/png'
              : 'application/pdf';
      return { data: bytes, fileName, mimeType, raw: inspectRawImageBinary(bytes) };
    });

    const batch = await processIntakeFiles(
      inputs.map((x) => ({ data: x.data, fileName: x.fileName, mimeType: x.mimeType })),
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    let acceptedVerified = 0;
    let pendingVerified = 0;
    let rejectedVerified = 0;

    for (const item of inputs) {
      const row = batch.report.find((r) => r.fileName === item.fileName);
      expect(row, `report row missing for ${item.fileName}`).toBeDefined();
      const raw = item.raw;

      if (item.mimeType === 'application/pdf') {
        expect(row?.status).toBe('rejected');
        expect(row?.reasonCode).toBe('unsupported_format');
        rejectedVerified++;
        continue;
      }

      if (
        item.mimeType === 'image/jpeg' &&
        (item.data.length < 24 ||
          item.data[item.data.length - 2] !== 0xff ||
          item.data[item.data.length - 1] !== 0xd9)
      ) {
        expect(row?.status).toBe('rejected');
        expect(row?.reasonCode).toBe('corrupt_file');
        rejectedVerified++;
        continue;
      }

      if (!raw.hasTiff) {
        expect(row?.status).toBe('rejected');
        expect(row?.reasonCode).toBe('stripped_exif');
        rejectedVerified++;
        continue;
      }

      const hasCoords = raw.lat !== undefined && raw.lon !== undefined && !(raw.lat === 0 && raw.lon === 0);
      const hasTime = Boolean(
        raw.dateTimeOriginal || raw.dateTimeDigitized || (raw.gpsDateStamp && raw.gpsTimeStamp),
      );
      if (!hasCoords) {
        expect(row?.status).toBe('rejected');
        expect(row?.reasonCode).toBe('missing_location');
        rejectedVerified++;
        continue;
      }
      if (!hasTime) {
        expect(row?.status).toBe('rejected');
        expect(row?.reasonCode).toBe('missing_timestamp');
        rejectedVerified++;
        continue;
      }

      // Independently determine expected UTC and method from raw binary tags
      if (raw.dateTimeOriginal && raw.offsetTimeOriginal) {
        const expUtc = independentOffsetUtc(raw.dateTimeOriginal, raw.offsetTimeOriginal);
        expect(row?.status).toBe('accepted');
        expect(row?.utcMethod).toBe('offsetTimeOriginal');
        expect(row?.utc).toBe(expUtc);
        acceptedVerified++;
      } else if (raw.gpsDateStamp && raw.gpsTimeStamp) {
        const [y, mo, d] = raw.gpsDateStamp.split(':').map(Number);
        const [hh, mm, ss] = raw.gpsTimeStamp;
        const expUtc = new Date(
          Date.UTC(y!, mo! - 1, d!, hh!, mm!, Math.floor(ss!), Math.round((ss! % 1) * 1000)),
        ).toISOString();
        expect(row?.status).toBe('accepted');
        expect(row?.utcMethod).toBe('gpsTimestamp');
        expect(row?.utc).toBe(expUtc);
        acceptedVerified++;
      } else if (raw.dateTimeOriginal && raw.lat !== undefined && raw.lon !== undefined) {
        const tz = tzLookup(raw.lat, raw.lon);
        const expUtc = independentTzLocalToUtc(raw.dateTimeOriginal, tz);
        if (expUtc) {
          expect(row?.status).toBe('accepted');
          expect(row?.utcMethod).toBe('gpsTimezoneLookup');
          expect(row?.utc).toBe(expUtc);
          expect(row?.tz).toBe(tz);
          acceptedVerified++;
        } else {
          expect(row?.status).toBe('pending');
          expect(row?.tz).toBe(tz);
          pendingVerified++;
        }
      }
    }

    expect(acceptedVerified).toBe(11);
    expect(pendingVerified).toBe(1);
    expect(rejectedVerified).toBe(6);

    console.info(
      `[verify 1b.1 fixtures] total=${inputs.length} accepted=${acceptedVerified} pending=${pendingVerified} rejected=${rejectedVerified}`,
    );
  });

  it('1b.2 Fresh independent JPEG (II & MM) & HEIC fixtures: strict UTC fallback order, no-tz photos, DST Mar 8 / Nov 1, clock skew, rejections', async () => {
    const pictonLat = 44.0084;
    const pictonLon = -77.1406;

    const cases = [
      // 1. Big-endian MM JPEG with all 3 UTC sources deliberately conflicting -> OffsetTimeOriginal MUST win
      {
        name: 'fresh_mm_priority_offset.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          byteOrder: 'MM',
          make: 'Canon',
          model: 'EOS R7',
          dateTimeOriginal: '2026:06:21 13:10:00',
          offsetTimeOriginal: '-04:00',
          gpsDateStamp: '2026:06:21',
          gpsTimeStamp: [18, 0, 0], // deliberately +50 min different
          lat: pictonLat,
          lon: pictonLon,
          headingDeg: 180,
          headingRef: 'T',
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-06-21T17:10:00.000Z',
        expectedMethod: 'offsetTimeOriginal',
      },
      // 2. Little-endian II JPEG without OffsetTimeOriginal, with GPSDateStamp/GPSTimeStamp + skewed DateTimeOriginal
      {
        name: 'fresh_ii_priority_gps_skew.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          byteOrder: 'II',
          make: 'Google',
          model: 'Pixel 9',
          dateTimeOriginal: '2026:08:15 16:30:00', // camera clock 90 min fast vs 15:00 EDT
          gpsDateStamp: '2026:08:15',
          gpsTimeStamp: [19, 0, 0],
          lat: pictonLat,
          lon: pictonLon,
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-08-15T19:00:00.000Z',
        expectedMethod: 'gpsTimestamp',
        expectSkewWarning: true,
      },
      // 3. Fresh HEIC (MM big-endian) without timezone (no OffsetTimeOriginal, no GPSTimeStamp) -> gpsTimezoneLookup
      {
        name: 'fresh_heic_no_tz_summer.heic',
        mime: 'image/heic',
        bytes: buildIndependentHeic({
          byteOrder: 'MM',
          make: 'Apple',
          model: 'iPhone 16',
          dateTimeOriginal: '2026:06:21 10:00:00',
          lat: pictonLat,
          lon: pictonLon,
          headingDeg: 355,
          headingRef: 'T',
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-06-21T14:00:00.000Z',
        expectedMethod: 'gpsTimezoneLookup',
        expectedTz: 'America/Toronto',
      },
      // 4. Photo without timezone on DST spring-forward day (2026-03-08 01:30 EST -> 06:30Z)
      {
        name: 'fresh_dst_spring_pre.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          dateTimeOriginal: '2026:03:08 01:30:00',
          lat: pictonLat,
          lon: pictonLon,
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-03-08T06:30:00.000Z',
        expectedMethod: 'gpsTimezoneLookup',
      },
      // 5. Photo without timezone on DST spring-forward day (2026-03-08 03:30 EDT -> 07:30Z)
      {
        name: 'fresh_dst_spring_post.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          dateTimeOriginal: '2026:03:08 03:30:00',
          lat: pictonLat,
          lon: pictonLon,
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-03-08T07:30:00.000Z',
        expectedMethod: 'gpsTimezoneLookup',
      },
      // 6. Photo without timezone in DST fall-back ambiguous hour (2026-11-01 01:30 -> pending!)
      {
        name: 'fresh_dst_fallback_ambiguous.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          dateTimeOriginal: '2026:11:01 01:30:00',
          lat: pictonLat,
          lon: pictonLon,
        }),
        expectedStatus: 'pending' as const,
      },
      // 7. Same DST fall-back wall time WITH explicit OffsetTimeOriginal = -05:00 -> NOT pending!
      {
        name: 'fresh_dst_fallback_explicit_offset.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          dateTimeOriginal: '2026:11:01 01:30:00',
          offsetTimeOriginal: '-05:00',
          lat: pictonLat,
          lon: pictonLon,
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-11-01T06:30:00.000Z',
        expectedMethod: 'offsetTimeOriginal',
      },
      // 8. Half-hour timezone without offset (St. John's, NL: 47.5615, -52.7126 -> America/St_Johns -02:30 NDT in Jul)
      {
        name: 'fresh_stjohns_halfhour.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          dateTimeOriginal: '2026:07:15 12:00:00',
          lat: 47.5615,
          lon: -52.7126,
        }),
        expectedStatus: 'accepted' as const,
        expectedUtc: '2026-07-15T14:30:00.000Z',
        expectedMethod: 'gpsTimezoneLookup',
        expectedTz: 'America/St_Johns',
      },
      // 9. Stripped JPEG (valid SOI/EOI, zero EXIF)
      {
        name: 'fresh_stripped.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg(undefined),
        expectedStatus: 'rejected' as const,
        expectedReason: 'stripped_exif' as PhotoRejectionReason,
      },
      // 10. Uninitialized (0, 0) GPS coords -> missing_location
      {
        name: 'fresh_zero_gps.jpg',
        mime: 'image/jpeg',
        bytes: buildIndependentJpeg({
          dateTimeOriginal: '2026:06:21 12:00:00',
          offsetTimeOriginal: '-04:00',
          lat: 0,
          lon: 0,
        }),
        expectedStatus: 'rejected' as const,
        expectedReason: 'missing_location' as PhotoRejectionReason,
      },
      // 11. Spoofed extension (.jpg containing PNG magic bytes) -> corrupt_file
      {
        name: 'fresh_spoofed.jpg',
        mime: 'image/jpeg',
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]),
        expectedStatus: 'rejected' as const,
        expectedReason: 'corrupt_file' as PhotoRejectionReason,
      },
      // 12. Unsupported SVG / text file -> unsupported_format
      {
        name: 'fresh_notes.txt',
        mime: 'text/plain',
        bytes: new TextEncoder().encode('sunspot notes'),
        expectedStatus: 'rejected' as const,
        expectedReason: 'unsupported_format' as PhotoRejectionReason,
      },
    ];

    const batch = await processIntakeFiles(
      cases.map((c) => ({ data: c.bytes, fileName: c.name, mimeType: c.mime })),
    );

    for (const c of cases) {
      if (c.expectedStatus === 'accepted') {
        const found = batch.accepted.find((a) => a.record.fileName === c.name);
        expect(found, `${c.name} should be accepted`).toBeDefined();
        expect(found!.record.utc).toBe(c.expectedUtc);
        expect(found!.record.utcMethod).toBe(c.expectedMethod);
        if (c.expectedTz) expect(found!.record.tz).toBe(c.expectedTz);
        if (c.expectSkewWarning) {
          expect(found!.clockSkewWarning).toBeTruthy();
          expect(found!.record.utcConfidence).toBeLessThanOrEqual(0.85);
        }
      } else if (c.expectedStatus === 'pending') {
        const pend = batch.pending.find((p) => p.fileName === c.name);
        expect(pend, `${c.name} should be pending`).toBeDefined();
        expect(pend!.reason).toBe('dst_ambiguous');
        expect(pend!.candidateOffsets).toEqual(['-04:00', '-05:00']);

        const resolvedEdt = resolvePendingPhoto(pend!, {
          offset: '-04:00',
          tz: 'America/Toronto',
        });
        const resolvedEst = resolvePendingPhoto(pend!, {
          offset: '-05:00',
          tz: 'America/Toronto',
        });
        expect(resolvedEdt?.record.utc).toBe('2026-11-01T05:30:00.000Z');
        expect(resolvedEdt?.record.utcMethod).toBe('userProvided');
        expect(resolvedEst?.record.utc).toBe('2026-11-01T06:30:00.000Z');
        expect(resolvedEst?.record.utcMethod).toBe('userProvided');
      } else {
        const rej = batch.rejected.find((r) => r.fileName === c.name);
        expect(rej, `${c.name} should be rejected`).toBeDefined();
        expect(rej!.reasonCode).toBe(c.expectedReason);
      }
    }

    // Also verify spring-forward nonexistent gap (2026-03-08 02:30:00 without offset) doesn't crash
    const gapRes = resolvePhotoUtc(
      { dateTimeOriginal: '2026:03:08 02:30:00', lat: pictonLat, lon: pictonLon },
      { source: 'picker' },
    );
    expect(gapRes.status).toBe('resolved');
    if (gapRes.status === 'resolved') {
      expect(gapRes.utcConfidence).toBeLessThan(0.8);
    }

    // Verify missing GPS + local time directly in resolvePhotoUtc -> needs_user_confirmation
    const noGpsRes = resolvePhotoUtc(
      { dateTimeOriginal: '2026:06:21 12:00:00' },
      { source: 'picker' },
    );
    expect(noGpsRes.status).toBe('needs_user_confirmation');

    console.info(`[verify 1b.2 fresh cases] verified ${cases.length} fresh independent cases`);
  });

  it('1b.3 Spot grouping: <=15 m Haversine, <=45° heading, 355°/5° wrap-around, missing heading fallback', () => {
    const baseLat = 44.0084;
    const baseLon = -77.1406;
    const mPerDegLat = (Math.PI / 180) * 6_371_000; // ~111,195 m/deg
    const dLatFor = (meters: number) => meters / mPerDegLat;

    const makeRec = (
      id: string,
      lat: number,
      lon: number,
      headingDeg?: number,
      utc = '2026-06-21T17:00:00.000Z',
    ): PhotoRecord => ({
      photoId: id,
      fileName: `${id}.jpg`,
      mimeType: 'image/jpeg',
      utc,
      utcMethod: 'offsetTimeOriginal',
      utcConfidence: 0.98,
      lat,
      lon,
      headingDeg,
      source: 'picker',
    });

    // 1. 14.0 m north, wrap-around headings 355° and 5° (diff = 10° <= 45°) -> SAME group, mean ~0°
    const lat14m = baseLat + dLatFor(14.0);
    expect(independentHaversineM(baseLat, baseLon, lat14m, baseLon)).toBeLessThan(15);

    const wrapGroups = groupPhotosIntoCandidateSpots([
      makeRec('w1', baseLat, baseLon, 355, '2026-06-21T17:00:00.000Z'),
      makeRec('w2', lat14m, baseLon, 5, '2026-06-21T17:05:00.000Z'),
    ]);
    expect(wrapGroups).toHaveLength(1);
    expect(wrapGroups[0]!.photoIds).toEqual(['w1', 'w2']);
    const meanH = wrapGroups[0]!.meanHeadingDeg!;
    expect(meanH === 0 || meanH >= 359 || meanH <= 1).toBe(true);

    // 2. 16.0 m north -> DIFFERENT groups
    const lat16m = baseLat + dLatFor(16.0);
    expect(independentHaversineM(baseLat, baseLon, lat16m, baseLon)).toBeGreaterThan(15);
    const farGroups = groupPhotosIntoCandidateSpots([
      makeRec('f1', baseLat, baseLon, 180, '2026-06-21T17:00:00.000Z'),
      makeRec('f2', lat16m, baseLon, 180, '2026-06-21T17:05:00.000Z'),
    ]);
    expect(farGroups).toHaveLength(2);

    // 3. Heading boundary across wrap: 340° vs 20° (40° <= 45° -> same), 335° vs 25° (50° > 45° -> separate)
    const g40 = groupPhotosIntoCandidateSpots([
      makeRec('a1', baseLat, baseLon, 340, '2026-06-21T17:00:00.000Z'),
      makeRec('a2', baseLat, baseLon, 20, '2026-06-21T17:05:00.000Z'),
    ]);
    expect(g40).toHaveLength(1);

    const g50 = groupPhotosIntoCandidateSpots([
      makeRec('b1', baseLat, baseLon, 335, '2026-06-21T17:00:00.000Z'),
      makeRec('b2', baseLat, baseLon, 25, '2026-06-21T17:05:00.000Z'),
    ]);
    expect(g50).toHaveLength(2);

    // 4. Missing heading fallback: 180° + undefined within 8 m -> SAME group
    const lat8m = baseLat + dLatFor(8.0);
    const missingHeadingGroups = groupPhotosIntoCandidateSpots([
      makeRec('m1', baseLat, baseLon, 180, '2026-06-21T17:00:00.000Z'),
      makeRec('m2', lat8m, baseLon, undefined, '2026-06-21T17:05:00.000Z'),
    ]);
    expect(missingHeadingGroups).toHaveLength(1);
    expect(missingHeadingGroups[0]!.photoIds).toEqual(['m1', 'm2']);

    console.info(
      `[verify 1b.3 grouping] wrap355+5->1 group (mean=${meanH}°), 16m->2 groups, 40°->1, 50°->2, missingHeading->1`,
    );
  });

  it('1b.4 Rejection messages are single plain sentences with zero jargon and tell user what to do next', () => {
    const reasons: PhotoRejectionReason[] = [
      'missing_timestamp',
      'missing_location',
      'stripped_exif',
      'unsupported_format',
      'corrupt_file',
    ];
    const jargonRe = /\b(EXIF|MIME|UTC|ISO|GPS|IFD|TIFF|metadata|header|bytes|parse)\b/i;
    const actionRe = /\b(try|pick|take)\b/i;

    for (const reason of reasons) {
      const msg = getRejectionMessage(reason);
      expect(msg.length).toBeGreaterThan(15);
      expect(msg.endsWith('.')).toBe(true);
      // Single sentence: no sentence-ending punctuation followed by whitespace and another sentence
      expect(/[.!?]\s+\S/.test(msg)).toBe(false);
      expect(msg).not.toMatch(jargonRe);
      expect(msg).toMatch(actionRe);
    }
  });

  it('1b.5 Zero network uploads and package.json uses ONLY @photostructure/tz-lookup (not tz-lookup)', async () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['@photostructure/tz-lookup']).toBeDefined();
    expect(pkg.dependencies?.['tz-lookup']).toBeUndefined();
    expect(pkg.devDependencies?.['tz-lookup']).toBeUndefined();

    // Verify no code in src/ imports bare 'tz-lookup' or invokes network APIs
    const intakeDir = resolve(process.cwd(), 'src/intake');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
        const full = join(dir, ent.name);
        if (ent.isDirectory() && ent.name !== '__fixtures__') return walk(full);
        if (ent.isFile() && /\.(ts|tsx)$/.test(ent.name) && !ent.name.includes('.test.')) {
          return [full];
        }
        return [];
      });
    const srcFiles = walk(intakeDir);
    for (const file of srcFiles) {
      const text = readFileSync(file, 'utf8');
      expect(text, `${file} must not import bare tz-lookup`).not.toMatch(/['"]tz-lookup['"]/);
      expect(text, `${file} must not call fetch/XHR/sendBeacon`).not.toMatch(
        /\b(fetch\(|XMLHttpRequest|sendBeacon)\b/,
      );
    }

    // Confirm zero fetch/XHR calls during processing
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const xhrProto = (globalThis as { XMLHttpRequest?: { prototype: { open: unknown } } })
      .XMLHttpRequest?.prototype;
    const xhrSpy = xhrProto ? vi.spyOn(xhrProto, 'open' as never) : undefined;

    await processIntakeFiles([
      {
        data: buildIndependentJpeg({
          dateTimeOriginal: '2026:06:21 12:00:00',
          lat: 44.0084,
          lon: -77.1406,
        }),
        fileName: 'local_only.jpg',
        mimeType: 'image/jpeg',
      },
    ]);

    expect(fetchSpy).not.toHaveBeenCalled();
    if (xhrSpy) {
      expect(xhrSpy).not.toHaveBeenCalled();
      xhrSpy.mockRestore();
    }
    fetchSpy.mockRestore();

    // Verify IntakePreviewApp exists for local human 20-photo validation
    const previewAppSrc = readFileSync(
      resolve(process.cwd(), 'src/intake/components/IntakePreviewApp.tsx'),
      'utf8',
    );
    expect(previewAppSrc).toContain('IntakePreviewApp');
  });
});
