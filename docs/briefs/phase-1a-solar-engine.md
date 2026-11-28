# Task Brief — Phase 1a: Solar Engine

- **Agent:** `solar-engine` (`model: pro`, workspace: `branch`)
- **Owned directory:** `/src/engine` (write only here; never edit `/contracts` or `contracts/fixtures/`)
- **Contracts:** `contracts/types.ts` (`Spot`, `HorizonMask`, `DayResult`, `SunCategory`, `SeasonSummary`, `WeekSunSummary`, `HORIZON_MASK_BINS`)
- **Reference fixtures:** `contracts/fixtures/picton_reference.json`
- **Contract changes:** If anything in `/contracts` must change, stop and write `docs/contract-requests/<date>-solar-engine.md`.

## Scope & Deliverables

Build the pure-math solar core in `/src/engine` (TypeScript, pure functions only: no DOM, no network, deterministic, zero unnecessary runtime dependencies):

1. **`sunPosition(utc, lat, lon, elevM) → { azDeg, elDegApparent }`**
   - Implement NREL SPA or NOAA solar position with atmospheric refraction.
   - `utc` is ISO 8601 UTC (`Z` / `+00:00`); `azDeg` is 0 = north, clockwise `[0, 360)`.
2. **`clearSky(utc, site) → { ghi, dni, dhi }`**
   - Ineichen clear-sky model (W/m²) with documented monthly Linke turbidity climatology.
3. **`svf(mask) → number`**
   - Isotropic sky-view factor: `(1/360) · Σ cos²(maskDeg)`. Document clearly how interval masks (`lo`/`hi`) are handled (e.g., midpoint or conservative bound; exact match when `lo === hi`).
4. **`evaluateDay(date, spot, mask) → DayResult`**
   - Step internally at 1-minute resolution across the local calendar date in `spot.tz` (IANA DST-aware, including spring-forward and fall-back days); emit `series` at 5-minute steps with local clock time strings (`HH:MM`).
   - Tri-state `lit`: `true` if `elDegApparent > hi[bin]`, `false` if `elDegApparent <= lo[bin]`, `null` otherwise.
   - Compute `directSunH: [min, max]` from mask bounds, local `intervals`, clear-day horizontal energy `energyKWhM2.clear` (kWh/m²) using `G(t) = lit(t)·DNI·cos(zenith) + DHI·SVF`, `peakWM2`, `peakAt`, `dliMol` (~2.0 µmol/s PAR per W/m²), and `category` (`full sun` ≥ 6 h, `part sun` 3–6 h, `shade` < 3 h, `uncertain` when `[min, max]` spans a category boundary).
5. **`seasonSummary(spot, mask, fromDate, toDate) → SeasonSummary`**
   - Return per-week `directSunH` `[min, max]` ranges and overall season `[min, max]`.
6. **Tests (`/src/engine/*.test.ts`)**
   - Verify all `solar_position`, `daily`, and `scenarios` entries in `contracts/fixtures/picton_reference.json`, plus edge cases (DST transition days `2026-03-08` and `2026-11-01`, low winter sun, 0°/360° azimuth wrap, `el === mask`, uncertain `[0, 90]` mask) and season runtime benchmark.

## Acceptance Criteria (SPEC §8 + agent spec)

- **SPEC §8 (Phase 1a):** Passes all fixtures within tolerance; both scenarios reproduce within ±2 min / ±0.05 h.
- Solar position within **±0.05°** apparent elevation and **±0.1°** azimuth for every entry in `picton_reference.json`.
- Clear-sky irradiance within **±5%** of `picton_reference.json`; sunrise/sunset within **±1 min**.
- West-wall scenario (`7 m` wall `8 m` due west): `11.37 h` / leaves `16:50` on `2026-06-21`; `8.70 h` / leaves `15:40` on `2026-09-22`; `svf ≈ 0.876`.
- South-treeline scenario (`10 m` treeline `8 m` due south): `15.43 h` on `2026-06-21`; `0.52 h` on `2026-09-22`; `svf ≈ 0.812`.
- Full growing-season evaluation (`May–Sep`) runs in **< 200 ms** on a laptop.
- `npm run typecheck` and `npm test` pass with full command output pasted in walkthrough.

## Gate & Workflow

1. Submit an **Implementation Plan** artifact before writing code and wait for lead approval.
2. Implement in your `branch` worktree and paste exact test commands + output in your walkthrough.
3. Lead will run `verifier` independently against `pvlib` and edge cases before merging.
