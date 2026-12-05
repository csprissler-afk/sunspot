# SunSpot Assumed Constants & Calibration Plan

This document inventories every assumed physical, empirical, geometric, and decision-threshold constant currently baked into SunSpot, where each lives in source code, and how we will calibrate it against field measurements (starting with clear-day Dec 9 observations and phone light-meter logs).

In the app UI, any Result Card figure under **Details** that depends on uncalibrated assumptions is explicitly labeled **`estimated`** (with bare-branch transmission also presented as an evergreen-to-deciduous range).

---

## 0. Measured Site Constants (Not Assumed)

- **Escarpment terrain horizon:** Terrain horizon is about **8° from SE to SW** (Glenora / Lake on the Mountain escarpment), **measured directly from NRCan HRDEM DTM (`3 m–2 km`)**, not assumed (`north-edge` / `corridor-north` terrain peak `7.6°`, `south-edge` / `corridor-south` `8.2°`).

---

## 1. Bare-Branch Vegetation & Year-Round Dead-Tree (`bare_all_year`) Transmission

| Constant | Current Default | Where Used | Physical Meaning | How We Will Calibrate It |
|---|---|---|---|---|
| `DEFAULT_LEAF_OFF_BEAM_TRANSMITTANCE` (`τ_beam`) | `0.40` | `src/engine/mask.ts`, `src/engine/day.ts`, `src/analysis/seasonPresenter.ts` | Fraction of direct-normal beam irradiance (`DNI`) passing through bare branches when `el > terrainElDeg`: applies to `'vegetation'` in `leaf === 'off'`, and **year-round** (`leaf === 'on'` and `'off'`) to `'bare_all_year'` (standing dead ash / leafless trees). Direct-sun category (`full >=6 h`, `part 3-6 h`, `shade <3 h`) remains strictly unobstructed direct sun, with summer filtered hours & DLI range shown alongside. | On clear leaf-off days (starting **Dec 9**) and under dead ash in summer, record paired phone light-meter readings (`openReading`, `underCanopyReading`, optional `ambientShadeReading`) at the spot and run `estimateTauBeamFromLightMeter` in `tools/geo/validateGroundTruth.ts` (`--meter-open`, `--meter-canopy`, `--meter-shade`, `--meter-time`). Compare inferred `τ_beam` across the wooded strips against `0.40`. |
| `DEFAULT_LEAF_OFF_DIFFUSE_TRANSMITTANCE` (`τ_diffuse`) | `0.50` | `src/engine/mask.ts` (`effectiveSvf`), `src/engine/day.ts`, `src/analysis/seasonPresenter.ts` | Fraction of sky diffuse irradiance (`DHI`) transmitting through bins between `terrainElDeg` and `maskEl` for `'vegetation'` when `leaf === 'off'` and **year-round** (`'on'` and `'off'`) for `'bare_all_year'`. | On uniform overcast days (or under hand-shaded pyranometer/light-meter dome blocking the solar disc), measure open-sky diffuse vs under-canopy diffuse brightness at multiple sky conditions and fit weighted `effectiveSvf`. |

---

## 2. Lidar DSM Occluder Classification & Canopy Thresholds

- **Active classifier (building footprints + `1.0 m` buffer):** Raised cells (`DSM − DTM >= 1.5 m`) inside an **NRCan Automatically Extracted Buildings** footprint (falling back to **OpenStreetMap** building footprints) plus a `1.0 m` horizontal buffer are classified as `'structure'` (100% opaque year-round); all other `DSM − DTM >= 1.5 m` cells are classified as `'vegetation'`.

| Constant | Current Default | Where Used | Physical Meaning | How We Will Calibrate It |
|---|---|---|---|---|
| `buildingBufferM` | `1.0 m` | `src/geodata/raymarch.ts` (`analyzeSurface`, `pointInBufferedFootprintsEnu`) | Horizontal expansion around NRCan/OSM building footprint polygons to capture roof eaves/overhangs and 1 m HRDEM raster quantization as `'structure'`. | Inspect `canopy-map-40m.svg` and compare tagged `'structure'` vs `'vegetation'` bins against site photos of houses/outbuildings near the corridor. |
| `canopyThresholdM` / `DEFAULT_NEAR_CANOPY_MIN_M` | `1.5 m` | `src/geodata/raymarch.ts` (`computeCanopyHistogram`, near-field `< 3 m` DSM gate, corridor snapping) | Minimum `DSM − DTM` height above bare earth counted as a blocking canopy/obstacle cell (ignoring grass, snow/stubble noise, and raised bed rims `< 1.5 m`). | Walk the strip with a tape measure / clinometer on low garden beds and brush edges; adjust if `1.0–1.5 m` shrubs cause early sun cutoff on Dec/winter low sun. |
| `DEFAULT_STRUCTURE_MAX_RESIDUAL_M` *(diagnostic only)* | `0.20 m` | `src/geodata/raymarch.ts` (`diagnosticRoughnessOccluder`) | Legacy 3×3 OLS plane-fit RMS ceiling retained strictly as a per-bin diagnostic (`dsmRoughnessM` / `diagnosticRoughnessOccluder`), not used for classification. | Kept for before-vs-after comparisons against building-footprint classification. |
| `DEFAULT_VEGETATION_MIN_RESIDUAL_M` *(diagnostic only)* | `0.50 m` | `src/geodata/raymarch.ts` (`diagnosticRoughnessOccluder`) | Legacy 3×3 OLS plane-fit RMS floor retained strictly as a diagnostic (`0.20–0.50 m` → `'unknown'` diagnostic). | Kept for before-vs-after comparisons against building-footprint classification. |

---

## 3. Lidar Crown, Growth, Horizon Uncertainty, & Eye Geometry

| Constant | Current Default | Where Used | Physical Meaning | How We Will Calibrate It |
|---|---|---|---|---|
| `assumedLeafOnCrownExtraM` | `0 m` | `src/geodata/raymarch.ts` (`SurfacePriorAssumptions`, `assumedLeafOnMask`) | Optional sensitivity margin added vertically above `canopyThresholdM` cells to account for uncaptured leaf-on outer foliage if Oct 2022 flight missed late foliage. Kept at `0 m` in baseline so assumptions stay explicit. | Compare observed leaf-on clear-sun arrival/departure vs leaf-on lidar predictions (`impliedElDeltaVsClearSunDeg`); translate residual `ΔEl` at obstacle distance `d` into effective crown overhang `d · tan(ΔEl)`. |
| `assumedGrowthSince2022M` | `0 m` | `src/geodata/raymarch.ts` (`SurfacePriorAssumptions`, `assumedLeafOnMask`) | Optional height growth increment from Oct 2022 HRDEM acquisition to present. Kept at `0 m` in baseline until measured. | Fit year-over-year `ΔEl` residuals from clear-sun ground-truth logs (`tools/geo/validateGroundTruth.ts`) on snapped spot positions across leaf-off and leaf-on seasons. |
| `DEFAULT_H_EYE_M` | `0.4 m` | `src/geodata/raymarch.ts` (`analyzeSurface`, `Spot.heightAboveGroundM`) | Default height of the target spot/seedling canopy above local bare earth (`3×3` DTM mean). Configurable per spot. | Measure actual planting height (`0 m` seedbed, `0.4 m` low bed, `1.5 m` trellis) at each test spot and record in `data/test-spots.json`. |
| `DEFAULT_MIN_TERRAIN_DIST_M` | `3.0 m` | `src/geodata/raymarch.ts` (`analyzeSurface` Zone 1) | Minimum distance before ray-marching bare-earth DTM so immediate `1 m` micro-bank slope variation doesn't create spurious terrain horizons. | Verified visually: dropping `< 3 m` DTM eliminated the `23.1°` south-bank artifact and converged all spots to the regional escarpment (`~7.6°–8.2°`). Cross-check against horizon clinometer sighting. |
| `DEFAULT_TILT_RADIUS_M` | `5.0 m` | `src/geodata/raymarch.ts` (`computeLocalTerrainTilt`) | Radius around the spot over which `1 m` DTM cells are plane-fitted for surface `slopeDeg` and `aspectDeg`. | Verify against a physical digital level / inclinometer across a `5 m` baseline at each bed; override `slopeDeg`/`aspectDeg` per raised bed if leveled artificially. |
| `EFFECTIVE_EARTH_RADIUS_M` | `7,430,000 m` | `src/geodata/raymarch.ts` (curvature drop `d² / (2R_eff)`) | Standard `k ≈ 1/7` refracted Earth radius applied out to `2 km` Zone 2 ray-march. | Only impacts sub-`0.1°` horizon angles beyond `1 km`; no field calibration needed. |

---

## 4. Clear-Sky, Typical Cloudiness, DLI, & Tilt Physics

| Constant | Current Default | Where Used | Physical Meaning | How We Will Calibrate It |
|---|---|---|---|---|
| `MONTHLY_LINKE_TURBIDITY` | `[2.60, 2.70, 2.90, 3.15, 3.40, 3.60, 3.70, 3.55, 3.25, 3.05, 2.85, 2.65]` (Jan–Dec) | `src/engine/clearsky.ts` | Monthly Ineichen Linke atmospheric turbidity (`AM = 2`) for ~44°N continental / Great Lakes airmass. | Compare open-sky clear-day noon irradiance / lux readings against `clearSky` predictions across winter vs humid midsummer days; support optional site turbidity override if smoky/hazy summers diverge. |
| `MONTHLY_TYPICAL_CLEAR_RATIO` (`Kt_typ / Kt_clr`) | `[0.48, 0.55, 0.59, 0.61, 0.65, 0.69, 0.72, 0.71, 0.66, 0.56, 0.44, 0.42]` (Jan–Dec) | `src/analysis/seasonPresenter.ts` (`getMonthlyClearnessRatio`) | Regional NASA POWER 20-year average ratio of actual all-sky daily insolation to clear-sky insolation at ~44°N. Scales `"Clear day"` down to `"Typical day (est., monthly average)"`. | Cross-check against local Environment Canada / nearby Belleville–Kingston solar/radiation climatology for any systematic monthly bias. |
| `DLI_MOL_PER_KWH` | `7.2 mol/kWh` | `src/engine/day.ts` | Converts broadband shortwave energy (`kWh/m²`) to Photosynthetically Active Radiation (`DLI`, `mol/m²/day`) assuming `~2.0 µmol/s` PAR photon flux per `W/m²` total solar (`2.0 × 3.6 = 7.2`). Slightly conservative for broadband open sky (~45% PAR energy fraction), and spectrally shifts slightly under canopy. | Keep as standard clear/open-sky conversion; optionally calibrate under-canopy spectral PAR-to-lux factor if a quantum PAR sensor is compared against broadband/lux readings. |
| `DEFAULT_GROUND_ALBEDO` | `0` | `src/engine/day.ts` (`EvaluateDayOptions`) | Conservative zero ground-reflected irradiance contribution `ρ · GHI · (1 - cos β)/2` on sloped beds. | Measure ground reflectance on grass (`~0.2`) vs dark mulch (`~0.08`) vs snow (`~0.6–0.8`) if sloped beds (`slopeDeg >= 10°`) sit in open winter sun. |
| `DEFAULT_DELTA_T_SEC` | `67.0 s` | `src/engine/spa.ts` | Terrestrial Time minus UT1 offset (`TT − UT1`), matching NREL SPA accuracy (`±0.006°`) around 2020–2030. | No field calibration needed (`1 s` ΔT shifts solar position by `< 0.004°`). |

---

## 5. Phenology, Photo Quality, & UI Decision Thresholds

| Constant | Current Default | Where Used | Physical Meaning | How We Will Calibrate It |
|---|---|---|---|---|
| `DEFAULT_PEC_LEAF_ON_START` / `END` | `'05-20'` / `'10-20'` | `src/analysis/leafSchedule.ts`, `src/analysis/seasonPresenter.ts` | Prince Edward County default deciduous canopy leaf-on / leaf-off calendar window. | Log actual bud-break (50% leaf expansion) and autumn leaf-drop (50% bare crown) dates at the property over spring/fall and expose preset adjustment if microclimate shifts by > 1 week. |
| `DEFAULT_GROWING_SEASON_START_MMDD` / `END` | `'05-01'` / `'09-30'` | `src/analysis/seasonPresenter.ts`, `src/analysis/maskUpdater.ts` | Growing-season summary window for full-sun vs part-sun vs shade planting classification. | Matches Frost-free / warm-crop outdoor window for Zone 5b/6a; keep aligned with regional horticultural guidance. |
| `DEFAULT_MIN_OBSERVATION_CONFIDENCE` | `0.5` | `src/analysis/maskUpdater.ts`, `src/analysis/classicalClassifier.ts` | Minimum classification confidence to update horizon bins (excludes mixed/dappled shadows `< 0.5`). | Evaluate false-lit/false-shaded error rate across confidence bins on real garden spot photos captured at the 3 test sites. |
| `DEFAULT_CLASSICAL_WEIGHTS` | `{ bias: 1.8, wCluster: 1.8, ... }` | `src/analysis/classicalClassifier.ts` | Logistic weights trained solely on `SBUTrainSample` (197 images) for on-device lit/shaded photo scoring. | Audit against real labelled garden-ground photos from our phone test corpus; recalibrate decision bias/weights only on an independent training split. |
| `DEFAULT_MAX_BIN_WIDTH_DEG` / `MAX_FACTUAL_UNCERTAINTY_H` | `5°` / `2.0 h` | `src/analysis/maskUpdater.ts`, `src/analysis/seasonPresenter.ts` | SPEC §2 coverage threshold (`hi - lo <= 5°` per crossed bin) and Result Card honesty cutoff (`<= 2.0 h` daily span before hiding single-value energy tiles). | UX-driven honesty invariants; adjust only if user field trials show confusion near the `2.0 h` cutoff. |

---

## 6. Tier C Sky Scan Sensor & Compass Assumptions

| Constant | Current Default | Where Used | Physical Meaning | How We Will Calibrate It |
|---|---|---|---|---|
| `DEFAULT_SKY_SCAN_HALF_WIDTH_DEG` | `±2.0°` | `src/intake/skyScan.ts`, `src/analysis/maskUpdater.ts` | Default half-width (`[el - 2°, el + 2°]`) emitted around phone pitch horizon trace (`skyScan`), accounting for handheld aim wobble and reticle alignment. | Compare repeat sky-scan sweeps against observed clear-day sun arrival/departure elevations (`el` error `≤ 2°` RMSE). |
| `DEFAULT_SCAN_MAX_GAP_INTERP_DEG` | `10°` | `src/intake/skyScan.ts` | Maximum azimuthal gap across which consecutive sweep samples are linearly interpolated into 1° skyline bins (wider gaps remain unscanned). | Verify sweep coverage continuity across panning speeds (~`5–15°/s`) on real phones. |
| `DEFAULT_PEC_MAGNETIC_DECLINATION_DEG` | `-12.0°` (`12° W`) | `src/intake/skyScan.ts` | Regional magnetic declination (~`12° W` in Prince Edward County) converting magnetic heading toward true north when `compassMethod === 'magnetic'`. | Optional 1-tap **Sun Lock** zeros true-north heading directly from solar azimuth when sunny; review-strip **heading nudge slider** lets users align stationary house landmarks (`'structure'`). |
| `DEFAULT_STRUCTURE_DISCREPANCY_DEG` | `5.0°` | `src/analysis/maskUpdater.ts` | Minimum sky-scan vs 2022 lidar elevation disagreement on `'structure'` (house/building) bins before flagging an alignment hint. Fast-changing `'vegetation'` bins override lidar silently without alignment alerts. | Validate on `corridor-south` and `corridor-north` sky scans against the static south house roofline. |
