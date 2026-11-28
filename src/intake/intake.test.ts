import { describe, expect, it, vi } from 'vitest';
import type { PhotoRejectionReason } from '@contracts/types';
import {
  createCameraCaptureItem,
  extractCameraOrientationFromEvent,
  formatUtcResolutionReport,
  getRejectionMessage,
  groupPhotosIntoCandidateSpots,
  processIntakeFiles,
  resolvePendingPhoto,
  resolvePhotoUtc,
  summarizePickerSurvival,
} from './index';
import { buildJpeg, createFixtureSet } from './__fixtures__/generateFixtures';
import manifestJson from './__fixtures__/manifest.json';

type ManifestItem = {
  fileName: string;
  mimeType: string;
  expectedStatus: 'accepted' | 'rejected' | 'pending';
  expectedUtc?: string;
  expectedUtcMethod?: string;
  expectedTz?: string;
  expectedRejectionReason?: PhotoRejectionReason;
  spotGroupKey?: string;
  byteLength: number;
};

function loadFixtureEntries() {
  const generated = createFixtureSet();
  const bytesByName = new Map(generated.map((f) => [f.fileName, f.bytes]));
  return (manifestJson as ManifestItem[]).map((item) => {
    const bytes = bytesByName.get(item.fileName);
    if (!bytes) {
      throw new Error(`Missing generated fixture bytes for ${item.fileName}`);
    }
    return {
      item,
      entry: {
        data: bytes,
        fileName: item.fileName,
        mimeType: item.mimeType,
      },
    };
  });
}

describe('Phase 1b Photo Intake — EXIF/HEIC, UTC resolution, grouping & rejections', () => {
  it('processes >= 10 synthetic JPEG/HEIC/stripped fixtures with zero network calls and prints UTC report', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const fixtures = loadFixtureEntries();
    expect(fixtures.length).toBeGreaterThanOrEqual(10);

    const batch = await processIntakeFiles(fixtures.map((f) => f.entry));

    const reportText = formatUtcResolutionReport(batch.report);
    console.info('\n=== Phase 1b Synthetic Fixture UTC Resolution Report ===\n' + reportText + '\n');

    expect(batch.report).toHaveLength(fixtures.length);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    for (const { item } of fixtures) {
      const row = batch.report.find((r) => r.fileName === item.fileName);
      expect(row, `Report row missing for ${item.fileName}`).toBeDefined();
      expect(row?.status).toBe(item.expectedStatus);

      if (item.expectedStatus === 'accepted') {
        expect(row?.utc).toBe(item.expectedUtc);
        expect(row?.utcMethod).toBe(item.expectedUtcMethod);
        expect(row?.tz).toBe(item.expectedTz);
        expect(row?.utcConfidence).toBeGreaterThan(0);
        expect(row?.utcConfidence).toBeLessThanOrEqual(1);
      } else if (item.expectedStatus === 'rejected') {
        expect(row?.reasonCode).toBe(item.expectedRejectionReason);
        expect(row?.userMessage).toBeTruthy();
      } else if (item.expectedStatus === 'pending') {
        expect(row?.tz).toBe(item.expectedTz);
      }
    }

    // Clock-skew fixture should trust GPS UTC while lowering confidence and attaching warning
    const skewItem = batch.accepted.find(
      (a) => a.record.fileName === '18_clock_skew_gps_trusted.jpg',
    );
    expect(skewItem).toBeDefined();
    expect(skewItem?.record.utcConfidence).toBeLessThan(0.9);
    expect(skewItem?.clockSkewWarning).toBeTruthy();
  });

  it('resolves ambiguous DST fall-back hour via userProvided confirmation', async () => {
    const fixtures = loadFixtureEntries();
    const ambiguous = fixtures.find(
      (f) => f.item.fileName === '11_dst_ambiguous_fallback.jpg',
    )!;
    const batch = await processIntakeFiles([ambiguous.entry]);

    expect(batch.pending).toHaveLength(1);
    const pending = batch.pending[0]!;
    expect(pending.reason).toBe('dst_ambiguous');
    expect(pending.candidateOffsets).toEqual(['-04:00', '-05:00']);

    const edtResolved = resolvePendingPhoto(pending, { offset: '-04:00' });
    const estResolved = resolvePendingPhoto(pending, { offset: '-05:00' });

    expect(edtResolved?.record.utcMethod).toBe('userProvided');
    expect(edtResolved?.record.utc).toBe('2026-11-01T05:30:00.000Z');
    expect(estResolved?.record.utcMethod).toBe('userProvided');
    expect(estResolved?.record.utc).toBe('2026-11-01T06:30:00.000Z');
  });

  it('enforces strict UTC fallback precedence: OffsetTimeOriginal -> GPSTimeStamp -> GPS TZ lookup -> deviceCapture', () => {
    // 1. OffsetTimeOriginal beats GPSTimeStamp and GPS lookup
    const r1 = resolvePhotoUtc({
      dateTimeOriginal: '2026:06:21 13:10:00',
      offsetTimeOriginal: '-04:00',
      gpsDateStamp: '2026:06:21',
      gpsTimeStamp: [17, 10, 5],
      lat: 44.0084,
      lon: -77.1406,
    });
    expect(r1.status === 'resolved' && r1.utcMethod).toBe('offsetTimeOriginal');

    // 2. GPSTimeStamp beats GPS TZ lookup when OffsetTimeOriginal is absent
    const r2 = resolvePhotoUtc({
      dateTimeOriginal: '2026:06:21 13:10:00',
      gpsDateStamp: '2026:06:21',
      gpsTimeStamp: [17, 10, 0],
      lat: 44.0084,
      lon: -77.1406,
    });
    expect(r2.status === 'resolved' && r2.utcMethod).toBe('gpsTimestamp');

    // 3. GPS TZ lookup used when neither OffsetTimeOriginal nor GPSTimeStamp is present
    const r3 = resolvePhotoUtc({
      dateTimeOriginal: '2026:06:21 13:10:00',
      lat: 44.0084,
      lon: -77.1406,
    });
    expect(r3.status === 'resolved' && r3.utcMethod).toBe('gpsTimezoneLookup');
    expect(r3.status === 'resolved' && r3.utc).toBe('2026-06-21T17:10:00.000Z');
    expect(r3.status === 'resolved' && r3.tz).toBe('America/Toronto');

    // 4. deviceCapture for live camera shot
    const r4 = resolvePhotoUtc(
      {},
      { source: 'camera', captureInstant: new Date('2026-06-21T17:10:00.000Z') },
    );
    expect(r4.status === 'resolved' && r4.utcMethod).toBe('deviceCapture');
    expect(r4.status === 'resolved' && r4.utc).toBe('2026-06-21T17:10:00.000Z');
  });

  it('groups accepted photos into candidate spots within 15 m and compatible heading', async () => {
    const fixtures = loadFixtureEntries();
    const batch = await processIntakeFiles(fixtures.map((f) => f.entry));

    // Spot A: 01, 02, 03, 04, 05, 06, 08 (~7.8m), 18 (all Picton, within 15 m, compatible/absent heading)
    // Spot B: 09 (Picton, heading 15 deg vs 180 deg)
    // Spot C: 07 (London UK)
    // Spot D: 10 (Picton + 40 m north)
    expect(batch.groups).toHaveLength(4);

    const findGroupFor = (fileName: string) => {
      const item = batch.accepted.find((a) => a.record.fileName === fileName)!;
      return batch.groups.find((g) => g.photoIds.includes(item.record.photoId))!;
    };

    const groupA = findGroupFor('01_picton_summer_offset.jpg');
    expect(groupA.photoIds).toHaveLength(8);
    expect(findGroupFor('05_tz_lookup_summer_dst.jpg').groupId).toBe(groupA.groupId); // missing heading degrades cleanly
    expect(findGroupFor('08_spot_a_partner_8m.jpg').groupId).toBe(groupA.groupId);

    const groupB = findGroupFor('09_spot_opposite_heading.jpg');
    expect(groupB.groupId).not.toBe(groupA.groupId);
    expect(groupB.photoIds).toHaveLength(1);

    const groupC = findGroupFor('07_tz_lookup_london_bst.heic');
    expect(groupC.groupId).not.toBe(groupA.groupId);

    const groupD = findGroupFor('10_spot_far_40m_android.jpg');
    expect(groupD.groupId).not.toBe(groupA.groupId);

    // Direct unit check on missing heading degradation
    const directGroups = groupPhotosIntoCandidateSpots([
      {
        photoId: 'p1',
        fileName: 'a.jpg',
        mimeType: 'image/jpeg',
        utc: '2026-06-21T14:00:00Z',
        utcMethod: 'offsetTimeOriginal',
        utcConfidence: 0.98,
        lat: 44.0084,
        lon: -77.1406,
        headingDeg: 180,
        source: 'picker',
      },
      {
        photoId: 'p2',
        fileName: 'b.jpg',
        mimeType: 'image/jpeg',
        utc: '2026-06-21T15:00:00Z',
        utcMethod: 'gpsTimezoneLookup',
        utcConfidence: 0.85,
        lat: 44.00845,
        lon: -77.1406,
        source: 'picker',
      },
    ]);
    expect(directGroups).toHaveLength(1);
    expect(directGroups[0]?.photoIds).toEqual(['p1', 'p2']);
  });

  it('extracts camera orientation with horizon-relative pitch and creates deviceCapture records', () => {
    const iosSnap = extractCameraOrientationFromEvent({
      alpha: 120,
      beta: 90, // upright portrait facing horizon -> pitch 0
      gamma: -3.5,
      webkitCompassHeading: 185.2,
      webkitCompassAccuracy: 10,
    });
    expect(iosSnap.headingDeg).toBe(185.2);
    expect(iosSnap.headingConfidence).toBe(0.75);
    expect(iosSnap.devicePitchDeg).toBe(0);
    expect(iosSnap.deviceRollDeg).toBe(-3.5);

    const androidAbsSnap = extractCameraOrientationFromEvent({
      alpha: 90, // 360 - 90 = 270 deg (West)
      beta: 125, // tilted 35 deg above horizon -> +35
      gamma: 2,
      absolute: true,
    });
    expect(androidAbsSnap.headingDeg).toBe(270);
    expect(androidAbsSnap.headingConfidence).toBe(0.7);
    expect(androidAbsSnap.devicePitchDeg).toBe(35);

    const relativeOnly = extractCameraOrientationFromEvent({
      alpha: 90,
      beta: 45, // tilted 45 deg down -> -45
      gamma: 0,
      absolute: false,
    });
    expect(relativeOnly.headingDeg).toBeUndefined();
    expect(relativeOnly.devicePitchDeg).toBe(-45);

    const camItem = createCameraCaptureItem({
      blob: new Blob(['fake'], { type: 'image/jpeg' }),
      captureInstant: new Date('2026-06-21T17:10:00.000Z'),
      lat: 44.0084,
      lon: -77.1406,
      orientation: iosSnap,
    });
    expect(camItem.record.source).toBe('camera');
    expect(camItem.record.utcMethod).toBe('deviceCapture');
    expect(camItem.record.tz).toBe('America/Toronto');
    expect(camItem.record.headingDeg).toBe(185.2);
    expect(camItem.record.devicePitchDeg).toBe(0);
  });

  it('produces plain, jargon-free single-sentence rejection messages for every reason code', () => {
    const reasons: PhotoRejectionReason[] = [
      'stripped_exif',
      'missing_timestamp',
      'missing_location',
      'unsupported_format',
      'corrupt_file',
    ];
    for (const reason of reasons) {
      const msg = getRejectionMessage(reason);
      expect(msg.length).toBeGreaterThan(15);
      expect(msg.endsWith('.')).toBe(true);
      expect(msg).not.toMatch(/\b(exif|utc|mime|gpsimgdirection|metadata)\b/i);
    }
  });

  it('tracks the 4 metadata survival flags across accepted, pending, and rejected photos, logs structured diagnostics, and summarizes batches', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const fixtures = loadFixtureEntries();
    const batch = await processIntakeFiles(fixtures.map((f) => f.entry));

    // Verify console.info diagnostic payload
    const diagCall = infoSpy.mock.calls.find(
      (call) => call[0] === '[SunSpot intake diagnostic]',
    );
    infoSpy.mockRestore();

    expect(diagCall).toBeDefined();
    const payload = diagCall?.[1] as {
      summary: string;
      totals: Record<string, number>;
      photos: Array<Record<string, unknown>>;
    };
    expect(payload.summary).toContain('GPS: 13/18 survived');
    expect(payload.totals.total).toBe(18);
    expect(payload.totals.gpsSurvived).toBe(13);
    expect(payload.totals.dateTimeOriginalSurvived).toBe(12);
    expect(payload.totals.offsetTimeOriginalSurvived).toBe(5);
    expect(payload.totals.gpsImgDirectionSurvived).toBe(9);
    expect(payload.photos).toHaveLength(18);
    // Ensure no raw image bytes were logged
    expect(JSON.stringify(payload)).not.toContain('"bytes"');

    // Verify per-photo survival flags across accepted, pending, and rejected fixtures
    expect(batch.survival).toHaveLength(18);
    const byName = new Map(batch.survival.map((s) => [s.fileName, s]));

    // Accepted with all 4 tags
    expect(byName.get('01_picton_summer_offset.jpg')).toMatchObject({
      source: 'picker',
      status: 'accepted',
      utcMethod: 'offsetTimeOriginal',
      gpsSurvived: true,
      dateTimeOriginalSurvived: true,
      offsetTimeOriginalSurvived: true,
      gpsImgDirectionSurvived: true,
    });

    // Accepted via GPS timestamp without DateTimeOriginal or OffsetTimeOriginal
    expect(byName.get('04_gps_stamp_no_dto.heic')).toMatchObject({
      source: 'picker',
      status: 'accepted',
      utcMethod: 'gpsTimestamp',
      gpsSurvived: true,
      dateTimeOriginalSurvived: false,
      offsetTimeOriginalSurvived: false,
      gpsImgDirectionSurvived: true,
    });

    // Pending (DST ambiguous)
    expect(byName.get('11_dst_ambiguous_fallback.jpg')).toMatchObject({
      source: 'picker',
      status: 'pending',
      gpsSurvived: true,
      dateTimeOriginalSurvived: true,
      offsetTimeOriginalSurvived: false,
      gpsImgDirectionSurvived: false,
    });

    // Rejected but partial EXIF tags survived before rejection
    expect(byName.get('14_missing_location.jpg')).toMatchObject({
      source: 'picker',
      status: 'rejected',
      rejectionReason: 'missing_location',
      gpsSurvived: false,
      dateTimeOriginalSurvived: true,
      offsetTimeOriginalSurvived: true,
      gpsImgDirectionSurvived: false,
    });

    expect(byName.get('15_missing_timestamp.jpg')).toMatchObject({
      source: 'picker',
      status: 'rejected',
      rejectionReason: 'missing_timestamp',
      gpsSurvived: true,
      dateTimeOriginalSurvived: false,
      offsetTimeOriginalSurvived: false,
      gpsImgDirectionSurvived: false,
    });

    // Stripped / corrupt / unsupported
    expect(byName.get('12_stripped_whatsapp.jpg')).toMatchObject({
      status: 'rejected',
      rejectionReason: 'stripped_exif',
      gpsSurvived: false,
      dateTimeOriginalSurvived: false,
      offsetTimeOriginalSurvived: false,
      gpsImgDirectionSurvived: false,
    });
    expect(byName.get('16_corrupt_truncated.jpg')).toMatchObject({
      status: 'rejected',
      rejectionReason: 'corrupt_file',
      gpsSurvived: false,
      dateTimeOriginalSurvived: false,
      offsetTimeOriginalSurvived: false,
      gpsImgDirectionSurvived: false,
    });

    // Verify summarizePickerSurvival on both IntakeBatchResult and IntakeReportRow[]
    const fromBatch = summarizePickerSurvival(batch);
    const fromReport = summarizePickerSurvival(batch.report);
    expect(fromBatch.total).toBe(18);
    expect(fromBatch.accepted).toBe(11);
    expect(fromBatch.pending).toBe(1);
    expect(fromBatch.rejected).toBe(6);
    expect(fromBatch.gpsSurvived).toBe(13);
    expect(fromBatch.dateTimeOriginalSurvived).toBe(12);
    expect(fromBatch.offsetTimeOriginalSurvived).toBe(5);
    expect(fromBatch.gpsImgDirectionSurvived).toBe(9);
    expect(fromReport.textReport).toBe(fromBatch.textReport);
    expect(fromBatch.textReport).toContain('GPS: 13/18');
    expect(fromBatch.textReport).toContain('DateTimeOriginal: 12/18');
    expect(fromBatch.textReport).toContain('OffsetTimeOriginal: 5/18');
    expect(fromBatch.textReport).toContain('GPSImgDirection: 9/18');
    expect(fromBatch.textReport).toContain('14_missing_location.jpg');
  });

  it('accepts valid phone JPEGs with trailing bytes/trailers after EOI (0xFF 0xD9) while still rejecting JPEGs missing EOI', async () => {
    const fixtures = loadFixtureEntries();
    const base = fixtures.find(
      (f) => f.item.fileName === '01_picton_summer_offset.jpg',
    )!.entry.data as Uint8Array;

    // Append simulated Android/Pixel Motion Photo / vendor trailer + zero padding after 0xFF 0xD9
    const trailer = new TextEncoder().encode('ftypmp42\x00\x00\x00\x00MotionPhotoTrailer');
    const withTrailer = new Uint8Array(base.length + trailer.length);
    withTrailer.set(base, 0);
    withTrailer.set(trailer, base.length);

    // Truncated JPEG >= 24 bytes with SOI + header bytes but no 0xFF 0xD9 EOI marker
    const missingEoi = new Uint8Array(40);
    missingEoi.set([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x10], 0);

    const batch = await processIntakeFiles([
      { data: withTrailer, fileName: 'pixel_motion_photo.jpg', mimeType: 'image/jpeg' },
      { data: missingEoi, fileName: 'truncated_no_eoi.jpg', mimeType: 'image/jpeg' },
    ]);

    expect(batch.accepted).toHaveLength(1);
    expect(batch.accepted[0]?.record.fileName).toBe('pixel_motion_photo.jpg');
    expect(batch.accepted[0]?.record.utc).toBe('2026-06-21T17:10:00.000Z');
    expect(batch.accepted[0]?.record.utcMethod).toBe('offsetTimeOriginal');

    expect(batch.rejected).toHaveLength(1);
    expect(batch.rejected[0]).toMatchObject({
      fileName: 'truncated_no_eoi.jpg',
      reasonCode: 'corrupt_file',
    });
  });

  it('accepts GPS-stripped photos with activeSpot fallback, preserves gpsSurvived=false, and still rejects missing timestamps', async () => {
    const fixtures = loadFixtureEntries();
    const missingLocWithOffset = fixtures.find(
      (f) => f.item.fileName === '14_missing_location.jpg',
    )!.entry;
    const missingTimeWithGps = fixtures.find(
      (f) => f.item.fileName === '15_missing_timestamp.jpg',
    )!.entry;
    const strippedWhatsapp = fixtures.find(
      (f) => f.item.fileName === '12_stripped_whatsapp.jpg',
    )!.entry;

    // Android picker stripped GPS and OffsetTimeOriginal, leaving DateTimeOriginal only
    const androidDtoOnlyBytes = buildJpeg({
      make: 'Samsung',
      model: 'Galaxy S23 Ultra',
      dateTimeOriginal: '2026:06:21 14:30:00',
    });

    const activeSpot = {
      id: 'spot-patio',
      lat: 44.0084,
      lon: -77.1406,
      label: 'Back patio',
    };

    // 1. Without activeSpot: missing_location rejection behaves identically to before
    const withoutSpot = await processIntakeFiles([missingLocWithOffset]);
    expect(withoutSpot.accepted).toHaveLength(0);
    expect(withoutSpot.rejected).toHaveLength(1);
    expect(withoutSpot.rejected[0]).toMatchObject({
      fileName: '14_missing_location.jpg',
      reasonCode: 'missing_location',
    });
    expect(withoutSpot.survival[0]?.gpsSurvived).toBe(false);

    // 2. With activeSpot set: GPS-stripped photos with DateTimeOriginal (with and without OffsetTimeOriginal) are accepted
    const withSpot = await processIntakeFiles(
      [
        missingLocWithOffset,
        {
          data: androidDtoOnlyBytes,
          fileName: 'android_picker_dto_only.jpg',
          mimeType: 'image/jpeg',
        },
        missingTimeWithGps,
        strippedWhatsapp,
      ],
      { activeSpot },
    );

    expect(withSpot.accepted).toHaveLength(2);
    expect(withSpot.rejected).toHaveLength(2);

    const acceptedWithOffset = withSpot.accepted.find(
      (a) => a.record.fileName === '14_missing_location.jpg',
    );
    expect(acceptedWithOffset?.record).toMatchObject({
      utc: '2026-06-21T17:10:00.000Z',
      utcMethod: 'offsetTimeOriginal',
      tz: 'America/Toronto',
      lat: activeSpot.lat,
      lon: activeSpot.lon,
    });

    const acceptedDtoOnly = withSpot.accepted.find(
      (a) => a.record.fileName === 'android_picker_dto_only.jpg',
    );
    expect(acceptedDtoOnly?.record).toMatchObject({
      utc: '2026-06-21T18:30:00.000Z',
      utcMethod: 'gpsTimezoneLookup',
      tz: 'America/Toronto',
      lat: activeSpot.lat,
      lon: activeSpot.lon,
    });

    // gpsSurvived MUST remain false when EXIF GPS was absent in the file itself
    const offsetSurvival = withSpot.survival.find(
      (s) => s.fileName === '14_missing_location.jpg',
    );
    const dtoOnlySurvival = withSpot.survival.find(
      (s) => s.fileName === 'android_picker_dto_only.jpg',
    );
    expect(offsetSurvival).toMatchObject({
      status: 'accepted',
      gpsSurvived: false,
      dateTimeOriginalSurvived: true,
      offsetTimeOriginalSurvived: true,
    });
    expect(dtoOnlySurvival).toMatchObject({
      status: 'accepted',
      gpsSurvived: false,
      dateTimeOriginalSurvived: true,
      offsetTimeOriginalSurvived: false,
    });

    const dtoReportRow = withSpot.report.find(
      (r) => r.fileName === 'android_picker_dto_only.jpg',
    );
    expect(dtoReportRow?.gpsSurvived).toBe(false);
    expect(dtoReportRow?.lat).toBe(activeSpot.lat);
    expect(dtoReportRow?.lon).toBe(activeSpot.lon);

    // Grouped cleanly into 1 candidate spot
    expect(withSpot.groups).toHaveLength(1);
    expect(withSpot.groups[0]?.photoIds).toHaveLength(2);
    expect(withSpot.groups[0]?.centerLat).toBeCloseTo(activeSpot.lat, 5);
    expect(withSpot.groups[0]?.centerLon).toBeCloseTo(activeSpot.lon, 5);

    // Photos with missing timestamp or stripped EXIF are still rejected
    expect(
      withSpot.rejected.find((r) => r.fileName === '15_missing_timestamp.jpg')?.reasonCode,
    ).toBe('missing_timestamp');
    expect(
      withSpot.rejected.find((r) => r.fileName === '12_stripped_whatsapp.jpg')?.reasonCode,
    ).toBe('stripped_exif');

    // 3. Explicit activeSpot.tz is honored when EXIF GPS is absent
    const explicitTzBatch = await processIntakeFiles(
      [
        {
          data: androidDtoOnlyBytes,
          fileName: 'explicit_tz.jpg',
          mimeType: 'image/jpeg',
        },
      ],
      {
        activeSpot: {
          lat: 44.0084,
          lon: -77.1406,
          tz: 'America/Winnipeg', // CDT = UTC-5 -> 14:30 local = 19:30Z
        },
      },
    );
    expect(explicitTzBatch.accepted).toHaveLength(1);
    expect(explicitTzBatch.accepted[0]?.record).toMatchObject({
      utc: '2026-06-21T19:30:00.000Z',
      tz: 'America/Winnipeg',
    });
  });
});
