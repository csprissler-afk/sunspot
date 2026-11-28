import type { PhotoRecord, PhotoRejection } from '@contracts/types';
import { parseImageMetadata, type ImageByteInput } from './exifParser';
import { evaluateImageRejection } from './rejection';
import { groupPhotosIntoCandidateSpots } from './spotGrouper';
import { lookupTimezoneFromGps } from './timezone';
import type {
  CameraOrientationSnapshot,
  IntakeBatchResult,
  IntakePhotoItem,
  IntakeReportRow,
  PendingTimezoneConfirmation,
} from './types';
import { resolvePhotoUtc } from './utcResolver';

export type IntakeInputEntry =
  | ImageByteInput
  | {
      data: ImageByteInput;
      fileName?: string;
      mimeType?: string;
    };

export type ProcessIntakeOptions = {
  createPreviewUrls?: boolean;
  idPrefix?: string;
};

let idCounter = 0;

function nextPhotoId(prefix = 'photo'): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function createLocalPreviewUrl(
  input: ImageByteInput,
  thumbnailBytes?: Uint8Array,
): string | undefined {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return undefined;
  }
  if (thumbnailBytes && thumbnailBytes.byteLength > 0) {
    const copy = new Uint8Array(thumbnailBytes.byteLength);
    copy.set(thumbnailBytes);
    return URL.createObjectURL(new Blob([copy.buffer], { type: 'image/jpeg' }));
  }
  if (input instanceof Blob) {
    return URL.createObjectURL(input);
  }
  return undefined;
}

function derivePickerHeadingConfidence(headingDeg?: number, headingRef?: string): number | undefined {
  if (headingDeg === undefined) return undefined;
  return headingRef?.toUpperCase() === 'T' ? 0.75 : 0.65;
}

/**
 * Process selected/dropped photo files strictly on-device.
 * Never performs any network request or upload.
 */
export async function processIntakeFiles(
  entries: readonly IntakeInputEntry[],
  options: ProcessIntakeOptions = {},
): Promise<IntakeBatchResult> {
  const accepted: IntakePhotoItem[] = [];
  const rejected: PhotoRejection[] = [];
  const pending: PendingTimezoneConfirmation[] = [];
  const report: IntakeReportRow[] = [];

  for (const entry of entries) {
    const isWrapped =
      typeof entry === 'object' &&
      entry !== null &&
      'data' in entry &&
      !(entry instanceof Uint8Array);
    const data = isWrapped ? entry.data : entry;
    const override = isWrapped
      ? { fileName: entry.fileName, mimeType: entry.mimeType }
      : undefined;

    const parsed = await parseImageMetadata(data, override);
    const rejection = evaluateImageRejection(parsed);
    if (rejection) {
      rejected.push(rejection);
      report.push({
        fileName: parsed.fileName,
        mimeType: parsed.mimeType,
        status: 'rejected',
        reasonCode: rejection.reasonCode,
        userMessage: rejection.userMessage,
      });
      continue;
    }

    const photoId = nextPhotoId(options.idPrefix);
    const previewUrl = options.createPreviewUrls
      ? createLocalPreviewUrl(data, parsed.thumbnailBytes)
      : undefined;

    const utcRes = resolvePhotoUtc(parsed.raw, { source: 'picker' });

    if (utcRes.status === 'resolved') {
      const headingConfidence = derivePickerHeadingConfidence(
        parsed.raw.headingDeg,
        parsed.raw.headingRef,
      );
      const record: PhotoRecord = {
        photoId,
        fileName: parsed.fileName,
        mimeType: parsed.mimeType,
        utc: utcRes.utc,
        utcMethod: utcRes.utcMethod,
        utcConfidence: utcRes.utcConfidence,
        tz: utcRes.tz,
        lat: parsed.raw.lat,
        lon: parsed.raw.lon,
        headingDeg: parsed.raw.headingDeg,
        headingConfidence,
        source: 'picker',
      };
      accepted.push({
        record,
        previewUrl,
        clockSkewWarning: utcRes.clockSkewWarning,
      });
      report.push({
        fileName: record.fileName,
        mimeType: record.mimeType,
        status: 'accepted',
        utc: record.utc,
        utcMethod: record.utcMethod,
        utcConfidence: record.utcConfidence,
        tz: record.tz,
        lat: record.lat,
        lon: record.lon,
        headingDeg: record.headingDeg,
      });
      continue;
    }

    if (utcRes.status === 'needs_user_confirmation') {
      const headingConfidence = derivePickerHeadingConfidence(
        parsed.raw.headingDeg,
        parsed.raw.headingRef,
      );
      const pendingItem: PendingTimezoneConfirmation = {
        photoId,
        fileName: parsed.fileName,
        mimeType: parsed.mimeType,
        localTimestamp: utcRes.localTimestamp,
        lat: parsed.raw.lat!,
        lon: parsed.raw.lon!,
        suggestedTz: utcRes.suggestedTz,
        candidateOffsets: utcRes.candidateOffsets,
        headingDeg: parsed.raw.headingDeg,
        headingConfidence,
        reason: utcRes.reason,
        promptMessage:
          utcRes.reason === 'dst_ambiguous'
            ? `This photo (${parsed.fileName}) was taken around when clocks fell back. Which time was it?`
            : `We couldn't tell the local time zone for ${parsed.fileName}. Please pick the closest region.`,
        previewUrl,
        raw: parsed.raw,
      };
      pending.push(pendingItem);
      report.push({
        fileName: parsed.fileName,
        mimeType: parsed.mimeType,
        status: 'pending',
        tz: utcRes.suggestedTz,
        lat: parsed.raw.lat,
        lon: parsed.raw.lon,
        headingDeg: parsed.raw.headingDeg,
        userMessage: pendingItem.promptMessage,
      });
      continue;
    }

    const fallbackRejection: PhotoRejection = {
      fileName: parsed.fileName,
      reasonCode: 'missing_timestamp',
      userMessage:
        "This photo doesn't say when it was taken, so try another photo or take a fresh one here.",
    };
    rejected.push(fallbackRejection);
    report.push({
      fileName: parsed.fileName,
      mimeType: parsed.mimeType,
      status: 'rejected',
      reasonCode: fallbackRejection.reasonCode,
      userMessage: fallbackRejection.userMessage,
    });
  }

  const groups = groupPhotosIntoCandidateSpots(accepted.map((a) => a.record));
  return { accepted, rejected, pending, groups, report };
}

/** Complete UTC resolution for a pending photo using explicit user confirmation (`userProvided`). */
export function resolvePendingPhoto(
  pending: PendingTimezoneConfirmation,
  confirmation: { offset?: string; tz?: string },
): IntakePhotoItem | undefined {
  const res = resolvePhotoUtc(pending.raw, {
    source: 'picker',
    userConfirmedOffset: confirmation.offset,
    userConfirmedTz: confirmation.tz ?? pending.suggestedTz,
  });
  if (res.status !== 'resolved') return undefined;

  const record: PhotoRecord = {
    photoId: pending.photoId,
    fileName: pending.fileName,
    mimeType: pending.mimeType,
    utc: res.utc,
    utcMethod: 'userProvided',
    utcConfidence: res.utcConfidence,
    tz: res.tz,
    lat: pending.lat,
    lon: pending.lon,
    headingDeg: pending.headingDeg,
    headingConfidence: pending.headingConfidence,
    source: 'picker',
  };

  return {
    record,
    previewUrl: pending.previewUrl,
  };
}

/** Create a `PhotoRecord` + local preview item from an in-app `getUserMedia` capture. */
export function createCameraCaptureItem(input: {
  blob: Blob;
  fileName?: string;
  captureInstant?: Date;
  lat?: number;
  lon?: number;
  orientation?: CameraOrientationSnapshot;
}): IntakePhotoItem {
  const captureInstant = input.captureInstant ?? new Date();
  const tz =
    (input.lat !== undefined && input.lon !== undefined
      ? lookupTimezoneFromGps(input.lat, input.lon)
      : undefined) ??
    Intl.DateTimeFormat().resolvedOptions().timeZone ??
    undefined;

  const photoId = nextPhotoId('cam');
  const fileName =
    input.fileName ?? `sunspot-${captureInstant.toISOString().replace(/[:.]/g, '-')}.jpg`;

  const record: PhotoRecord = {
    photoId,
    fileName,
    mimeType: input.blob.type || 'image/jpeg',
    utc: captureInstant.toISOString(),
    utcMethod: 'deviceCapture',
    utcConfidence: 0.95,
    tz,
    lat: input.lat,
    lon: input.lon,
    headingDeg: input.orientation?.headingDeg,
    headingConfidence: input.orientation?.headingConfidence,
    devicePitchDeg: input.orientation?.devicePitchDeg,
    deviceRollDeg: input.orientation?.deviceRollDeg,
    source: 'camera',
  };

  const previewUrl = createLocalPreviewUrl(input.blob);
  return { record, previewUrl };
}

/** Format a human-readable per-file report showing resolved UTC and resolution method. */
export function formatUtcResolutionReport(rows: readonly IntakeReportRow[]): string {
  const header =
    '| File | MIME | Status | Resolved UTC | UTC Method | Confidence | Notes |\n|---|---|---|---|---|---|---|';
  const lines = rows.map((row) => {
    const conf = row.utcConfidence !== undefined ? row.utcConfidence.toFixed(2) : '-';
    const note = row.reasonCode ? `${row.reasonCode}: ${row.userMessage ?? ''}` : row.tz ?? '-';
    return `| ${row.fileName} | ${row.mimeType} | ${row.status} | ${row.utc ?? '-'} | ${row.utcMethod ?? '-'} | ${conf} | ${note} |`;
  });
  return [header, ...lines].join('\n');
}
