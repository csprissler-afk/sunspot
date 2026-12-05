# SunSpot

**One question, answered in under a minute:** *"How much sun does this spot get?"*

SunSpot is an offline-first Progressive Web App (PWA) for gardeners that turns a quick phone sky scan, album photos, or an aerial survey prior into a full-season sun forecast: growing-season planting category (`Full sun >= 6 h`, `Part sun 3–6 h`, `Shade < 3 h`, or explicit `Borderline` when near a boundary), arrive/leave times, daily light integral (`DLI`), clear-day vs typical-day energy (`kWh/m²`), and accessible Okabe–Ito day charts.

---

## Features

- **Tier C Phone Sky Scan (primary):** Stand at your planting bed, sweep your phone's horizon with live compass + pitch (or tap points manually), refine alignment with optional 1-tap **Sun Lock** or heading nudge, and tag sections along the skyline as live trees (`vegetation`), standing dead trees (`bare_all_year` — bare-branch transmission year-round), buildings/walls (`structure`), or open terrain (`terrain`).
- **Tier A Photo Shadow Analysis:** Pick or capture lit/shaded photos across different months; handles local EXIF parsing, timezone lookup, and GPS-stripped Android uploads cleanly without uploading photos anywhere by default.
- **Low-Confidence Lidar Starting Prior (optional):** Uses NRCan HRDEM DSM/DTM elevation clips and building footprints (`nrcan-aeb` / OSM) as a starting estimate when available, overridden cleanly wherever you have scanned or photographed the skyline.
- **Season-First Honesty:** Computes `May–Sep` growing-season hours, warns in plain words if a result relies on the 2022 aerial survey, and shows an evergreen-to-bare range whenever deciduous leaf-off or dead-tree (`bare_all_year`) canopy filters sunlight.

---

## Quickstart

```bash
npm install
```

### Run on your phone over local Wi-Fi (HTTPS for camera & compass access)
```bash
npx vite --host --port 5173
```
Open the printed `https://<your-lan-ip>:5173/` URL on your phone (accepting the local self-signed dev certificate).

### Run locally over HTTP (desktop testing)
- **Bash / macOS / Linux:** `VITE_NO_SSL=1 npm run dev`
- **PowerShell (Windows):** `$env:VITE_NO_SSL='1'; npm run dev`

### Verify
```bash
npm run typecheck
npm test
npm run bench
npm run build
```

*(Note: on constrained machines, `npx vitest run --maxWorkers=1` avoids worker-pool contention timeouts.)*

---

## Architecture

| Directory | Purpose |
|---|---|
| `contracts/` | Shared TypeScript types (`Spot`, `Observation`, `HorizonMask`, `DayResult`) & Picton, ON solar fixtures |
| `src/engine/` | Pure-math solar position (NREL SPA), clear-sky irradiance (Ineichen), SVF/effective SVF, bare-branch transmission, & season summaries (`< 200 ms`) |
| `src/intake/` | Camera/EXIF intake, timezone resolution, orientation helpers, & Tier C `SkyScanCapture` |
| `src/analysis/` | Mask fusion (`maskUpdater`), growing-season presenter, Web Worker runner, Okabe–Ito SVG day chart, & 3-screen React PWA flow |
| `src/geodata/` & `tools/geo/` | HRDEM DSM/DTM ray-marching, building footprints, desktop map dead-tree tagger, & field ground-truth validator |
| `tests/independent/` | Independent verification suites cross-checked against external NOAA / Ineichen / reference fixtures |

See [SPEC.md](SPEC.md) and [docs/assumptions.md](docs/assumptions.md) for the full physics model and documented constants.

---

## Privacy

- All solar calculations, EXIF parsing, and sky scans run **on-device** in the browser.
- Photos are never uploaded unless the user explicitly opts in to remote crop classification.
- Local field data, coordinates, and aerial elevation clips live strictly in `data/`, which is gitignored and never pushed to GitHub.
