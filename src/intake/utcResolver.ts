import type { UtcResolutionMethod } from '@contracts/types';
import {
  formatWallClockString,
  lookupTimezoneFromGps,
  parseWallClockParts,
  resolveLocalWallClockInTz,
  resolveWallClockWithOffset,
} from './timezone';
import type { RawExifMetadata } from './types';

export type UtcResolveResult =
  | {
      status: 'resolved';
      utc: string;
      utcMethod: UtcResolutionMethod;
      utcConfidence: number;
      tz?: string;
      clockSkewWarning?: string;
    }
  | {
      status: 'needs_user_confirmation';
      reason: 'dst_ambiguous' | 'tz_lookup_unavailable';
      localTimestamp: string;
      suggestedTz?: string;
      candidateOffsets?: string[];
    }
  | {
      status: 'unresolvable';
    };

export type UtcResolveOptions = {
  source?: 'camera' | 'picker';
  captureInstant?: Date;
  userConfirmedOffset?: string;
  userConfirmedTz?: string;
  fallbackLocation?: {
    lat: number;
    lon: number;
    tz?: string;
  };
};

function parseGpsTimestampUtc(
  gpsDateStamp?: string,
  gpsTimeStamp?: [number, number, number] | string,
): string | undefined {
  if (!gpsDateStamp || gpsTimeStamp === undefined) return undefined;

  const dateMatch = /^(\d{4})[:-](\d{2})[:-](\d{2})$/.exec(gpsDateStamp.trim());
  if (!dateMatch) return undefined;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);

  let hour = 0;
  let minute = 0;
  let secondFloat = 0;

  if (Array.isArray(gpsTimeStamp) && gpsTimeStamp.length >= 3) {
    hour = Math.trunc(gpsTimeStamp[0]);
    minute = Math.trunc(gpsTimeStamp[1]);
    secondFloat = gpsTimeStamp[2];
  } else if (typeof gpsTimeStamp === 'string') {
    const timeMatch = /^(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(gpsTimeStamp.trim());
    if (!timeMatch) return undefined;
    hour = Number(timeMatch[1]);
    minute = Number(timeMatch[2]);
    secondFloat = Number(timeMatch[3]);
  } else {
    return undefined;
  }

  if (
    !Number.isFinite(hour) ||
    !Number.isFinite(minute) ||
    !Number.isFinite(secondFloat) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    secondFloat < 0 ||
    secondFloat >= 60
  ) {
    return undefined;
  }

  const wholeSecond = Math.floor(secondFloat);
  const ms = Math.round((secondFloat - wholeSecond) * 1000);
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, wholeSecond, ms));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return undefined;
  }
  return dt.toISOString();
}

/**
 * Resolve UTC ISO 8601 (`Z`) in strict fallback order:
 * 1. `offsetTimeOriginal` (`DateTimeOriginal` + `OffsetTimeOriginal`)
 * 2. `gpsTimestamp` (`GPSDateStamp` + `GPSTimeStamp`)
 * 3. `gpsTimezoneLookup` (`DateTimeOriginal` + offline GPS timezone lookup)
 * 4. `deviceCapture` (for live in-app camera captures)
 * 5. `userProvided` (explicit user timezone/offset confirmation)
 */
export function resolvePhotoUtc(
  raw: RawExifMetadata,
  options: UtcResolveOptions = {},
): UtcResolveResult {
  const localRaw = raw.dateTimeOriginal ?? raw.dateTimeDigitized ?? raw.createDate;
  const localParts = localRaw ? parseWallClockParts(localRaw, raw.subSecTimeOriginal) : undefined;
  const hasExifGps =
    raw.lat !== undefined &&
    raw.lon !== undefined &&
    Number.isFinite(raw.lat) &&
    Number.isFinite(raw.lon);
  const exifGpsTz = hasExifGps ? lookupTimezoneFromGps(raw.lat!, raw.lon!) : undefined;
  const hasFallbackLocation =
    options.fallbackLocation !== undefined &&
    Number.isFinite(options.fallbackLocation.lat) &&
    Number.isFinite(options.fallbackLocation.lon);
  const fallbackTz =
    !hasExifGps && hasFallbackLocation
      ? (options.fallbackLocation!.tz ??
        lookupTimezoneFromGps(options.fallbackLocation!.lat, options.fallbackLocation!.lon))
      : undefined;
  const gpsTz = exifGpsTz ?? fallbackTz;
  const hasLocationForTz = hasExifGps || hasFallbackLocation;

  // 1. OffsetTimeOriginal (+ DateTimeOriginal)
  const offsetRaw = raw.offsetTimeOriginal ?? raw.offsetTimeDigitized;
  if (raw.dateTimeOriginal && raw.offsetTimeOriginal) {
    const utc = resolveWallClockWithOffset(
      raw.dateTimeOriginal,
      raw.offsetTimeOriginal,
      raw.subSecTimeOriginal,
    );
    if (utc) {
      return {
        status: 'resolved',
        utc,
        utcMethod: 'offsetTimeOriginal',
        utcConfidence: 0.98,
        tz: gpsTz,
      };
    }
  } else if (localRaw && offsetRaw) {
    const utc = resolveWallClockWithOffset(localRaw, offsetRaw, raw.subSecTimeOriginal);
    if (utc) {
      return {
        status: 'resolved',
        utc,
        utcMethod: 'offsetTimeOriginal',
        utcConfidence: 0.96,
        tz: gpsTz,
      };
    }
  }

  // 2. GPSDateStamp + GPSTimeStamp (UTC atomic clock)
  const gpsUtc = parseGpsTimestampUtc(raw.gpsDateStamp, raw.gpsTimeStamp);
  if (gpsUtc) {
    let clockSkewWarning: string | undefined;
    let confidence = 0.95;

    if (localRaw && gpsTz) {
      const localCheck = resolveLocalWallClockInTz(localRaw, gpsTz, raw.subSecTimeOriginal);
      if (localCheck.utc) {
        const diffMs = Math.abs(Date.parse(gpsUtc) - Date.parse(localCheck.utc));
        if (diffMs > 15 * 60_000) {
          confidence = 0.8;
          clockSkewWarning =
            "Your camera's clock differed from satellite time, so we used the satellite time.";
        }
      }
    }

    return {
      status: 'resolved',
      utc: gpsUtc,
      utcMethod: 'gpsTimestamp',
      utcConfidence: confidence,
      tz: gpsTz,
      clockSkewWarning,
    };
  }

  // 5 (when explicitly confirmed by user for a pending photo)
  if (localRaw && (options.userConfirmedOffset || options.userConfirmedTz)) {
    if (options.userConfirmedOffset) {
      const utc = resolveWallClockWithOffset(
        localRaw,
        options.userConfirmedOffset,
        raw.subSecTimeOriginal,
      );
      if (utc) {
        return {
          status: 'resolved',
          utc,
          utcMethod: 'userProvided',
          utcConfidence: 0.65,
          tz: options.userConfirmedTz ?? gpsTz,
        };
      }
    }
    if (options.userConfirmedTz) {
      const res = resolveLocalWallClockInTz(
        localRaw,
        options.userConfirmedTz,
        raw.subSecTimeOriginal,
      );
      if (res.utc) {
        return {
          status: 'resolved',
          utc: res.utc,
          utcMethod: 'userProvided',
          utcConfidence: 0.65,
          tz: options.userConfirmedTz,
        };
      }
    }
  }

  // 3. DateTimeOriginal + timezone looked up from GPS coordinates (or activeSpot fallback)
  if (localRaw && localParts && hasLocationForTz) {
    if (!gpsTz) {
      return {
        status: 'needs_user_confirmation',
        reason: 'tz_lookup_unavailable',
        localTimestamp: formatWallClockString(localParts),
      };
    }

    const tzRes = resolveLocalWallClockInTz(localRaw, gpsTz, raw.subSecTimeOriginal);
    if (tzRes.ambiguousOffsets && tzRes.ambiguousOffsets.length > 1) {
      return {
        status: 'needs_user_confirmation',
        reason: 'dst_ambiguous',
        localTimestamp: formatWallClockString(localParts),
        suggestedTz: gpsTz,
        candidateOffsets: tzRes.ambiguousOffsets,
      };
    }
    if (tzRes.utc) {
      return {
        status: 'resolved',
        utc: tzRes.utc,
        utcMethod: 'gpsTimezoneLookup',
        utcConfidence: tzRes.nonexistent ? 0.65 : 0.85,
        tz: gpsTz,
      };
    }
  }

  // 4. Live in-app camera capture
  if (options.source === 'camera') {
    const instant = options.captureInstant ?? new Date();
    const deviceTz =
      gpsTz ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? undefined;
    return {
      status: 'resolved',
      utc: instant.toISOString(),
      utcMethod: 'deviceCapture',
      utcConfidence: 0.95,
      tz: deviceTz,
    };
  }

  // Fallback prompt if local time exists without GPS tz resolution
  if (localParts) {
    return {
      status: 'needs_user_confirmation',
      reason: 'tz_lookup_unavailable',
      localTimestamp: formatWallClockString(localParts),
      suggestedTz: gpsTz,
    };
  }

  return { status: 'unresolvable' };
}
