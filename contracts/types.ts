/**
 * SunSpot shared data contracts (SPEC §7).
 *
 * Owned exclusively by the lead agent. Builders must not edit files in /contracts;
 * file a request in docs/contract-requests/<date>-<agent>.md instead.
 *
 * Units & conventions (see .agents/rules/project-rules.md):
 * - Angles: degrees (`Deg`), azimuth 0 = north, clockwise (0–360)
 * - Irradiance / power density: W/m² (`wM2`, `WM2`)
 * - Energy: kWh/m² (`KWhM2`)
 * - Internal timestamps: ISO 8601 UTC (`utc`, ending in `Z` or `+00:00`)
 * - Display times: local clock time in the spot's IANA timezone (`tz`), DST-aware
 */

export const HORIZON_MASK_BINS = 360 as const;

export type Spot = {
  id: string;
  lat: number;
  lon: number;
  elevM?: number;
  tz: string;
  heightAboveGroundM: number;
  /** Local ground slope in degrees (0 = flat). Ignored unless aspectDeg is also set. */
  slopeDeg?: number;
  /** Downhill aspect azimuth in degrees (0 = north, clockwise: 90 = east, 180 = south, 270 = west). */
  aspectDeg?: number;
};

export type ObservationKind = 'lit' | 'shaded' | 'edgeSample' | 'skyScan' | 'geodata';

export type LeafState = 'on' | 'off' | 'unknown';

export type OccluderKind =
  | 'terrain'
  | 'vegetation'
  | 'bare_all_year'
  | 'structure'
  | 'unknown';

export type Observation = {
  spotId: string;
  utc: string;
  sunAzDeg: number;
  sunElDeg: number;
  kind: ObservationKind;
  maskElDeg?: number; // for edgeSample / skyScan / geodata
  /** Optional ±half-width in degrees for sky-scan elevation readings (default ±2°). */
  maskElHalfWidthDeg?: number;
  azRangeDeg?: [number, number]; // bins this informs
  confidence: number; // 0–1
  leaf: LeafState;
  source: {
    photoId?: string;
    dataset?: string;
    scanMethod?: 'sweep' | 'manual-points';
    compassMethod?: 'sun-lock' | 'magnetic' | 'manual';
  };
  /**
   * Dominant occluder class for this observation:
   * - `'vegetation'` transmits in `leaf === 'off'` only
   * - `'bare_all_year'` (e.g., standing dead trees) transmits in both `leaf === 'on'` and `leaf === 'off'`
   * - `'terrain'`, `'structure'`, and `'unknown'` remain opaque (`τ = 0`) year-round.
   */
  occluder?: OccluderKind;
  /** Bare-earth terrain elevation angle floor (degrees) at this azimuth, when known. */
  terrainElDeg?: number;
};

export type HorizonMask = {
  spotId: string;
  leaf: 'on' | 'off';
  binDeg: 1;
  lo: number[]; // length 360
  hi: number[]; // length 360
  /**
   * Optional length-360 occluder class per 1° bin:
   * `'vegetation'` transmits in `leaf === 'off'` only; `'bare_all_year'` transmits
   * in both `'on'` and `'off'`; `'terrain'`, `'structure'`, and `'unknown'` stay opaque (`τ = 0`).
   */
  occluder?: OccluderKind[];
  /** Optional length-360 bare-earth terrain horizon floor (degrees) per 1° bin. */
  terrainElDeg?: number[];
};

export type SunCategory = 'full sun' | 'part sun' | 'shade' | 'uncertain';

export type DayResult = {
  date: string;
  directSunH: [number, number]; // [min, max] from mask interval
  intervals: { start: string; end: string }[]; // local clock time
  energyKWhM2: { clear: number; typical?: number };
  peakWM2: number;
  peakAt: string;
  dliMol?: number;
  series: { t: string; wM2: number; lit: boolean | null }[]; // 5-min steps
  category: SunCategory;
};

// --- Phase 1 module boundary types (engine & photo intake) ---

export type WeekSunSummary = {
  weekStart: string; // YYYY-MM-DD (local date in spot.tz)
  directSunH: [number, number]; // [min, max] hours
};

export type SeasonSummary = {
  spotId: string;
  fromDate: string; // YYYY-MM-DD
  toDate: string; // YYYY-MM-DD
  directSunH: [number, number]; // [seasonMin, seasonMax] hours
  weeks: WeekSunSummary[];
};

export type UtcResolutionMethod =
  | 'offsetTimeOriginal'
  | 'gpsTimestamp'
  | 'gpsTimezoneLookup'
  | 'deviceCapture'
  | 'userProvided';

export type PhotoRecord = {
  photoId: string;
  fileName: string;
  mimeType: string;
  utc: string; // ISO 8601 Z
  utcMethod: UtcResolutionMethod;
  utcConfidence: number; // 0–1
  tz?: string; // IANA timezone if resolved
  lat?: number;
  lon?: number;
  headingDeg?: number; // 0 = north, clockwise
  headingConfidence?: number; // 0–1
  devicePitchDeg?: number;
  deviceRollDeg?: number;
  source: 'camera' | 'picker';
};

export type PhotoRejectionReason =
  | 'missing_timestamp'
  | 'missing_location'
  | 'stripped_exif'
  | 'unsupported_format'
  | 'corrupt_file';

export type PhotoRejection = {
  fileName: string;
  reasonCode: PhotoRejectionReason;
  userMessage: string; // one plain sentence telling the user what to do next
};

export type SpotCandidateGroup = {
  groupId: string;
  photoIds: string[];
  centerLat?: number;
  centerLon?: number;
  meanHeadingDeg?: number;
};
