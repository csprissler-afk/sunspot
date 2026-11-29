# Phase 3 Geodata Coverage Investigation (Step 1 Gate)

**Status:** Step 1 investigation complete — awaiting lead & human sign-off before writing code in `/src/geodata` or `/tools/geo`.  
**Privacy note:** Exact 6-decimal test-spot coordinates remain strictly in gitignored `data/test-spots.json`. All spots are referenced anonymously as **`north-edge`**, **`south-edge`**, and **`middle`** in the Prince Edward County / Quinte area (`~44.05°N, 77.08°W`), with STAC `bbox` coordinates redacted.

---

## 1. NRCan HRDEM (CanElevation) 1 m DSM & DTM Coverage

### Evidence & Endpoints Queried

Live read-only STAC API and AWS S3 `HEAD` probes were captured on `2026-11-29T02:16:05.001Z` and saved locally in gitignored [`data/geodata/stac_probe.json`](../data/geodata/stac_probe.json) and [`data/geodata/extent_check.json`](../data/geodata/extent_check.json):

- **STAC Collections:** `https://datacube.services.geo.ca/stac/api/collections` → `HTTP 200` (`52` collections, including `hrdem-lidar`, `hrdem-mosaic-1m`, `hrdem-mosaic-2m`).
- **Project-level LiDAR search (`hrdem-lidar`):**
  ```text
  GET https://datacube.services.geo.ca/stac/api/search?collections=hrdem-lidar&bbox=<redacted-from-data/test-spots.json>
  → HTTP 200 OK | numberMatched: 3 | numberReturned: 3
  ```
- **National 1 m mosaic search (`hrdem-mosaic-1m`):**
  ```text
  GET https://datacube.services.geo.ca/stac/api/search?collections=hrdem-mosaic-1m&bbox=<redacted-from-data/test-spots.json>
  → HTTP 200 OK | numberMatched: 1 | numberReturned: 1
  ```
- **AWS Public S3 Store (no-sign-request):** `s3://canelevation-dem/` (`https://canelevation-dem.s3.ca-central-1.amazonaws.com/`).

### Exact `extent.geojson` Polygon Coverage vs Bounding-Box Overlap

A critical finding from `extent_check.json` is that **STAC `bbox` intersection alone yields a false positive** (`SNCA-Eastern_Ontario_2022-1m`) because rotated `EPSG:3979` project footprints have much wider axis-aligned WGS84 bounding boxes. Point-in-polygon checks against each item's `extent.geojson` resolve coverage unambiguously across the 3 test spots:

| Collection | STAC Item ID | Res. | STAC `datetime` | `north-edge` | `south-edge` | `middle` | Notes |
|---|---|---:|---|---|---|---|---|
| `hrdem-lidar` | **`NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m`** | **1 m** | `2022-10-24T12:00:00Z` | **Covered (`true`)** | **Covered (`true`)** | **Covered (`true`)** | **Primary source** (`id: 635`); exact polygon match for all 3 spots |
| `hrdem-lidar` | `SNCA-Eastern_Ontario_2022-1m` | 1 m | `2022-04-30T12:00:00Z` | Not covered (`false`) | Not covered (`false`) | Not covered (`false`) | **Bbox-only false positive** (`id: 603`); footprint ends east/north of the spots |
| `hrdem-lidar` | `ON-2009_LEAP-2m` | 2 m | `2009-12-18T12:00:00Z` | Covered (`true`) | Covered (`true`) | Covered (`true`) | Legacy 2009 2 m survey (`id: 782`); superseded by 2022 1 m |
| `hrdem-mosaic-1m` | `8_2-mosaic-1m` | 1 m | `2025-11-14T12:00:00Z` | Covered (`true`) | Covered (`true`) | Covered (`true`) | Seamless regional mosaic tile (`500,000 × 500,000` px); `datetime` is mosaic build date, not lidar flight date |

### COG Asset Verification & HTTP `Range` Read Feasibility

All primary assets for `NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m` are **Cloud Optimized GeoTIFFs (COGs)** in `EPSG:3979` (**NAD83(CSRS) / Canada Atlas Lambert**, vertical datum **CGVD2013**, `float32`, `nodata: -32767`, grid `139,276 × 152,187` px at `1 m × 1 m`, `proj:transform: [1, 0, 1328370, 0, -1, -247389, 0, 0, 1]`):

| Asset | URL (`https://canelevation-dem.s3.ca-central-1.amazonaws.com/...`) | `HEAD` Status | `Accept-Ranges` | `Content-Length` |
|---|---|---:|---|---:|
| **1 m DSM COG** | `.../hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-dsm.tif` | `200` | `bytes` | `40,613,109,753` B (~40.61 GB / 37.82 GiB) |
| **1 m DTM COG** | `.../hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-dtm.tif` | `200` | `bytes` | `37,702,075,721` B (~37.70 GB / 35.11 GiB) |
| **DSM VRT** | `.../hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-dsm.vrt` | `200` | `bytes` | `1,749` B |
| **DTM VRT** | `.../hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-dtm.vrt` | `200` | `bytes` | `1,749` B |
| **Extent GeoJSON** | `.../hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-extent.geojson` | `200` | — | Verified polygon match (`id: 635`) |

- Because both COGs return `HTTP 200` with **`Accept-Ranges: bytes`**, tools such as GDAL/Rasterio (`/vsicurl/`) or `geotiff.js` can fetch **only the TIFF header + the 1–4 internal COG blocks** covering a `~250 m × 250 m` window around the strip (`radiusM = 100` + margin)—typically **hundreds of kilobytes**, never the full 38–41 GB files.

### Acquisition Year, Flight Season (Leaf-On vs Leaf-Off) & Canopy Implications

- **Project & Acquisition Year:** **`2022`**. `NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022` was acquired under NRCan's **Flood Hazard Identification and Mapping Program (FHIMP / PICAI)** in partnership with Ontario MNRF and Quinte Conservation (*East Ontario – Belleville / Prince Edward 2022*), built to the Federal Airborne LiDAR Data Acquisition Guideline "High" flood-risk standard ($\ge 8\text{ pls/m}^2$, $< 5\text{ cm}$ non-vegetated vertical RMSE).
- **Acquisition Date (`2022-10-24T12:00:00Z`) & Leaf Condition:** In NRCan HRDEM project metadata, the STAC `datetime` records the **acquisition end date** (`2022-10-24`). Federal and provincial FHIMP floodplain lidar specifications target **leaf-off** conditions (spring or late autumn) to maximize laser pulse penetration to bare ground.
- **Practical impact for the test strip's N & S deciduous/mixed forest:**
  1. **Late-October transitional leaf-off:** By `2022-10-24` at `~44.05°N`, most hardwoods are dropping or past peak foliage, though persistent oaks/beeches, conifers, and earlier October flight lines can retain partial canopy. First-return airborne lidar DSMs still capture trunks, upper limbs, and crowns, giving a faithful **woody canopy height skyline** (`DSM - DTM`), **not** a bare-ground surface.
  2. **Summer leaf-on vs winter leaf-off delta:** Full summer foliage adds roughly `0.5–1.5 m` of outer twig/leaf crown envelope and turns leafless branch crowns (partially transmissive in `leaf: 'off'` winter/early spring) into solid optical shade in `leaf: 'on'`.
  3. **Four-year tree growth (2022 → 2026+):** Young/edge hardwoods along the E–W strip can add `~1–2 m` vertically and expand laterally over 4 growing seasons.
  - **Takeaway:** Treat the 2022 HRDEM DSM as a high-value **initial structural prior** with explicit uncertainty bounds, letting user photos refine seasonal foliage (`on` vs `off`) and post-2022 growth (`SPEC.md` §3–4).

### Licence (Open Government Licence – Canada)

- **Licence:** **Open Government Licence – Canada** (`https://open.canada.ca/en/open-government-licence-canada`).
- **Terms:** Free to copy, modify, publish, translate, adapt, distribute, and use commercially or non-commercially, with zero per-request fees and zero storage expiration limits, subject to attribution (*"Contains information licensed under the Open Government Licence – Canada"*).

---

## 2. Google Solar API `dataLayers` (Official Public Docs Only)

> **API Key Disclosure:** Per project rules and user instruction, **no Google API key was provisioned or queried live**. All facts below are verified from official public Google Maps Platform Solar API documentation (`developers.google.com/maps/documentation/solar/...` and `developers.google.com/maps/billing-and-pricing/...`).

### Coverage, Quality Tiers & `experiments=EXPANDED_COVERAGE`

- **Documented Imagery Quality Tiers (`ImageryQuality`):**
  - **`HIGH`**: Low-altitude aerial imagery processed at **0.1 m/pixel** (default outputs: DSM/RGB/mask at `0.1 m/px`, monthly flux at `0.5 m/px`, hourly shade at `1.0 m/px`).
  - **`MEDIUM`**: Enhanced high-altitude aerial imagery processed at **0.25 m/pixel**.
  - **`BASE`**: Enhanced satellite imagery processed at **0.25 m/pixel** (expanded outside aerial flight corridors).
- **Status of `experiments=EXPANDED_COVERAGE`:** Per the official `dataLayers.get` REST reference (`Experiment` enum), **`EXPANDED_COVERAGE` is discontinued / no longer available**—its satellite-based coverage expansion graduated into the standard **`BASE`** imagery quality tier (`requiredQuality=BASE`, `exactQualityRequired=false`). Passing `experiments=EXPANDED_COVERAGE` is obsolete.
- **Expected Availability in Rural Eastern Ontario / Prince Edward County (`~44.05°N, 77.08°W`):**
  - Official Solar API release notes confirm Canada receives periodic high-resolution data refreshes and expansions (e.g., May 2026 North America refresh), and `BASE` expands reach beyond major cities.
  - However, Google does **not** guarantee universal rural coverage: the `dataLayers.get` specification explicitly documents **`404 NOT_FOUND` ("Requested entity was not found")** when coordinates fall outside Google's processed solar coverage footprint (frequently the case in rural/forested areas without dense urban building footprints) or when `requiredQuality=HIGH` is enforced where only `MEDIUM`/`BASE` exists.
  - Because Google publishes only an interactive JS Coverage Map (`https://developers.google.com/maps/documentation/solar/coverage`) rather than a machine-readable coverage polygon file, **binary availability (`200` under `HIGH`/`MEDIUM`/`BASE` vs `404 NOT_FOUND`) at `north-edge`, `south-edge`, and `middle` cannot be confirmed without a live request using an enabled billing key**.

### Pricing, Quotas & GeoTIFF Terms (`Solar API Data Layers`)

- **SKU & Tier:** `Solar API Data Layers` (Global SKU `54EE-B608-7DDE`, **Enterprise** tier under Environment).
- **Monthly Free Usage Cap:** **1,000 free requests per month** per billing account.
- **Pay-as-you-go Pricing (USD per 1,000 successful `dataLayers` requests above free cap):**
  - `0 – 100,000` requests/mo: **$75.00 per 1,000** (**$0.075 / request**)
  - `100,001 – 500,000`: **$37.50 per 1,000** ($0.0375 / request)
  - `500,001 – 1,000,000`: **$33.75 per 1,000** ($0.03375 / request)
  - `1,000,001 – 5,000,000`: **$30.00 per 1,000** ($0.030 / request)
  - `5,000,001+`: **$26.25 per 1,000** ($0.02625 / request)
- **GeoTIFF Fetches & Quotas:** Calling `dataLayers:get` returns short-lived download URLs (DSM, RGB, building mask, annual flux, monthly flux, and 12 monthly `hourlyShadeUrls`); fetching the GeoTIFF files from those URLs does not carry a separate per-GeoTIFF SKU, but **each returned URL expires after ~1 hour**. Default quota is **600 QPM**, and a billing-enabled Google Cloud project is required.
- **30-Day Storage / Caching Constraint:** Official Solar API Data Layers documentation restricts local storage/caching of downloaded GeoTIFF rasters to **at most 30 days**.
  - **Implication for SunSpot:** Solar API GeoTIFFs (and derived masks permanently extracted from them) **cannot** be committed as permanent static app assets or stored beyond 30 days under Google Maps Platform Terms of Service. Using it live in the shipped PWA would also require a backend key-proxy and expose the app to `$0.075/request` enterprise billing after 1,000 calls/month.

### Suitability as Benchmark (`hourlyShadeUrls`)

- When available (`200 OK`), `hourlyShadeUrls` returns 12 GeoTIFFs (Jan–Dec) at **1.0 m/pixel**, each with **24 bands** (`hour = 0..23`) of 32-bit integers where **`bit (day - 1) == 1`** denotes direct sun (`-9999` = invalid).
- This makes `hourlyShadeUrls` valuable **strictly as an optional offline developer benchmark** (temporary, gitignored, purged ≤ 30 days) if a key is supplied and PEC happens to have `BASE`/`MEDIUM`/`HIGH` coverage—never as a shipping runtime dependency.

---

## 3. Concrete Recommendation (Phase 3 Architecture)

1. **Adopt NRCan HRDEM (`hrdem-lidar`: `NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m`) as the primary Phase 3 geodata source.**
   - It covers all 3 test spots (`north-edge`, `south-edge`, `middle`) at **1 m DSM + 1 m DTM**, is free under the **Open Government Licence – Canada**, has no 30-day storage cap, and supports HTTP `Range` requests on public S3 (`Accept-Ranges: bytes`).
   - For general Canadian lookup beyond PEC, fall back to `hrdem-mosaic-1m` (`8_2-mosaic-1m`, etc.) when no project-level `hrdem-lidar` item covers the point—**always validating exact `extent.geojson` containment (and checking for `nodata: -32767`) rather than trusting STAC `bbox`**.

2. **Use `/tools/geo` for offline COG HTTP `Range` extraction; keep `/src/geodata` lightweight and tile-free.**
   - **Offline (`/tools/geo`, Python):** Query STAC → verify `extent.geojson` → issue HTTP `Range` window reads (`/vsicurl/` or `rasterio`) for a small `~250 m × 250 m` local window around each spot/strip. Store clipped local extracts strictly in gitignored `data/geodata/` (never commit raw tiles or extracts with personal coordinates).
   - **Critical CRS & Grid-Convergence Requirement (`EPSG:3979` → True North):** `EPSG:3979` (Canada Atlas Lambert: `lon_0 = -95°`, `lat_1 = 49°`, `lat_2 = 77°`) has a Lambert Conformal Conic cone constant `n ≈ 0.90079`, producing a **~16.14° grid convergence angle** at `~77.08°W`. Ray-marching directly along `EPSG:3979` raster grid axes would rotate every horizon azimuth by ~16° (> 1 hour of solar timing error!). In Step 2, `/tools/geo` must reproject the clipped window to local **UTM Zone 18N (`EPSG:26918`/`32618`) or local East-North-Up (ENU) metres** (or `/src/geodata` must step rays along true geographic north/azimuths) before computing `maskFromSurface`.
   - **App Runtime (`/src/geodata`, TypeScript):** Implement pure `maskFromSurface(spot, dsm, dtm, radiusM = 100, hEyeM)` consuming small precomputed/fetched local surface grids or horizon masks (kilobytes, never multi-GB COGs). Emit 360 × 1° `geodata` `Observation`s with honest `[lo, hi]` elevation uncertainty derived from 1 m pixel discretization (`±0.5–1.0 m`), map-tapped spot-position uncertainty (`±2 m`), and vertical margin.

3. **Model 2022 Late-Fall LiDAR + 4-Year Growth Explicitly in Prior Uncertainty & Fusion.**
   - Tag HRDEM `NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m` (`2022-10-24`, targeted leaf-off) as a **structural woody-canopy baseline** whose uncertainty reflects late-fall foliage absence (`~0.5–1.5 m` summer crown expansion) and `2022 → 2026+` growth, so live user photos (`SPEC.md` §2–3) naturally tighten or override stale lidar bins without silent mismatches.

4. **Keep Google Solar API Strictly Optional & Offline-Only.**
   - Do **not** ship Google Solar API calls in the PWA.
   - In `/tools/geo` + `/src/geodata`, build the `hourlyShade` decoder (`bit (day - 1)` of band `hour` in raster `month - 1`) and `%` hourly agreement comparison against our engine behind an explicit opt-in `GOOGLE_SOLAR_API_KEY` check (using `requiredQuality=BASE`, omitting discontinued `experiments=EXPANDED_COVERAGE`, handling `404 NOT_FOUND` gracefully, and never committing cached GeoTIFFs past 30 days).

---

### Stop Gate — Open Decisions Before Writing Code

1. **Google Solar API benchmark key:** Should we include an optional CLI benchmark runner that runs if `GOOGLE_SOLAR_API_KEY` is provided later (and reports `SKIPPED / UNVERIFIED — no key` otherwise), or do you have a key you plan to supply for a one-off PEC `BASE`/`HIGH` coverage check?
2. **Precomputed app prior format:** For the Phase 3 PWA demo/test spots, should `/tools/geo` emit **small anonymized local DSM/DTM patch JSON/binary grids** (reprojected to ENU metres, spot coordinates stripped/relative) so `maskFromSurface` runs live in TypeScript in the browser, or precomputed 360-bin `Observation[]` priors? *(Recommended: small relative ENU surface grid for test spots/fixtures so `maskFromSurface` runs identically in browser and tests without leaking coordinates or downloading GeoTIFFs.)*
3. **Approval to proceed to Step 2:** Please confirm if `geodata` may begin implementing `/tools/geo` and `/src/geodata` per this plan.
