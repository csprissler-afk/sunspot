import type {
  PhotoRecord,
  PhotoRejection,
  PhotoRejectionReason,
  SpotCandidateGroup,
  UtcResolutionMethod,
} from '@contracts/types';

export type SupportedContainerFormat = 'jpeg' | 'heic' | 'png' | 'webp' | 'gif' | 'unknown';

export type RawExifMetadata = {
  dateTimeOriginal?: string;
  offsetTimeOriginal?: string;
  dateTimeDigitized?: string;
  offsetTimeDigitized?: string;
  createDate?: string;
  subSecTimeOriginal?: string;
  gpsDateStamp?: string;
  gpsTimeStamp?: [number, number, number] | string;
  lat?: number;
  lon?: number;
  headingDeg?: number;
  headingRef?: string;
  make?: string;
  model?: string;
  software?: string;
  userComment?: string;
  width?: number;
  height?: number;
};

export type ParsedImageMetadata = {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  format: SupportedContainerFormat;
  isCorrupt: boolean;
  isUnsupported: boolean;
  raw: RawExifMetadata;
  thumbnailBytes?: Uint8Array;
};

export type PendingTimezoneConfirmation = {
  photoId: string;
  fileName: string;
  mimeType: string;
  localTimestamp: string;
  lat: number;
  lon: number;
  suggestedTz?: string;
  candidateOffsets?: string[];
  headingDeg?: number;
  headingConfidence?: number;
  reason: 'dst_ambiguous' | 'tz_lookup_unavailable';
  promptMessage: string;
  previewUrl?: string;
  raw: RawExifMetadata;
};

export type IntakePhotoItem = {
  record: PhotoRecord;
  previewUrl?: string;
  clockSkewWarning?: string;
  fileSizeBytes?: number;
};

export type PickerMetadataSurvival = {
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  source: 'picker' | 'camera';
  gpsSurvived: boolean;
  dateTimeOriginalSurvived: boolean;
  offsetTimeOriginalSurvived: boolean;
  gpsImgDirectionSurvived: boolean;
  status: 'accepted' | 'pending' | 'rejected';
  utcMethod?: UtcResolutionMethod;
  rejectionReason?: PhotoRejectionReason;
};

export type PickerSurvivalSummary = {
  total: number;
  accepted: number;
  pending: number;
  rejected: number;
  gpsSurvived: number;
  dateTimeOriginalSurvived: number;
  offsetTimeOriginalSurvived: number;
  gpsImgDirectionSurvived: number;
  userAgent?: string;
  rows: PickerMetadataSurvival[];
  textReport: string;
};

export type IntakeReportRow = {
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  source: 'picker' | 'camera';
  status: 'accepted' | 'rejected' | 'pending';
  utc?: string;
  utcMethod?: UtcResolutionMethod;
  utcConfidence?: number;
  tz?: string;
  lat?: number;
  lon?: number;
  headingDeg?: number;
  reasonCode?: PhotoRejectionReason;
  userMessage?: string;
  gpsSurvived: boolean;
  dateTimeOriginalSurvived: boolean;
  offsetTimeOriginalSurvived: boolean;
  gpsImgDirectionSurvived: boolean;
};

export type IntakeBatchResult = {
  accepted: IntakePhotoItem[];
  rejected: PhotoRejection[];
  pending: PendingTimezoneConfirmation[];
  groups: SpotCandidateGroup[];
  report: IntakeReportRow[];
  survival: PickerMetadataSurvival[];
};

export type ActiveSpotLocation = {
  id?: string;
  lat: number;
  lon: number;
  tz?: string;
  label?: string;
};

export type CameraOrientationSnapshot = {
  headingDeg?: number;
  headingConfidence?: number;
  devicePitchDeg?: number;
  deviceRollDeg?: number;
};
