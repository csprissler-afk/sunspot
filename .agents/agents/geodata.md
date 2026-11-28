---
name: geodata
description: Builds /src/geodata and /tools/geo — checks lidar/DSM coverage at a location and ray-marches a surface model to produce a horizon-mask prior (geodata Observations). Also benchmarks against Google Solar API hourly shade where available.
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

**First task, before writing code:** write `docs/geodata-coverage.md` answering, with evidence (URLs and query output):
1. Does NRCan HRDEM 1 m DSM and DTM cover the 3 test spots? Give the acquisition year and whether it was leaf-on or leaf-off.
   Sources: STAC `https://datacube.services.geo.ca/stac/api/search?collections=hrdem-lidar`, AWS `s3://canelevation-dem/` (no-sign-request).
2. Does Google Solar API `dataLayers` return data there (with and without `experiments=EXPANDED_COVERAGE`)? What does it cost per request?
3. Your recommendation. Stop and wait for the lead.

Then build:
- `maskFromSurface(spot, dsm, dtm, radiusM=100, hEyeM)` gives `geodata` Observations per 1° azimuth, with uncertainty from
  pixel size (1 m) and spot-location error (±2 m for a map-tapped spot).
- If Solar API is available: decode hourly shade (`bit (day-1)` of band `hour` in raster `month-1`) and report agreement with our engine
  for the test spots as % of hours matching.

Tiles may be processed offline in `/tools/geo` (Python allowed there). The app consumes small precomputed or fetched masks, never full tiles.
