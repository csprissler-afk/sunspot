import type {
  DayResult,
  HorizonMask,
  LeafState,
  Observation,
  OccluderKind,
  Spot,
} from '../../contracts/types.ts';

export type { OccluderKind };

/**
 * Supported horizontal coordinate reference systems for `SurfaceGrid`:
 * - `'local-enu'`: true-north local East-North-Up tangent plane in metres relative to `(anchorLat, anchorLon)`
 * - `'epsg3979'`: NAD83(CSRS) / Canada Atlas Lambert (LCC 2SP, CGVD2013/GRS80 metres)
 */
export type SurfaceGridCrs = 'local-enu' | 'epsg3979';

/**
 * Compact 2D elevation raster consumed by `maskFromSurface` / `analyzeSurface`.
 * Pixel `(col, row)` has cell center at:
 * - `x = originXM + col * cellSizeM` (East in ENU, or X in EPSG:3979)
 * - `y = originYM - row * cellSizeM` (North in ENU, or Y in EPSG:3979)
 */
export type SurfaceGrid = {
  width: number;
  height: number;
  cellSizeM: number;
  originXM: number;
  originYM: number;
  anchorLat: number;
  anchorLon: number;
  crs: SurfaceGridCrs;
  data: Float32Array | number[];
  nodataValue?: number;
  datasetId?: string;
};

/**
 * Configurable assumptions for projecting a raw lidar baseline into seasonal/future bounds.
 * All defaults are `0` (raw measured surface only) and never presented as observed lidar facts.
 */
export type SurfacePriorAssumptions = {
  /** ASSUMPTION: extra vertical foliage crown envelope (m) when projecting leaf-on upper bound. */
  assumedLeafOnCrownExtraM: number;
  /** ASSUMPTION: extra vertical woody growth (m) since the 2022 lidar flight. */
  assumedGrowthSince2022M: number;
  /** Threshold (`DSM - DTM` in metres) above which a pixel is treated as woody canopy. */
  canopyThresholdM: number;
};

export type BuildingFootprintSource = 'nrcan-aeb' | 'osm' | 'synthetic';

export type BuildingFootprint = {
  id: string;
  source: BuildingFootprintSource;
  /** `rings[0]` = outer ring, `rings[1..]` = optional interior courtyard holes. */
  rings: Array<Array<{ lat: number; lon: number }>>;
  properties?: Record<string, string | number | null>;
};

export type BuildingFootprintCollection = {
  source: BuildingFootprintSource | 'none';
  fallbackReason?: string;
  datasetUrl?: string;
  fetchedAtUtc: string;
  bboxWgs84?: [number, number, number, number];
  footprints: BuildingFootprint[];
};

export type BareAllYearZone = {
  id: string;
  label?: string;
  ring: Array<{ lat: number; lon: number }>;
};

export type BareAllYearSectorTag = {
  spotId: string;
  startAzDeg: number;
  endAzDeg: number;
  label?: string;
};

export type BareAllYearZonesCollection = {
  zones: BareAllYearZone[];
  sectors: BareAllYearSectorTag[];
  updatedAtUtc?: string;
};

export type MaskFromSurfaceOptions = {
  /** Observer height above bare ground in metres (default `0.4`). */
  hEyeM?: number;
  /** Zone 1 local DSM ray-march radius in metres (default `100`). */
  radiusM?: number;
  /** Zone 2 far-field ray-march radius in metres (default `2000`). */
  terrainRadiusM?: number;
  /** Minimum radial distance (m) for bare-earth DTM terrain ray-marching (default `3.0`). */
  minTerrainDistanceM?: number;
  /** Minimum canopy height (`DSM - DTM`, m) required to count DSM steps within `minTerrainDistanceM` (default `1.5`). */
  nearCanopyMinM?: number;
  /** Local DTM plane-fit radius (m) for ground slope & aspect irradiance tilt (default `5.0`). */
  tiltRadiusM?: number;
  /** Optional 2 m mosaic DSM for Zone 2 (`radiusM..terrainRadiusM`). */
  farDsm?: SurfaceGrid;
  /** Optional 2 m mosaic DTM for Zone 2 (`radiusM..terrainRadiusM`) bare-earth terrain mask. */
  farDtm?: SurfaceGrid;
  /** Zone 1 radial step in metres (default `0.5`). */
  dsmStepM?: number;
  /** Zone 2 radial step in metres (default `2.0`). */
  dtmStepM?: number;
  /** Number of sub-rays across each 1° bin in Zone 1 (default `3`). */
  dsmSubRaysPerDeg?: number;
  /** Number of sub-rays across each 1° bin in Zone 2 (default `5`). */
  dtmSubRaysPerDeg?: number;
  /** Map-tapped spot horizontal uncertainty radius in metres (default `2.0`). */
  spotErrorM?: number;
  /** Raster horizontal pixel uncertainty size in metres (default `dsm.cellSizeM`). */
  pixelSizeM?: number;
  /** Conservative vertical error (m) on elevated DSM canopy/structures (default `0.30`). */
  dsmVerticalErrorM?: number;
  /** Conservative vertical error (m) on bare-earth DTM (default `0.05`). */
  dtmVerticalErrorM?: number;
  /** Apply spherical Earth curvature + k=1/7 atmospheric refraction on distant rays (default `true`). */
  includeEarthCurvature?: boolean;
  /** Leaf state tag on emitted `Observation[]`. Defaults strictly to `'unknown'`. */
  leafOverride?: LeafState;
  /** Human-readable provenance note explaining leaf state determination. */
  leafReason?: string;
  /** Configurable assumption overrides (all default to `0`). */
  assumptions?: Partial<SurfacePriorAssumptions>;
  /** Shorthand override for `assumptions.canopyThresholdM` (default `1.5` m above DTM). */
  canopyThresholdM?: number;
  /**
   * Max 3×3 DSM ordinary least-squares plane-fit RMS residual (m) for classifying an
   * elevated obstacle as a planar `'structure'` (100% opaque, default `0.20`).
   */
  structureMaxResidualM?: number;
  /**
   * Min 3×3 DSM ordinary least-squares plane-fit RMS residual (m) for classifying an
   * elevated obstacle with >= 7/9 valid elevated cells as `'vegetation'` (eligible for
   * leaf-off transmission, default `0.50`). Residuals in `(structureMaxResidualM, vegetationMinResidualM)`
   * classify conservatively as `'unknown'` (100% opaque).
   */
  vegetationMinResidualM?: number;
  /** Optional building footprints for authoritative `'structure'` vs `'vegetation'` classification. */
  buildingFootprints?: readonly BuildingFootprint[];
  /** Outward spatial buffer (m) around each building footprint polygon (default `1.0`). */
  buildingBufferM?: number;
  /** Provenance source label for `buildingFootprints` (e.g. `'nrcan-aeb'`, `'osm'`, `'none'`). */
  buildingFootprintsSource?: BuildingFootprintCollection['source'];
  /** Optional dead-tree polygon zones tagged `'bare_all_year'` (transmits in both leaf-on and leaf-off). */
  bareAllYearZones?: readonly BareAllYearZone[];
  /** Optional per-spot azimuth sectors tagged `'bare_all_year'` (wrap-safe `[startAzDeg, endAzDeg]`). */
  bareAllYearSectors?: readonly BareAllYearSectorTag[];
  /** Dataset identifier recorded on emitted `Observation.source.dataset`. */
  datasetId?: string;
  /** ISO 8601 UTC timestamp for emitted `Observation.utc`. */
  utc?: string;
};

export type DominantHorizonZone = 'dsm-100m' | 'dsm-2km' | 'dtm-fallback' | 'none';

export type AzimuthHorizonBin = {
  azDeg: number;
  /** Zone 1 (<=100 m) DSM horizon elevation angle (deg, clamped >= 0). */
  dsmLocalElDeg: number;
  /** Combined Zone 1 + Zone 2 DSM horizon elevation angle (deg, clamped >= 0). */
  combinedElDeg: number;
  /** Bare-earth DTM-only horizon elevation angle across Zone 1 + Zone 2 (deg, clamped >= 0). */
  terrainElDeg: number;
  /** Unclamped bare-earth DTM horizon angle (may be < 0 on descending terrain). */
  terrainRawElDeg: number;
  /** Lower geometric bound (deg) from pixel discretization + ±2 m spot error. */
  loDeg: number;
  /** Upper geometric bound (deg) from pixel discretization + ±2 m spot error. */
  hiDeg: number;
  /** Lower bound (deg) on DTM-only terrain horizon. */
  terrainLoDeg: number;
  /** Upper bound (deg) on DTM-only terrain horizon. */
  terrainHiDeg: number;
  dominantZone: DominantHorizonZone;
  obstacleDistM: number | null;
  obstacleHeightAboveSpotM: number | null;
  /** Authoritative occluder class (terrain-first, then footprint + buffer vs vegetation); only `'vegetation'` transmits in leaf-off. */
  occluder: OccluderKind;
  /** Diagnostic 3×3 DSM OLS plane-fit RMS residual (m), or `null` for terrain/insufficient cells. */
  dsmRoughnessM: number | null;
  /** Diagnostic legacy 3×3 roughness-based occluder classification (for before-vs-after audit). */
  diagnosticRoughnessOccluder: OccluderKind;
};

export type CanopyHistogramBin = {
  label: string;
  minM: number;
  maxM: number | null;
  count: number;
  fraction: number;
};

export type CanopyHeightSummary = {
  radiusM: number;
  sampleCount: number;
  minM: number;
  medianM: number;
  p90M: number;
  maxM: number;
  meanM: number;
  woodyFractionPct: number;
  /** Max `DSM - DTM` within 2 m of spot center (flags overhead canopy drip line). */
  nearSpotCanopyM: number;
  negativeAnomalyCount: number;
  bins: CanopyHistogramBin[];
};

export type LocalTerrainTilt = {
  slopeDeg: number;
  /** Downhill slope normal azimuth in degrees (`0` = north, clockwise). */
  aspectDeg: number;
  sampleCount: number;
  radiusM: number;
  /** Count of DTM cells within `radiusM` excluded by buffered building footprints (diagnostic). */
  excludedBuildingCells?: number;
};

export type LowCanopySearchOptions = {
  maxSearchM?: number;
  maxCanopyM?: number;
  /** Radius in metres for counting low-canopy cells around input spot (default `5`). */
  countRadiusM?: number;
  /** Keep current spot if already below `maxCanopyM` with strong local clearance (default `true`). */
  keepIfClear?: boolean;
};

export type LowCanopySnapResult = {
  found: boolean;
  /** East shift in metres relative to input spot (`ΔE`). */
  snappedEastM: number;
  /** North shift in metres relative to input spot (`ΔN`). */
  snappedNorthM: number;
  snappedLat: number;
  snappedLon: number;
  shiftM: number;
  directionDeg: number;
  directionCompass: string;
  canopyBeforeM: number;
  canopyAfterM: number;
  lowCellsWithin5m: number;
};

export type SurfaceAnalysisResult = {
  spotId: string;
  spotGroundElevM: number;
  spotGroundSampleCount: number;
  hEyeM: number;
  localTilt: LocalTerrainTilt;
  /** Unfiltered DTM plane fit without building-footprint exclusions (retained as diagnostic). */
  localTiltRaw?: LocalTerrainTilt;
  /** 360 x 1 deg contract-compliant `geodata` observations (`leaf: 'unknown'` by default). */
  observations: Observation[];
  /** Leaf-on seeded horizon mask (`leaf: 'on'`, carrying `occluder` and `terrainElDeg`). */
  leafOnMask: HorizonMask;
  /** Leaf-off seeded horizon mask (`leaf: 'off'`, carrying `occluder` and `terrainElDeg`). */
  leafOffMask: HorizonMask;
  /** Combined Zone 1 (1 m DSM 100 m) + Zone 2 (2 m mosaic DSM 2 km) horizon mask. */
  combinedMask: HorizonMask;
  /** Separate bare-earth DTM-only horizon mask (1 m DTM >= 3 m + 2 m mosaic DTM 2 km). */
  terrainMask: HorizonMask;
  /** Zone 1 (<=100 m) 1 m DSM-only horizon mask. */
  dsmLocalMask: HorizonMask;
  /** Populated only when non-zero assumption margins are explicitly configured. */
  assumedLeafOnMask?: HorizonMask & { assumptionsApplied: true };
  bins: AzimuthHorizonBin[];
  canopySummary: CanopyHeightSummary;
  assumptions: SurfacePriorAssumptions & {
    leafState: LeafState;
    leafReason: string;
    spotErrorM: number;
    pixelSizeM: number;
    dsmVerticalErrorM: number;
    dtmVerticalErrorM: number;
    minTerrainDistanceM: number;
    nearCanopyMinM: number;
    structureMaxResidualM: number;
    vegetationMinResidualM: number;
    buildingBufferM: number;
    buildingFootprintsSource: string;
    buildingFootprintCount: number;
    bareAllYearZoneCount?: number;
    bareAllYearSectorCount?: number;
  };
};

export type GroundTruthSkyCondition = 'clear' | 'mostly-clear' | 'hazy';

export type GroundTruthLightMeterReading = {
  /** Local `HH:MM` when the light-meter reading was taken. */
  time?: string;
  /** Measurement unit label, e.g. `'lux'` (default `'lux'`). */
  unit?: string;
  /** Brightness reading in open unobstructed direct sun (`> 0`). */
  openReading: number;
  /** Brightness reading under bare deciduous canopy (`>= 0`). */
  underCanopyReading: number;
  /** Optional shaded-sensor diffuse reading (`>= 0`, strictly `< openReading`). */
  ambientShadeReading?: number;
};

export type LightMeterCalibrationMethod =
  | 'diffuse-subtracted'
  | 'clear-sky-deconvolved'
  | 'raw-ratio';

export type LightMeterCalibrationResult = {
  method: LightMeterCalibrationMethod;
  unit: string;
  time: string | null;
  openReading: number;
  underCanopyReading: number;
  ambientShadeReading: number | null;
  rawRatio: number;
  tauBeamEst: number;
  defaultTauBeam: number;
  deltaVsDefault: number;
  directBeamFracEst?: number;
  clearSkyDniCosZWM2?: number;
  clearSkyDhiWM2?: number;
  effectiveDiffuseSvf?: number;
  note: string;
};

/**
 * Clear-day observed transition record stored in gitignored `data/ground-truth.json`.
 * Supports two observed timestamps for each transition (arrival and departure).
 */
export type GroundTruthEntry = {
  id: string;
  spotId: string;
  /** Local civil date `YYYY-MM-DD` in `spot.tz`. */
  date: string;
  arrival?: {
    /** Local `HH:MM` when first dappled sunlight hits the spot through branches. */
    firstDappled?: string;
    /** Local `HH:MM` when clear direct sun / sharp shadow establishes at the spot. */
    clearSun?: string;
  };
  departure?: {
    /** Local `HH:MM` when clear direct sun / sharp shadow ends at the spot. */
    clearSunEnds?: string;
    /** Local `HH:MM` when last dappled sunlight disappears from the spot. */
    lastDappled?: string;
  };
  skyCondition: GroundTruthSkyCondition;
  lightMeter?: GroundTruthLightMeterReading;
  notes?: string;
  loggedAtUtc?: string;
};

export type TransitionComparisonStatus =
  | 'consistent with bare-branch transmission'
  | 'earlier than window'
  | 'later than window'
  | 'matches single observation'
  | 'offset from single observation'
  | 'no direct sun predicted'
  | 'no observation recorded';

export type TransitionComparison = {
  predictedTime: string | null;
  predictedEarliestTime: string | null;
  predictedLatestTime: string | null;
  dappledObservedTime: string | null;
  clearSunObservedTime: string | null;
  /** `predictedMin - observedDappledMin` (positive = model predicts later). */
  errVsDappledMin: number | null;
  /** `predictedMin - observedClearSunMin` (positive = model predicts later). */
  errVsClearSunMin: number | null;
  /** Implied horizon angle delta (`sunElDeg - maskElDeg`) at observed dappled timestamp. */
  impliedElDeltaVsDappledDeg: number | null;
  /** Implied horizon angle delta (`sunElDeg - maskElDeg`) at observed clear-sun timestamp. */
  impliedElDeltaVsClearSunDeg: number | null;
  /** True when predicted time (or `[earliest, latest]` band) sits between dappled and clear-sun times. */
  consistentWithBareBranchTransmission: boolean;
  /** True when observed clear-sun or window overlaps predicted `[earliest, latest]` uncertainty band. */
  withinPredictedUncertaintyBand: boolean;
  status: TransitionComparisonStatus;
};

export type GroundTruthComparison = {
  entry: GroundTruthEntry;
  predictedDay: DayResult;
  predictedIntervals: { start: string; end: string }[];
  arrival: TransitionComparison;
  departure: TransitionComparison;
  lightMeterCalibration?: LightMeterCalibrationResult;
};

export type SunHorizonPlotSeries = {
  label: string;
  points: { azDeg: number; elDeg: number }[];
};

export type HorizonPlotOptions = {
  subtitle?: string;
  sunPaths?: SunHorizonPlotSeries[];
  showTerrainOnly?: boolean;
  width?: number;
  height?: number;
};

export type CanopyMapSpotInput = Spot & { label?: string };

export type CanopyMapOptions = {
  title?: string;
  spanM?: number;
  gpsRingRadiusM?: number;
  maxSnapSearchM?: number;
  maxCanopyM?: number;
  buildingFootprints?: readonly BuildingFootprint[];
  buildingBufferM?: number;
  bareAllYearZones?: readonly BareAllYearZone[];
  width?: number;
  height?: number;
};

export type SpotSevenDayRow = {
  date: string;
  sunriseToSunset: string;
  predictedArrive: string | null;
  predictedLeave: string | null;
  earliestArrive: string | null;
  latestLeave: string | null;
  directSunH: [number, number];
  clearEnergyKWhM2: number;
  filteredArrive: string | null;
  filteredLeave: string | null;
  filteredHours: number;
  clearEnergyRangeKWhM2: [number, number];
  clearDliRangeMol: [number, number];
  statusLabel?: string;
};

/** Note: Google Solar API `hourlyShade` (bit `day-1` of band `hour` in raster `month-1`) is deferred as a future optional benchmark once an API key is available. */
export type DeferredSolarBenchmarkSpot = Spot;
