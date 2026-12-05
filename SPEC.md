# SunSpot — product & technical spec (v0.1)

**One question, answered in under a minute:** *"How much sun does this spot get?"*
A gardener stands at (or points at) a spot, gives the app a few photos, and gets hours of direct sun,
energy, peak intensity and a day graph. No maps, no 3D model shown to the user.

---

## 1. The core idea: a horizon mask (single source of truth)

Every input feeds one data structure: the **horizon mask** of the spot.

> `mask(A)` = the elevation angle (°) of the skyline seen from the spot, for each compass azimuth A (0–359°).
> The spot is in direct sun at time t **iff** `sun_elevation(t) > mask(sun_azimuth(t))`.

Why this instead of "measure shadow length":
- **It needs no scale.** The angle to the top of a 4 m hedge 6 m away is atan(4/6) = 33.7°, and that angle
  is all the answer needs. Metres only matter when checking against lidar or building heights.
- **No "vertical obstacle" assumption.** A lean doesn't matter. What counts is where the obstacle's top edge
  sits in the sky as seen from the spot.
- **It combines evidence from every source.** Photos, a sky scan, lidar and building data each narrow the same mask.
- **It's cheap to compute.** 360 numbers per spot, and a whole season takes milliseconds.

Each mask bin stores an interval `[lo, hi]`, starting at `[0, 90]` (unknown). Results are reported as
ranges until the bins along the sun's path are narrowed: *"5.5–6.5 h"* is honest, *"6.0 h"* is false precision.

**Seasonal masks.** Deciduous trees block in summer but not in April. Keep `mask_leaf_on` and `mask_leaf_off`.
Default for PEC: leaf-on from roughly May 20 to Oct 20. Tag each observation by date. The user can override the dates.

---

## 2. Part 1: Photo acquisition

| Source | MVP? | Notes |
|---|---|---|
| Take new photo in-app | ✅ | Show a "ghost" overlay of the previous photo so repeat shots line up (same framing means trivial registration) |
| Pick photos from album (multi-select) | ✅ | Works in a PWA |
| **Auto-scan album** for photos near the spot | Phase 4 | **Needs native access** (PhotoKit / MediaStore). A PWA cannot do it. Wrap with Capacitor |
| Upload single photo | ✅ | Same path as album pick |

**Metadata pitfalls (handle all of these):**
- `DateTimeOriginal` is local clock time with **no zone**. Use `OffsetTimeOriginal` if present, then
  `GPSDateStamp/GPSTimeStamp` (UTC), then fall back to a timezone looked up from GPS coordinates.
- A photo's clock can be wrong. If the timestamp disagrees with the shadow direction, flag it rather than trusting it.
- Screenshots and messaging-app forwards strip EXIF. Reject them with a friendly message.
- GPS accuracy is about ±5 m. **That is significant:** for a 4 m hedge, standing 6 m vs 11 m away gives
  a mask of 33.7° vs 20.0°. The spot location should be confirmed by a tap on an aerial image, not taken from raw GPS.
- `GPSImgDirection` (camera heading) is present on iPhones and often absent on Android, with ±5–15° accuracy.
  **The sun can serve as a compass:** the shadow direction in the photo plus the computed solar azimuth gives the heading.

**"Enough photos" rule:** stop asking once every mask bin the sun crosses in the user's season of interest
is narrowed to ≤ 5° width. That is about ±20 min of timing error, since the sun moves about 15° of azimuth per hour on average.

---

## 3. Part 2: Photo analysis (three tiers, simplest first)

### Tier A: Lit or shaded? (MVP, the workhorse)
The user taps the spot once. For each photo, classify whether that point is in direct sun.
Each answer is one observation `(sun_az, sun_el, lit: bool, confidence)`:
- lit → `hi(A) = min(hi(A), E)`
- shaded → `lo(A) = max(lo(A), E)`

No scale, no geometry, no verticality assumption. **Album photos from different months are very valuable**
because the sun's path differs (noon elevation here ranges 22.6° in Dec to 69.4° in Jun), so they fill different parts of the sky.
Spot re-identification: auto-propose its location in each photo (feature matching), and the user confirms with one tap.
Classifier: try a Gemini vision prompt on a crop around the marked point vs a classical luminance/chroma
test (shadow on grass is darker and bluer). Ship whichever scores better on the labelled test set.

### Tier B: Shadow-edge geometry (two photos of the same scene)
Gives a continuous skyline rather than single points. Model the obstacle as **an edge at height H**
(the top of a wall, hedge or treeline), not a vertical pole. The shadow edge is that top edge displaced by `H·cot(E)` along the
anti-solar azimuth, so two edges at two known sun positions give H and the edge's position.
- **Ground rectification:** a flat sheet of Letter paper (21.6 × 27.9 cm) is better than a ruler. Its 4 corners
  give a full ground-plane homography (perspective correction **and** scale). A ruler gives scale along one line only.
  Paper on grass is high contrast and easy to auto-detect.
- Output: mask samples with uncertainty, merged like Tier A.

### Tier C: Sky scan (primary on-site measurement)
Stand at the spot and sweep the phone along the skyline. Gyroscope and compass give the elevation of the obstacle tops directly
(the Solar Pathfinder / SunEye method), with a tap-to-mark vertex fallback for desktop browsers or jittery sensors.
- Default heading uses magnetic compass + regional declination (~12° W for PEC), with optional 1-tap **Sun Lock** (when sunny) and a **heading nudge slider** on the review strip.
- Supports tagging azimuth spans as live trees (`'vegetation'`), standing dead trees (`'bare_all_year'`, bare-branch transmission in every season), house/wall (`'structure'`), or open/ground (`'terrain'`).
- One visit, no waiting for the sun, works on cloudy days. Primary measurement flow when the user is physically at the spot.

---

## 4. Part 3: Geodata prior (low-confidence starting estimate)

**2022 HRDEM lidar is a low-confidence starting estimate:** drop a pin → ray-march the 2022 surface model for an instant baseline when no field data exists, and any sky scan, photo, or user observation **overrides lidar** in the affected azimuth bins. Canopy changes fast here (tree clearing, emerald ash borer standing dead ash), so lidar cannot be kept current.
- **Plain-language survey notice:** Whenever a spot's result still depends on 2022 survey bins along the sun path, the Result Card says so clearly in plain English (e.g., *"Estimate from the 2022 aerial survey — trees may have changed"*).
- **Structure-only alignment check:** Skip lidar alignment investigations unless a sky scan disagrees with lidar by `> 5°` on `'structure'` (house) bins, which do not change.

| Source | What it gives | Verify first |
|---|---|---|
| **NRCan HRDEM (CanElevation)**: 1 m lidar DSM + DTM | DSM − DTM = heights of buildings **and trees** | Coverage at the user's coordinates (STAC API / AWS `s3://canelevation-dem/`). Acquisition date and leaf-on/off |
| **Google Solar API `dataLayers`** | DSM at 0.1 m/px; **hourly shade at 1 m/px**, 12 months × 24 h (already the answer, at 1 h resolution) | Coverage in PEC (try `EXPANDED_COVERAGE`), cost, 30-day storage limit. Use as a **benchmark** even if not shipped |
| Building footprints (StatCan ODB, Microsoft) | Footprints, heights sparse or absent | Fallback only |
| Municipal polygons | Varies by municipality | Low priority; lidar is better |

Ray-march: for each azimuth, step outward to about 100 m, `mask(A) = max atan((z_DSM − z_spot − h_eye)/d)`,
with `h_eye` = 0 for ground plants (configurable, e.g. 1.5 m for a tomato top).

---

## 5. Physics & output

**Engine** (pure functions, no UI):
- Solar position: NREL SPA or NOAA algorithm. **Tolerance vs fixtures: ±0.05° elevation, ±0.1° azimuth.**
- Clear-sky irradiance: Ineichen (pvlib reference). Haurwitz is an acceptable fallback (±10%).
- On the ground (horizontal) at the spot:
  `G(t) = lit(t)·DNI·cos(zenith) + DHI·SVF`, with sky-view factor `SVF = (1/360)·Σ cos²(mask(A))` (isotropic sky).
- Typical-day vs clear-day: scale by monthly clearness index from NASA POWER for the site. **Label both** — clear-day is an upper bound.

**Units (correcting v0 of the idea):** watts measure power, not energy.
- Energy per day: **kWh/m²** (or Wh/m²)
- Peak intensity: **W/m²**
- For plants, also **DLI** (daily light integral, mol/m²/day), using about 2.0 µmol/s of PAR per W/m² of sunlight.

**Result card (what the user sees):**
```
This spot · Jun 21 · clear day
☀ 6.2 h direct sun  → FULL SUN (≥6 h)       [part sun 3–6 h · shade <3 h]
Sun arrives 09:40 · leaves 16:05 (EDT)
5.1 kWh/m² · peak 870 W/m² at 13:15 · DLI ≈ 37 mol/m²/day
[graph: W/m² vs clock time, sunlit periods marked by a band + label, not colour alone]
Season (May–Sep): 4.5 h – 7.0 h   ▸ details
```
When a spot's growing-season direct-sun range straddles a category threshold (`3 h` or `6 h`), the card states **`Borderline: full sun / part sun`** or **`Borderline: part sun / shade`** rather than forcing a single category. When bins on the sun path still rest on the 2022 lidar survey, the card states so in plain words.
**Default view is the growing season, not a single date.** "Should I plant this here?" is a season question.
Example of why (computed for Picton, 10 m treeline 8 m due south): **15.4 h of direct sun on Jun 21, 0.5 h on Sep 22.**
A single-date answer would mislead.

**Reference numbers for Picton (44.008°N, 77.141°W)**, also in `contracts/fixtures/picton_reference.json`:

| Date | Sunrise–sunset (local) | Solar noon | Max elevation | Clear-day GHI |
|---|---|---|---|---|
| Mar 20 | 07:14–19:19 | 13:16 EDT | 46.1° | 5.23 kWh/m² |
| Jun 21 | 05:28–20:53 | 13:10 EDT | 69.4° | 8.12 kWh/m² |
| Sep 22 | 06:58–19:04 | 13:01 EDT | 46.1° | 5.07 kWh/m² |
| Dec 21 | 07:42–16:31 | 12:07 EST | 22.6° | 1.85 kWh/m² |

Note that solar noon is about 13:10 on summer clocks, not 12:00. Sun timings must use local clock time with DST.

---

## 6. Platform

- **MVP: PWA** (TypeScript + Vite; React or Svelte). Antigravity's browser agent can click through it,
  screenshot it and record it, so UX review can be automated.
- **Phase 4: Capacitor** wrapper of the same code for native album scanning and better compass access.
- All computation is on-device except optional Gemini vision calls and geodata fetches. Photos are never uploaded without consent.

## 7. Data contracts (in `/contracts`, owned by the lead; changes need approval)

```ts
type Spot = { id: string; lat: number; lon: number; elevM?: number; tz: string; heightAboveGroundM: number };
type OccluderKind = 'terrain' | 'vegetation' | 'bare_all_year' | 'structure' | 'unknown';
type Observation = {
  spotId: string; utc: string; sunAzDeg: number; sunElDeg: number;
  kind: 'lit' | 'shaded' | 'edgeSample' | 'skyScan' | 'geodata';
  maskElDeg?: number;            // for edgeSample / skyScan / geodata
  maskElHalfWidthDeg?: number;   // default ±2° for skyScan
  azRangeDeg?: [number, number]; // bins this informs
  confidence: number;            // 0–1
  leaf: 'on' | 'off' | 'unknown';
  occluder?: OccluderKind;
  terrainElDeg?: number;
  source: { photoId?: string; dataset?: string; scanMethod?: 'sweep' | 'manual-points'; compassMethod?: 'sun-lock' | 'magnetic' | 'manual' };
};
type HorizonMask = { spotId: string; leaf: 'on'|'off'; binDeg: 1; lo: number[]; hi: number[]; occluder?: OccluderKind[]; terrainElDeg?: number[] }; // length 360
type DayResult = {
  date: string; directSunH: [number, number]; // [min, max] from mask interval
  intervals: { start: string; end: string }[];  // local clock time
  energyKWhM2: { clear: number; typical?: number }; peakWM2: number; peakAt: string; dliMol?: number;
  series: { t: string; wM2: number; lit: boolean | null }[]; // 5-min steps
  category: 'full sun' | 'part sun' | 'shade' | 'uncertain';
};
```

## 8. Phases & acceptance

| Phase | Deliverable | Done when |
|---|---|---|
| 0 | Contracts, repo skeleton, rules | Lead and you sign off on `/contracts` |
| 1a | Solar engine | Passes all fixtures within tolerance; both scenarios reproduce within ±2 min / ±0.05 h |
| 1b | Photo intake | 20 real photos parsed; correct UTC on all with EXIF; clear rejection of stripped ones |
| 2 | Tier A analysis + result card | ≥ 90% lit/shaded accuracy on 50 hand-labelled photos of your yard; end-to-end flow ≤ 3 screens |
| 3 | Geodata prior | Low-confidence HRDEM prior (`3 m–2 km`), footprints, leaf-off vegetation transmission; skip alignment debug unless `'structure'` bins disagree `> 5°` |
| 4 | Tier C sky scan (primary), `'bare_all_year'` dead trees, Tier B, native album scan | **Working-model bar:** correct growing-season category (`full >=6 h`, `part 3–6 h`, `shade <3 h`, or explicit `borderline` when straddling a boundary) and total direct-sun hours within `±1 h` at test spots; arrive/leave times target `±30 min` (`±45 min` acceptable) on observed clear days |

**Ground truth plan:** pick 3 spots in your yard (open, west-shaded, south-treeline) and log observed sun-on and sun-off
times on 2–3 clear days. That gives real accuracy numbers rather than the agents' self-reports.
