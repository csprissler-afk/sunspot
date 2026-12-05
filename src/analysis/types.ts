import type {
  DayResult,
  HorizonMask,
  LeafState,
  Observation,
  PhotoRecord,
  SeasonSummary,
  Spot,
  SunCategory,
} from '@contracts/types';

/** Raw decoded RGBA pixel buffer (row-major, 4 bytes per pixel). */
export type RgbImageData = {
  width: number;
  height: number;
  data: Uint8ClampedArray;
};

/** Normalized image coordinates in `[0, 1]` relative to image width/height. */
export type NormalizedPoint = {
  xNorm: number;
  yNorm: number;
};

/** Result of proposing the tapped spot inside another photo of the same spot. */
export type SpotProposal = {
  photoId: string;
  xNorm: number;
  yNorm: number;
  confidence: number; // 0..1
  needsConfirmation: boolean; // true when confidence < 0.7
  method: 'reference' | 'orb+zncc' | 'zncc-fallback';
  inlierCount: number;
  znccScore: number; // -1..1
};

/** Diagnostic features extracted by the classical luminance/chroma classifier. */
export type ClassicalFeatures = {
  patchMeanL: number;
  patchMeanA: number;
  patchMeanB: number;
  patchLogRB: number;
  patchSmoothStdL: number;
  patchRangeL: number;
  sceneLitCentroidL: number;
  sceneShadedCentroidL: number;
  sceneContrastL: number;
  sameMaterialDeltaL: number;
  isDappled: boolean;
  lowSceneContrast: boolean;
  litProbability: number;
};

/** Image-only lit/shaded classification result (before solar/mask binding). */
export type RawPixelClassification = {
  kind: 'lit' | 'shaded';
  isDappled: boolean;
  confidence: number; // 0..1 (< 0.5 when dappled or uncertain)
  features?: ClassicalFeatures;
  reason?: string;
};

/** Full Tier A classification result including a contract-compliant `Observation`. */
export type ClassificationResult = {
  kind: 'lit' | 'shaded';
  isDappled: boolean;
  confidence: number;
  observation: Observation;
  features?: ClassicalFeatures;
  reason?: string;
};

export type LeafScheduleMode = 'pec-default' | 'always-on' | 'always-off' | 'custom';

/** Seasonal leaf schedule configuration (default PEC: May 20 – Oct 20). */
export type LeafScheduleConfig = {
  mode: LeafScheduleMode;
  leafOnStartMmDd?: string; // e.g. '05-20'
  leafOnEndMmDd?: string; // e.g. '10-20'
};

/** Explicit opt-in consent configuration required before calling Gemini Vision. */
export type GeminiConsentRequest = {
  consentGranted: boolean;
  apiKey: string;
  model?: string;
  endpointBase?: string;
  cropSizePx?: number;
  timeoutMs?: number;
};

/** EXIF/GPS-free cropped image bytes ready for optional Gemini inspection. */
export type ExifFreeCropPayload = {
  bytes: Uint8Array;
  base64: string;
  mimeType: 'image/jpeg' | 'image/png';
  width: number;
  height: number;
};

export type BinSource =
  | 'none'
  | 'lidar'
  | 'photo'
  | 'photo+lidar'
  | 'photo-override'
  | 'skyscan';

export type LeafMaskProvenanceCounts = {
  noneBins: number;
  lidarOnlyBins: number;
  photoOnlyBins: number;
  photoAndLidarBins: number;
  photoOverrideBins: number;
  skyScanBins: number;
};

export type MaskProvenance = {
  on: BinSource[]; // length 360
  off: BinSource[]; // length 360
  onCounts: LeafMaskProvenanceCounts;
  offCounts: LeafMaskProvenanceCounts;
  lidarOnlyBins: number;
  photoOnlyBins: number;
  photoAndLidarBins: number;
  photoOverrideBins: number;
  skyScanBins: number;
  datasetLabel?: string;
  summary: string;
};

export type StructureAlignmentCheck = {
  comparedBins: number;
  medianAbsDiffDeg: number;
  maxAbsDiffDeg: number;
  medianSignedDiffDeg: number;
  discrepancyThresholdDeg: number;
  needsAlignmentCheck: boolean;
};

export type LidarPriorInput = {
  leafOnMask?: HorizonMask;
  leafOffMask?: HorizonMask;
  combinedMask?: HorizonMask;
  datasetLabel?: string;
};

export type ParsedLidarPrior = {
  spotId?: string;
  spotLabel?: string;
  tz?: string;
  elevM?: number;
  slopeDeg?: number;
  aspectDeg?: number;
  leafOnMask?: HorizonMask;
  leafOffMask?: HorizonMask;
  combinedMask?: HorizonMask;
  datasetLabel: string;
};

export type MaskConflict = {
  binDeg: number;
  existingKind: 'lit' | 'shaded' | 'lidar';
  incomingKind: 'lit' | 'shaded' | 'edgeSample' | 'skyScan';
  sunElDeg: number;
  resolution: 'kept-higher-confidence' | 'widened' | 'photo-override';
};

export type ApplyObservationsOptions = {
  minConfidence?: number; // default 0.5
  azSpreadDeg?: number; // default 0 (single 1-deg bin unless specified)
  unknownLeafPolicy?: 'ignore' | 'both' | 'on'; // default 'ignore'
  lidarPrior?: LidarPriorInput;
};

export type AppliedMasksResult = {
  leafOnMask: HorizonMask;
  leafOffMask: HorizonMask;
  appliedCount: number;
  ignoredLowConfidenceCount: number;
  ignoredNightCount: number;
  ignoredUnknownLeafCount: number;
  conflicts: MaskConflict[];
  provenance: MaskProvenance;
  structureAlignmentCheck?: StructureAlignmentCheck;
};

export type UnnarrowedBinInfo = {
  azDeg: number;
  loDeg: number;
  hiDeg: number;
  widthDeg: number;
};

export type SeasonalAdviceCluster = {
  azRangeDeg: [number, number];
  bins: number[];
  months: number[];
  times: string[];
  firstMeasurableMonth: number | null;
  firstMeasurableMonthName: string | null;
  advertisedPairs: Array<{ month: number; minuteOfDay: number; label: string }>;
};

export type SeasonalPhotoAdvice = {
  currentDate: string;
  hasGaps: boolean;
  canMeasureToday: boolean;
  todayTimes: string[];
  hasUnreachableTodayGaps: boolean;
  unreachableMonths: number[];
  unreachableTimes: string[];
  firstMeasurableMonth: number | null;
  firstMeasurableMonthName: string | null;
  clusters: SeasonalAdviceCluster[];
  adviceText: string;
};

export type HorizonCoverageReport = {
  hasEnoughPhotos: boolean;
  maxAllowedWidthDeg: number;
  crossedBinsCount: number;
  narrowedBinsCount: number;
  coverageFraction: number;
  medianWidthDeg: number;
  worstWidthDeg: number;
  unnarrowedBins: UnnarrowedBinInfo[];
  crossedBins?: number[];
  suggestedWindowsPlain: string[];
  seasonalAdvice: SeasonalPhotoAdvice;
};

export type AnalyzedPhotoInput = {
  photo: PhotoRecord;
  image: RgbImageData;
  proposal: SpotProposal;
  classical: ClassificationResult;
  gemini?: ClassificationResult;
  leafOverride?: LeafState;
};

export type BuildSeasonViewModelOptions = {
  year?: number;
  seasonFromDate?: string;
  seasonToDate?: string;
  representativeDate?: string;
  currentDate?: string;
  forceLeaf?: 'on' | 'off';
  clearnessRatioOverride?: number;
  provenance?: MaskProvenance;
  structureAlignmentCheck?: StructureAlignmentCheck;
};

/** Growing-season + representative day view model powering the Result Card. */
export type SeasonViewModel = {
  spot: Spot;
  season: SeasonSummary;
  representativeDate: string;
  day: DayResult;
  dayMin: DayResult;
  dayMax: DayResult;
  dayRangeWidthH: number;
  isDayTooUncertain: boolean;
  seasonRangeWidthH: number;
  seasonMaskUncertaintyH: number;
  isSeasonTooUncertain: boolean;
  missingPhotoTimes: string[];
  seasonMissingPhotoTimes: string[];
  dayTypicalEnergyKWhM2: number;
  dayMinTypicalEnergyKWhM2: number;
  dayMaxTypicalEnergyKWhM2: number;
  dayClearnessKt: number;
  dayTypicalDliMol: number;
  dayMinTypicalDliMol: number;
  dayMaxTypicalDliMol: number;
  skyVisiblePct: number;
  svfValue: number;
  effectiveSvfValue: number;
  effectiveSkyVisiblePct: number;
  hasLeafOffVegetationRange: boolean;
  dayLeaf?: 'on' | 'off';
  daySeriesFiltered?: boolean[];
  daySeasonalAdvice: SeasonalPhotoAdvice;
  provenance?: MaskProvenance;
  uses2022SurveyOnSunPath: boolean;
  surveySunPathBinsCount: number;
  surveyNoticeText?: string;
  structureAlignmentCheck?: StructureAlignmentCheck;
  seasonHasUncertainty: boolean;
  dayHasUncertainty: boolean;
  coverage: HorizonCoverageReport;
  plantAnswerTitle: string;
  plantAnswerDetail: string;
  overallCategory: SunCategory;
};

export type SeasonWorkerRequest = {
  id: number;
  spot: Spot;
  leafOnMask: HorizonMask;
  leafOffMask: HorizonMask;
  options?: BuildSeasonViewModelOptions;
};

export type SeasonWorkerResponse =
  | { id: number; ok: true; viewModel: SeasonViewModel }
  | { id: number; ok: false; error: string };

/** Single ground-truth sampled point for shadow benchmark evaluation. */
export type BenchmarkPointSample = {
  imageId: string;
  xNorm: number;
  yNorm: number;
  xPx: number;
  yPx: number;
  groundTruth: 'lit' | 'shaded';
  subset: 'interior' | 'edge';
};

export type ConfusionMatrix = {
  total: number;
  evaluated: number;
  abstained: number;
  abstentionRate: number;
  tp: number; // lit predicted lit
  fn: number; // lit predicted shaded
  fp: number; // shaded predicted lit
  tn: number; // shaded predicted shaded
  accuracyAll: number;
  accuracyNonAbstained: number;
  precisionLit: number;
  recallLit: number;
  f1Lit: number;
  precisionShaded: number;
  recallShaded: number;
  f1Shaded: number;
  balancedAccuracy: number;
};

export type BenchmarkEvalSummary = {
  classifierName: string;
  interiorCount: number;
  edgeCount: number;
  interiorMatrix: ConfusionMatrix;
  edgeAbstentionRate: number;
  edgeAbstained: number;
};
