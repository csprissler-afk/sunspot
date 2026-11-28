import type { CameraOrientationSnapshot } from './types';

export type DeviceOrientationEventLike = {
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
  absolute?: boolean;
  webkitCompassHeading?: number;
  webkitCompassAccuracy?: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function wrap360(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/**
 * Extract compass heading (`0 = north, clockwise`), horizon-relative pitch
 * (`0 = level horizon`, `+90 = zenith`, `-90 = nadir`), and roll from a
 * browser `DeviceOrientationEvent`.
 */
export function extractCameraOrientationFromEvent(
  event: DeviceOrientationEventLike,
  screenAngleDeg = 0,
): CameraOrientationSnapshot {
  let headingDeg: number | undefined;
  let headingConfidence: number | undefined;

  if (
    typeof event.webkitCompassHeading === 'number' &&
    Number.isFinite(event.webkitCompassHeading)
  ) {
    headingDeg = Number(wrap360(event.webkitCompassHeading).toFixed(1));
    const acc = event.webkitCompassAccuracy;
    headingConfidence = typeof acc === 'number' && Number.isFinite(acc) && acc > 25 ? 0.55 : 0.75;
  } else if (
    event.absolute === true &&
    typeof event.alpha === 'number' &&
    Number.isFinite(event.alpha)
  ) {
    headingDeg = Number(wrap360(360 - event.alpha + screenAngleDeg).toFixed(1));
    headingConfidence = 0.7;
  }

  let devicePitchDeg: number | undefined;
  if (typeof event.beta === 'number' && Number.isFinite(event.beta)) {
    devicePitchDeg = Number(clamp(event.beta - 90, -90, 90).toFixed(1));
  }

  let deviceRollDeg: number | undefined;
  if (typeof event.gamma === 'number' && Number.isFinite(event.gamma)) {
    deviceRollDeg = Number(clamp(event.gamma, -90, 90).toFixed(1));
  }

  return {
    headingDeg,
    headingConfidence,
    devicePitchDeg,
    deviceRollDeg,
  };
}

/** Request iOS 13+ `DeviceOrientationEvent` permission if exposed by the browser. */
export async function requestCompassPermissionIfNeeded(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const ctor = (
    window as unknown as {
      DeviceOrientationEvent?: { requestPermission?: () => Promise<'granted' | 'denied'> };
    }
  ).DeviceOrientationEvent;
  if (!ctor) return false;
  if (typeof ctor.requestPermission === 'function') {
    try {
      const result = await ctor.requestPermission();
      return result === 'granted';
    } catch {
      return false;
    }
  }
  return true;
}

/** Read a single geolocation fix in the browser (never throws; returns undefined if unavailable). */
export function readCurrentPositionOnce(
  timeoutMs = 5000,
): Promise<{ lat: number; lon: number } | undefined> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          resolve({ lat, lon });
        } else {
          resolve(undefined);
        }
      },
      () => resolve(undefined),
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 30_000 },
    );
  });
}

const COMPASS_LABELS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

/** Plain-language compass direction for UI badges (e.g. "Facing S"). */
export function describeHeadingPlain(headingDeg?: number): string | undefined {
  if (headingDeg === undefined || !Number.isFinite(headingDeg)) return undefined;
  const index = Math.round(wrap360(headingDeg) / 45) % 8;
  return `Facing ${COMPASS_LABELS[index]}`;
}
