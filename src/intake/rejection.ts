import type { PhotoRejection, PhotoRejectionReason } from '@contracts/types';
import type { ParsedImageMetadata, RawExifMetadata } from './types';

const REJECTION_MESSAGES: Record<PhotoRejectionReason, string> = {
  stripped_exif:
    "This photo has no date or location info, so it can't be used — try picking the original from your camera roll instead of a screenshot or shared copy.",
  missing_timestamp:
    "This photo doesn't say when it was taken, so try another photo or take a fresh one here.",
  missing_location:
    "This photo doesn't say where it was taken, so try the original from your camera roll or take a new photo at the spot.",
  unsupported_format:
    "This file type isn't supported yet, so please pick a JPEG or iPhone HEIC photo.",
  corrupt_file:
    "This photo couldn't be read, so please try picking it again or taking a new one.",
};

/** Return one plain, jargon-free actionable sentence for a rejection reason. */
export function getRejectionMessage(reasonCode: PhotoRejectionReason): string {
  return REJECTION_MESSAGES[reasonCode];
}

function hasAnyTimestamp(raw: RawExifMetadata): boolean {
  if (raw.dateTimeOriginal || raw.dateTimeDigitized || raw.createDate) {
    return true;
  }
  return Boolean(raw.gpsDateStamp && raw.gpsTimeStamp !== undefined);
}

function hasLocation(raw: RawExifMetadata): boolean {
  return raw.lat !== undefined && raw.lon !== undefined;
}

function looksLikeScreenshot(parsed: ParsedImageMetadata): boolean {
  const { fileName, format, raw } = parsed;
  const hasCameraIdentity = Boolean(raw.make || raw.model);
  const nameMatchesScreenshot = /screenshot|screen[\s_-]?shot|scrnshot/i.test(fileName);
  const tagMatchesScreenshot =
    /screenshot/i.test(raw.software ?? '') || /screenshot/i.test(raw.userComment ?? '');

  if (tagMatchesScreenshot && !hasCameraIdentity) return true;
  if (nameMatchesScreenshot && (!hasCameraIdentity || !hasLocation(raw))) return true;
  if ((format === 'png' || format === 'webp' || format === 'gif') && !hasLocation(raw)) {
    return true;
  }
  return false;
}

export type EvaluateRejectionOptions = {
  allowMissingLocation?: boolean;
};

/**
 * Determine whether an imported image lacks usable camera metadata and should be
 * rejected with a friendly, plain-language message.
 */
export function evaluateImageRejection(
  parsed: ParsedImageMetadata,
  options: EvaluateRejectionOptions = {},
): PhotoRejection | undefined {
  const makeRejection = (reasonCode: PhotoRejectionReason): PhotoRejection => ({
    fileName: parsed.fileName,
    reasonCode,
    userMessage: getRejectionMessage(reasonCode),
  });

  if (parsed.isUnsupported) {
    return makeRejection('unsupported_format');
  }
  if (parsed.isCorrupt) {
    return makeRejection('corrupt_file');
  }

  const hasTime = hasAnyTimestamp(parsed.raw);
  const hasLoc = hasLocation(parsed.raw);

  if (looksLikeScreenshot(parsed)) {
    return makeRejection('stripped_exif');
  }
  if (!hasTime && !hasLoc) {
    return makeRejection('stripped_exif');
  }
  if (!hasTime) {
    return makeRejection('missing_timestamp');
  }
  if (!hasLoc && !options.allowMissingLocation) {
    return makeRejection('missing_location');
  }

  return undefined;
}
