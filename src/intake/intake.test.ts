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
} from './index';
import { createFixtureSet } from './__fixtures__/generateFixtures';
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
});
