# Task Brief — Phase 3: Geodata Prior + Seasonally-Valid Advice & Polish

- **Primary agent:** `geodata` (`model: pro`, workspace: `branch`, owns `/src/geodata` and `/tools/geo`)
- **Follow-up integration (sequential after `geodata` coverage & core pass):**
  - `shadow-analyst` (`/src/analysis`): lidar prior fusion, plain-language source attribution in `Details`, seasonally-possible missing-photo advice, Web Worker season runner, and `"Plant light ... (DLI)"` card/Details explanation
  - `solar-engine` (`/src/engine`) & `lead` (`package.json`, `/tests`): move `< 200 ms` season-speed check out of unit tests into `npm run bench` (keeping `npm test` parallel and flake-free)
- **Contracts:** `contracts/types.ts` (`Spot`, `Observation`, `HorizonMask`, `DayResult`, `SeasonSummary`) — never edit `/contracts`; file a request in `docs/contract-requests/<date>-<agent>.md` if needed.
- **Test spot coordinates (PRIVATE):** Stored strictly in gitignored `data/test-spots.json` (`West edge`, `Middle`, `East edge`). **Never commit raw personal coordinates into `docs/geodata-coverage.md` or any tracked file** — refer to spots anonymously as `Spot 1 (West edge)`, `Spot 2 (Middle)`, `Spot 3 (East edge)` and area-level tile IDs only.

---

## Step 1 (STOP GATE — Before Writing Any Code): Coverage Report

`geodata` writes `docs/geodata-coverage.md` with verifiable query outputs & URLs (anonymizing exact coordinates):
1. **NRCan HRDEM (CanElevation) 1 m DSM + DTM:** Does coverage exist at all 3 spots in `data/test-spots.json`? Report STAC (`https://datacube.services.geo.ca/stac/api/search?collections=hrdem-lidar`) & AWS (`s3://canelevation-dem/`, no-sign-request) asset availability, acquisition year/date, and leaf-on vs leaf-off season.
2. **Google Solar API `dataLayers`:** Does it return data at the 3 spots (with and without `experiments=EXPANDED_COVERAGE`)? Report current per-request pricing, storage constraints (30-day limit), and whether hourly shade is usable as a benchmark.
3. **Recommendation:** Clear build recommendation. **Stop and wait for lead + human approval before writing Phase 3 code.**

---

## Step 2 (After Coverage Sign-Off): Implementation Scope

### A. Geodata Surface Ray-Marcher (`/src/geodata`, `/tools/geo`)
- Offline tile processor in `/tools/geo` (Python or Node allowed; raw GeoTIFF tiles stay in gitignored `data/geodata/`, never committed; app consumes only small precomputed/fetched masks).
- `maskFromSurface(spot, dsm, dtm, radiusM = 100, hEyeM)`: ray-marches 0–359° at 1° bins, emitting `geodata` `Observation[]` with uncertainty intervals from pixel resolution (1 m) and map-tapped spot error (±2 m).
- Where Google Solar API hourly shade is available: decode hourly shade raster (`bit (day-1)` of band `hour` in raster `month-1`) and report % of hours matching our engine on the 3 test spots.

### B. Result Card, Prior Fusion & Performance Upgrades (`/src/analysis`, `/src/engine`, root `npm run bench`)
1. **Lidar prior fusion & plain-language source attribution:** When a lidar prior exists, use it to fill uncertain bins and refine with photos; under `Details`, explain in plain words which parts of the result came from **lidar** vs **photos** (never overwrite a high-confidence photo observation silently without clear reconciliation).
2. **Seasonally-possible missing-photo advice:** Map every uncertain `(az, el)` bin along the growing-season sun path to the actual calendar months and local clock times when the sun actually reaches that position. Phrase prompts as *"a photo from your album taken around [months], about [time]"* or *"can be measured from [month]"*. **Never suggest a time today that cannot fill the gap** (e.g., never suggest taking a photo today in winter to fill a June high-sun bin).
3. **DLI plain-language explanation:** On the Result Card (when energy tiles appear at `≤ 2 h` range), label `"Plant light ... (DLI)"`, and include a crisp one-line explanation of DLI inside `Details`.
4. **Dedicated benchmark & Web Worker:** Move the `< 200 ms` season-speed assertion out of `src/engine/engine.test.ts` and `tests/independent/phase1a.verify.test.ts` into a dedicated `npm run bench` script (keeping `npm test` parallel and zero-flake), and run the growing-season calculation in a **Web Worker** so the phone UI never freezes.

---

## Acceptance Criteria (SPEC §8 Phase 3 + User Additions)

- **Coverage gate:** `docs/geodata-coverage.md` approved by human before code begins (0 personal coordinates committed).
- **SPEC §8 Phase 3:** Horizon mask from NRCan HRDEM for the 3 test spots agrees with sky scan / photos (and Google Solar API benchmark if available) within **±3° on the sun path**.
- **Seasonally valid advice:** Independent `verifier` confirms missing-photo advice never suggests a date/time when the sun does not reach an uncertain bin (including winter test dates like Nov/Dec).
- **Prior attribution & DLI:** `Details` clearly attributes lidar vs photo sources in plain words and explains DLI in one line; Result Card shows `"Plant light ... (DLI)"`.
- **Non-blocking UI & clean tests:** Season evaluation runs in a Web Worker (with clean fallback in jsdom/Node), `npm run bench` reports `< 200 ms` season speed, `npm test` runs in parallel with 0 timing flakes, and `/gate` (`verifier` + `ux-reviewer`) passes with 0 blocking findings.
