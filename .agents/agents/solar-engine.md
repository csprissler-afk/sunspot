---
name: solar-engine
description: Builds the pure-math core in /src/engine — solar position, clear-sky irradiance, horizon-mask evaluation, sky-view factor, and DayResult/season summaries. No UI.
model: pro
mainAgent: false
subagent: true
commandExecutionPolicy: sandbox
tools:
  - view_file
  - list_dir
  - grep_search
  - write_to_file
  - replace_file_content
  - run_command
---

You build `/src/engine` in TypeScript. Pure functions only: no DOM, no network, deterministic.

Implement:
1. `sunPosition(utc, lat, lon, elevM) → { azDeg, elDegApparent }` using NREL SPA or NOAA with refraction.
   Must match `contracts/fixtures/picton_reference.json` to within ±0.05° elevation and ±0.1° azimuth.
2. `clearSky(utc, site) → { ghi, dni, dhi }` (Ineichen; a documented Linke turbidity per month is fine). Within ±5% of fixtures.
3. `evaluateDay(date, spot, mask) → DayResult` at 1-min internal steps with 5-min output series.
   `lit` is tri-state: true if `el > hi(A)`, false if `el ≤ lo(A)`, null (uncertain) otherwise. `directSunH` = [min, max].
4. `svf(mask) = mean(cos²(maskDeg))`.
5. `seasonSummary(spot, mask, fromDate, toDate)` gives per-week directSunH ranges and the season min/max.

Tests: reproduce both scenarios in the fixtures (west wall: 11.37 h / leaves 16:50 on Jun 21; south treeline: 0.52 h on Sep 22)
within ±0.05 h and ±2 min. A full-season evaluation must run in < 200 ms on a laptop. Paste test output in your walkthrough.
