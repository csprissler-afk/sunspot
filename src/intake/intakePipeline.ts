import type {
  PhotoRecord,
  PhotoRejection,
  PhotoRejectionReason,
  UtcResolutionMethod,
} from '@contracts/types';
import { parseImageMetadata, type ImageByteInput } from './exifParser';
import { evaluateImageRejection } from './rejection';
import { groupPhotosIntoCandidateSpots } from './spotGrouper';
import { lookupTimezoneFromGps } from './timezone';
import type {
  ActiveSpotLocation,
  CameraOrientationSnapshot,
  IntakeBatchResult,
  IntakePhotoItem,
  IntakeReportRow,
  ParsedImageMetadata,
  PendingTimezoneConfirmation,
  PickerMetadataSurvival,
  PickerSurvivalSummary,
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
  activeSpot?: ActiveSpotLocation;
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

function getSafeUserAgent(): string | undefined {
  if (typeof navigator === 'undefined') return undefined;
  return typeof navigator.userAgent === 'string' && navigator.userAgent.length > 0
    ? navigator.userAgent
    : undefined;
}

function buildSurvivalRecord(
  parsed: ParsedImageMetadata,
  status: 'accepted' | 'pending' | 'rejected',
  outcome: {
    utcMethod?: UtcResolutionMethod;
    rejectionReason?: PhotoRejectionReason;
  } = {},
): PickerMetadataSurvival {
  return {
    fileName: parsed.fileName,
    mimeType: parsed.mimeType,
    fileSizeBytes: parsed.sizeBytes,
    source: 'picker',
    gpsSurvived: parsed.raw.lat !== undefined && parsed.raw.lon !== undefined,
    dateTimeOriginalSurvived: Boolean(parsed.raw.dateTimeOriginal),
    offsetTimeOriginalSurvived: Boolean(parsed.raw.offsetTimeOriginal),
    gpsImgDirectionSurvived: parsed.raw.headingDeg !== undefined,
    status,
    ...(outcome.utcMethod !== undefined ? { utcMethod: outcome.utcMethod } : {}),
    ...(outcome.rejectionReason !== undefined
      ? { rejectionReason: outcome.rejectionReason }
      : {}),
  };
}

function toSurvivalRecord(row: PickerMetadataSurvival | IntakeReportRow): PickerMetadataSurvival {
  const rejectionReason =
    'rejectionReason' in row
      ? row.rejectionReason
      : 'reasonCode' in row
        ? row.reasonCode
        : undefined;
  return {
    fileName: row.fileName,
    mimeType: row.mimeType,
    fileSizeBytes: row.fileSizeBytes,
    source: row.source,
    gpsSurvived: row.gpsSurvived,
    dateTimeOriginalSurvived: row.dateTimeOriginalSurvived,
    offsetTimeOriginalSurvived: row.offsetTimeOriginalSurvived,
    gpsImgDirectionSurvived: row.gpsImgDirectionSurvived,
    status: row.status,
    ...(row.utcMethod !== undefined ? { utcMethod: row.utcMethod } : {}),
    ...(rejectionReason !== undefined ? { rejectionReason } : {}),
  };
}

/**
 * Compute per-tag survival counts and a plain-text copyable diagnostic summary
 * (containing no raw image bytes or network payloads).
 */
export function summarizePickerSurvival(
  input: IntakeBatchResult | readonly (PickerMetadataSurvival | IntakeReportRow)[],
): PickerSurvivalSummary {
  const sourceRows = Array.isArray(input)
    ? input
    : (input as IntakeBatchResult).survival ?? (input as IntakeBatchResult).report;
  const rows = sourceRows.map(toSurvivalRecord);

  let accepted = 0;
  let pending = 0;
  let rejected = 0;
  let gpsSurvived = 0;
  let dateTimeOriginalSurvived = 0;
  let offsetTimeOriginalSurvived = 0;
  let gpsImgDirectionSurvived = 0;

  for (const row of rows) {
    if (row.status === 'accepted') accepted += 1;
    else if (row.status === 'pending') pending += 1;
    else rejected += 1;

    if (row.gpsSurvived) gpsSurvived += 1;
    if (row.dateTimeOriginalSurvived) dateTimeOriginalSurvived += 1;
    if (row.offsetTimeOriginalSurvived) offsetTimeOriginalSurvived += 1;
    if (row.gpsImgDirectionSurvived) gpsImgDirectionSurvived += 1;
  }

  const total = rows.length;
  const userAgent = getSafeUserAgent();
  const mark = (ok: boolean) => (ok ? '✓' : '✗');

  const lines: string[] = [
    'SunSpot Intake Metadata Diagnostic',
    ...(userAgent ? [`User-Agent: ${userAgent}`] : []),
    `Totals (${total} photos): accepted=${accepted}, pending=${pending}, rejected=${rejected}`,
    `Tag survival: GPS: ${gpsSurvived}/${total} · DateTimeOriginal: ${dateTimeOriginalSurvived}/${total} · OffsetTimeOriginal: ${offsetTimeOriginalSurvived}/${total} · GPSImgDirection: ${gpsImgDirectionSurvived}/${total}`,
  ];

  if (rows.length > 0) {
    lines.push('', 'Files:');
    for (const r of rows) {
      const outcome = r.utcMethod ?? r.rejectionReason ?? '-';
      lines.push(
        `- ${r.fileName} (${r.mimeType}, ${r.fileSizeBytes} B, ${r.source}) -> ${r.status} [${outcome}] | GPS:${mark(r.gpsSurvived)} DTO:${mark(r.dateTimeOriginalSurvived)} Offset:${mark(r.offsetTimeOriginalSurvived)} Heading:${mark(r.gpsImgDirectionSurvived)}`,
      );
    }
  }

  return {
    total,
    accepted,
    pending,
    rejected,
    gpsSurvived,
    dateTimeOriginalSurvived,
    offsetTimeOriginalSurvived,
    gpsImgDirectionSurvived,
    ...(userAgent ? { userAgent } : {}),
    rows,
    textReport: lines.join('\n'),
  };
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
  const survival: PickerMetadataSurvival[] = [];

  const activeSpot =
    options.activeSpot &&
    Number.isFinite(options.activeSpot.lat) &&
    Number.isFinite(options.activeSpot.lon) &&
    Math.abs(options.activeSpot.lat) <= 90 &&
    Math.abs(options.activeSpot.lon) <= 180
      ? options.activeSpot
      : undefined;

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
    const rejection = evaluateImageRejection(parsed, {
      allowMissingLocation: Boolean(activeSpot),
    });
    if (rejection) {
      const survivalRow = buildSurvivalRecord(parsed, 'rejected', {
        rejectionReason: rejection.reasonCode,
      });
      survival.push(survivalRow);
      rejected.push(rejection);
      report.push({
        fileName: parsed.fileName,
        mimeType: parsed.mimeType,
        fileSizeBytes: survivalRow.fileSizeBytes,
        source: survivalRow.source,
        status: 'rejected',
        reasonCode: rejection.reasonCode,
        userMessage: rejection.userMessage,
        gpsSurvived: survivalRow.gpsSurvived,
        dateTimeOriginalSurvived: survivalRow.dateTimeOriginalSurvived,
        offsetTimeOriginalSurvived: survivalRow.offsetTimeOriginalSurvived,
        gpsImgDirectionSurvived: survivalRow.gpsImgDirectionSurvived,
      });
      continue;
    }

    const photoId = nextPhotoId(options.idPrefix);
    const previewUrl = options.createPreviewUrls
      ? createLocalPreviewUrl(data, parsed.thumbnailBytes)
      : undefined;

    const hasExifGps =
      parsed.raw.lat !== undefined &&
      parsed.raw.lon !== undefined &&
      Number.isFinite(parsed.raw.lat) &&
      Number.isFinite(parsed.raw.lon);
    const effectiveLat = hasExifGps ? parsed.raw.lat : activeSpot?.lat;
    const effectiveLon = hasExifGps ? parsed.raw.lon : activeSpot?.lon;

    const utcRes = resolvePhotoUtc(parsed.raw, {
      source: 'picker',
      fallbackLocation: !hasExifGps ? activeSpot : undefined,
    });

    if (utcRes.status === 'resolved') {
      const survivalRow = buildSurvivalRecord(parsed, 'accepted', {
        utcMethod: utcRes.utcMethod,
      });
      survival.push(survivalRow);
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
        lat: effectiveLat,
        lon: effectiveLon,
        headingDeg: parsed.raw.headingDeg,
        headingConfidence,
        source: 'picker',
      };
      accepted.push({
        record,
        previewUrl,
        clockSkewWarning: utcRes.clockSkewWarning,
        fileSizeBytes: survivalRow.fileSizeBytes,
      });
      report.push({
        fileName: record.fileName,
        mimeType: record.mimeType,
        fileSizeBytes: survivalRow.fileSizeBytes,
        source: survivalRow.source,
        status: 'accepted',
        utc: record.utc,
        utcMethod: record.utcMethod,
        utcConfidence: record.utcConfidence,
        tz: record.tz,
        lat: record.lat,
        lon: record.lon,
        headingDeg: record.headingDeg,
        gpsSurvived: survivalRow.gpsSurvived,
        dateTimeOriginalSurvived: survivalRow.dateTimeOriginalSurvived,
        offsetTimeOriginalSurvived: survivalRow.offsetTimeOriginalSurvived,
        gpsImgDirectionSurvived: survivalRow.gpsImgDirectionSurvived,
      });
      continue;
    }

    if (utcRes.status === 'needs_user_confirmation') {
      const survivalRow = buildSurvivalRecord(parsed, 'pending');
      survival.push(survivalRow);
      const headingConfidence = derivePickerHeadingConfidence(
        parsed.raw.headingDeg,
        parsed.raw.headingRef,
      );
      const pendingItem: PendingTimezoneConfirmation = {
        photoId,
        fileName: parsed.fileName,
        mimeType: parsed.mimeType,
        localTimestamp: utcRes.localTimestamp,
        lat: effectiveLat!,
        lon: effectiveLon!,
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
        fileSizeBytes: survivalRow.fileSizeBytes,
        source: survivalRow.source,
        status: 'pending',
        tz: utcRes.suggestedTz,
        lat: effectiveLat,
        lon: effectiveLon,
        headingDeg: parsed.raw.headingDeg,
        userMessage: pendingItem.promptMessage,
        gpsSurvived: survivalRow.gpsSurvived,
        dateTimeOriginalSurvived: survivalRow.dateTimeOriginalSurvived,
        offsetTimeOriginalSurvived: survivalRow.offsetTimeOriginalSurvived,
        gpsImgDirectionSurvived: survivalRow.gpsImgDirectionSurvived,
      });
      continue;
    }

    const fallbackRejection: PhotoRejection = {
      fileName: parsed.fileName,
      reasonCode: 'missing_timestamp',
      userMessage:
        "This photo doesn't say when it was taken, so try another photo or take a fresh one here.",
    };
    const survivalRow = buildSurvivalRecord(parsed, 'rejected', {
      rejectionReason: fallbackRejection.reasonCode,
    });
    survival.push(survivalRow);
    rejected.push(fallbackRejection);
    report.push({
      fileName: parsed.fileName,
      mimeType: parsed.mimeType,
      fileSizeBytes: survivalRow.fileSizeBytes,
      source: survivalRow.source,
      status: 'rejected',
      reasonCode: fallbackRejection.reasonCode,
      userMessage: fallbackRejection.userMessage,
      gpsSurvived: survivalRow.gpsSurvived,
      dateTimeOriginalSurvived: survivalRow.dateTimeOriginalSurvived,
      offsetTimeOriginalSurvived: survivalRow.offsetTimeOriginalSurvived,
      gpsImgDirectionSurvived: survivalRow.gpsImgDirectionSurvived,
    });
  }

  if (survival.length > 0) {
    const summary = summarizePickerSurvival(survival);
    console.info('[SunSpot intake diagnostic]', {
      summary: `GPS: ${summary.gpsSurvived}/${summary.total} survived | DateTimeOriginal: ${summary.dateTimeOriginalSurvived}/${summary.total} | OffsetTimeOriginal: ${summary.offsetTimeOriginalSurvived}/${summary.total} | GPSImgDirection: ${summary.gpsImgDirectionSurvived}/${summary.total}`,
      totals: {
        total: summary.total,
        accepted: summary.accepted,
        pending: summary.pending,
        rejected: summary.rejected,
        gpsSurvived: summary.gpsSurvived,
        dateTimeOriginalSurvived: summary.dateTimeOriginalSurvived,
        offsetTimeOriginalSurvived: summary.offsetTimeOriginalSurvived,
        gpsImgDirectionSurvived: summary.gpsImgDirectionSurvived,
      },
      ...(summary.userAgent ? { userAgent: summary.userAgent } : {}),
      photos: summary.rows,
    });
  }

  const groups = groupPhotosIntoCandidateSpots(accepted.map((a) => a.record));
  return { accepted, rejected, pending, groups, report, survival };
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
  return { record, previewUrl, fileSizeBytes: input.blob.size };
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
