/**
 * Reads local ENU clips from `data/geodata/clips/`, computes two-zone horizons
 * (`1 m DSM <=100 m + 2 m mosaic DSM <=2 km` AND separate DTM-only terrain masks),
 * generates Okabe-Ito canopy-height histograms & horizon mask SVGs, and computes
 * next-7-day sun-arrive / sun-leave predictions via `/src/engine`.
 *
 * All outputs stay strictly in gitignored `data/geodata/reports/` with zero raw coordinates.
 *
 * Usage: node tools/geo/generateSanityReport.ts [--start-date=YYYY-MM-DD] [--days=7]
 */
import './_register.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { OccluderKind, Spot } from '../../contracts/types.ts';
import type {
  LocalTerrainTilt,
  LowCanopySnapResult,
  SpotSevenDayRow,
  SurfaceAnalysisResult,
} from '../../src/geodata/types.ts';
import {
  REPORTS_DIR,
  loadTestSpots,
  readBareAllYearZones,
  readBuildingFootprints,
  readSurfaceClip,
} from './io.ts';

function getTodayInTz(tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(Date.now());
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '06';
  const d = parts.find((p) => p.type === 'day')?.value ?? '21';
  return `${y}-${m}-${d}`;
}

function parseStartDate(tz: string): string {
  const arg = process.argv.find((a) => a.startsWith('--start-date='));
  if (arg) return arg.slice('--start-date='.length);
  return getTodayInTz(tz);
}

function parseDays(defaultDays = 7): number {
  const arg = process.argv.find((a) => a.startsWith('--days='));
  if (!arg) return defaultDays;
  const raw = arg.slice('--days='.length).trim();
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 366) {
    throw new Error(`Invalid --days="${raw}"; expected integer between 1 and 366.`);
  }
  return parsed;
}

function summarizeCardinals(bins: SurfaceAnalysisResult['bins']): string {
  const sectors: Array<{ name: string; start: number; end: number }> = [
    { name: 'N (330–30°)', start: 330, end: 30 },
    { name: 'E (60–120°)', start: 60, end: 120 },
    { name: 'S (150–210°)', start: 150, end: 210 },
    { name: 'W (240–300°)', start: 240, end: 300 },
  ];
  return sectors
    .map((sec) => {
      const subset = bins.filter((b) =>
        sec.start <= sec.end
          ? b.azDeg >= sec.start && b.azDeg <= sec.end
          : b.azDeg >= sec.start || b.azDeg <= sec.end,
      );
      const maxC = Math.max(...subset.map((b) => b.combinedElDeg));
      const maxT = Math.max(...subset.map((b) => b.terrainElDeg));
      return `${sec.name}: ${maxC.toFixed(1)}° (terrain ${maxT.toFixed(1)}°)`;
    })
    .join(' | ');
}

function countOccludersBy(
  bins: SurfaceAnalysisResult['bins'],
  pick: (bin: SurfaceAnalysisResult['bins'][number]) => OccluderKind,
): Record<OccluderKind, number> {
  const counts: Record<OccluderKind, number> = {
    terrain: 0,
    vegetation: 0,
    bare_all_year: 0,
    structure: 0,
    unknown: 0,
  };
  for (const b of bins) {
    counts[pick(b)] = counts[pick(b)] + 1;
  }
  return counts;
}

function formatOccluderSummary(counts: Record<OccluderKind, number>): string {
  return `vegetation ${counts.vegetation} | bare_all_year ${counts.bare_all_year} | structure ${counts.structure} | terrain ${counts.terrain} | unknown ${counts.unknown}`;
}

function formatForecastRowValues(row: SpotSevenDayRow): {
  arr: string;
  lve: string;
  filtArrive: string;
  filtLeave: string;
  filtWindow: string;
  energyRange: string;
  dliRange: string;
  statusCell: string;
} {
  const arr =
    row.predictedArrive && row.earliestArrive
      ? `${row.predictedArrive} (from ${row.earliestArrive})`
      : (row.predictedArrive ?? 'no clear-sun hours');
  const lve =
    row.predictedLeave && row.latestLeave
      ? `${row.predictedLeave} (to ${row.latestLeave})`
      : (row.predictedLeave ?? 'no clear-sun hours');
  const filtArrive = row.filteredArrive ?? 'none';
  const filtLeave = row.filteredLeave ?? 'none';
  const filtWindow =
    row.filteredArrive && row.filteredLeave
      ? `${row.filteredArrive}–${row.filteredLeave}`
      : 'none';
  const energyRange = `${row.clearEnergyRangeKWhM2[0].toFixed(2)}–${row.clearEnergyRangeKWhM2[1].toFixed(2)}`;
  const dliRange = `${row.clearDliRangeMol[0].toFixed(2)}–${row.clearDliRangeMol[1].toFixed(2)}`;
  const statusCell =
    row.statusLabel && row.filteredHours > 0
      ? `${row.statusLabel}; ${row.filteredHours.toFixed(2)} h bare-branch filtered`
      : (row.statusLabel ?? 'ok');
  return { arr, lve, filtArrive, filtLeave, filtWindow, energyRange, dliRange, statusCell };
}

function renderForecastTableLines(
  heading: string,
  rows: readonly SpotSevenDayRow[],
): string[] {
  const lines: string[] = [
    `### ${heading}`,
    '| Date | Sunrise–Sunset | Clear Sun Arrives (band) | Clear Sun Leaves (band) | Direct Sun [min, max] h | Filtered Bare-Branch | Filtered h | Clear Energy [Evg, Dec] kWh/m² | Clear DLI [Evg, Dec] mol/m²/d | Status |',
    '|---|---|---|---|---|---:|---:|---:|---:|---|',
  ];
  for (const row of rows) {
    const f = formatForecastRowValues(row);
    lines.push(
      `| ${row.date} | ${row.sunriseToSunset} | ${f.arr} | ${f.lve} | ${row.directSunH[0].toFixed(2)}–${row.directSunH[1].toFixed(2)} h | ${f.filtWindow} | ${row.filteredHours.toFixed(2)} h | ${f.energyRange} | ${f.dliRange} | ${f.statusCell} |`,
    );
  }
  lines.push('');
  return lines;
}

export type SeasonalBenchmarkEntry = {
  label: string;
  leaf: 'on' | 'off';
  row: SpotSevenDayRow;
};

function renderSeasonalBenchmarksTableLines(
  tz: string,
  entries: readonly SeasonalBenchmarkEntry[],
): string[] {
  const lines: string[] = [
    `### Seasonal Benchmarks (Mar 20, Jun 21, Sep 22, ${tz})`,
    '| Season (Leaf) | Date | Sunrise–Sunset | Clear Sun Arrives (band) | Clear Sun Leaves (band) | Filtered Arrives | Filtered Leaves | Direct Sun [min, max] h | Filtered h | Clear Energy [Evg, Dec] kWh/m² | Clear DLI [Evg, Dec] mol/m²/d | Status |',
    '|---|---|---|---|---|---|---|---:|---:|---:|---:|---|',
  ];
  for (const entry of entries) {
    const { row } = entry;
    const f = formatForecastRowValues(row);
    lines.push(
      `| ${entry.label} (leaf-${entry.leaf}) | ${row.date} | ${row.sunriseToSunset} | ${f.arr} | ${f.lve} | ${f.filtArrive} | ${f.filtLeave} | ${row.directSunH[0].toFixed(2)}–${row.directSunH[1].toFixed(2)} h | ${row.filteredHours.toFixed(2)} h | ${f.energyRange} | ${f.dliRange} | ${f.statusCell} |`,
    );
  }
  lines.push('');
  return lines;
}

function cleanupStalePerSpotFiles(
  reportsDir: string,
  activeSpotIds: ReadonlySet<string>,
): void {
  const perSpotSuffixes = ['.horizon.svg', '.canopy-hist.svg', '.mask.json'];
  for (const fname of fs.readdirSync(reportsDir)) {
    const suffix = perSpotSuffixes.find((ext) => fname.endsWith(ext));
    if (!suffix) continue;
    const spotIdPrefix = fname.slice(0, -suffix.length);
    if (!activeSpotIds.has(spotIdPrefix)) {
      fs.unlinkSync(path.join(reportsDir, fname));
    }
  }
}

export type StoredSpotMaskReport = {
  spotId: string;
  spotLabel: string;
  tz: string;
  spotGroundElevM: number;
  spotGroundSampleCount: number;
  hEyeM: number;
  localTilt: LocalTerrainTilt;
  localTiltRaw: LocalTerrainTilt;
  corridorSnap: Omit<LowCanopySnapResult, 'snappedLat' | 'snappedLon'>;
  leafOnMask: SurfaceAnalysisResult['leafOnMask'];
  leafOffMask: SurfaceAnalysisResult['leafOffMask'];
  combinedMask: SurfaceAnalysisResult['combinedMask'];
  terrainMask: SurfaceAnalysisResult['terrainMask'];
  dsmLocalMask: SurfaceAnalysisResult['dsmLocalMask'];
  occluderCounts: Record<OccluderKind, number>;
  diagnosticOccluderCounts: Record<OccluderKind, number>;
  buildingFootprints: {
    source: string;
    count: number;
    bufferM: number;
  };
  observations: SurfaceAnalysisResult['observations'];
  canopySummary: SurfaceAnalysisResult['canopySummary'];
  assumptions: SurfaceAnalysisResult['assumptions'];
  bins: SurfaceAnalysisResult['bins'];
  sevenDayForecast: SpotSevenDayRow[];
  summerSolsticeForecast: SpotSevenDayRow[];
  seasonalBenchmarks: SeasonalBenchmarkEntry[];
  generatedAtUtc: string;
};

async function main(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');

  const dsm1m = readSurfaceClip('dsm_1m');
  const dtm1m = readSurfaceClip('dtm_1m');
  const dsm2m = readSurfaceClip('dsm_2m');
  const dtm2m = readSurfaceClip('dtm_2m');
  const buildings = readBuildingFootprints();
  const bareAllYear = readBareAllYearZones();

  const spots = loadTestSpots();
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  cleanupStalePerSpotFiles(REPORTS_DIR, new Set(spots.map((s) => s.id)));

  const canopyMapSvg = geodata.renderCanopyOverviewSvg(dsm1m, dtm1m, spots, {
    buildingFootprints: buildings?.footprints,
    buildingBufferM: 1.0,
    bareAllYearZones: bareAllYear.zones,
  });
  fs.writeFileSync(
    path.join(REPORTS_DIR, 'canopy-map-40m.svg'),
    canopyMapSvg,
    'utf8',
  );

  const startDate = parseStartDate(spots[0]!.tz);
  const days = parseDays(7);
  const year = startDate.slice(0, 4);
  const solsticeDate = `${year}-06-21`;
  const footprintSourceLabel = buildings?.source ?? 'none';
  const footprintCount = buildings?.footprints.length ?? 0;
  const mdLines: string[] = [
    '# SunSpot Phase 3 — Geodata Sanity Report (Anonymized)',
    '',
    `- **Generated (UTC):** ${new Date().toISOString()}`,
    '- **Zone 1 (0–100 m):** 1 m HRDEM DSM + 1 m HRDEM DTM (`z_ground` = 3×3 DTM mean, default `hEyeM = 0.4 m`, `d < 3.0 m` DSM requires canopy `≥ 1.5 m`)',
    '- **Zone 2 (100 m–2 km):** 2 m HRDEM mosaic DSM (combined) + 2 m mosaic DTM (`d >= 3.0 m`, separate terrain-only mask)',
    `- **Occluder classifier:** Authoritative building footprints (\`${footprintSourceLabel}\`, ${footprintCount} polygons, +1.0 m buffer → \`structure\`; tagged standing dead-tree zones/sectors (${bareAllYear.zones.length} zones, ${bareAllYear.sectors.length} sectors) → \`bare_all_year\`; other raised obstacles → \`vegetation\`; bare earth → \`terrain\`), plus legacy 3×3 DSM roughness retained as \`diagnosticRoughnessOccluder\``,
    '- **Leaf state on raw lidar observations:** `leaf: "unknown"` (2022-10-01..24 campaign window spans autumn transition without swath-level dates)',
    '- **Canopy overview map:** `canopy-map-40m.svg` (40×40 m 1 m `DSM − DTM`, building footprints + 1 m buffer, 5 m GPS rings, snap indicators)',
    '- **Privacy:** Exact coordinates redacted; spots identified strictly by ID/label.',
    '',
  ];

  const allSummaries: StoredSpotMaskReport[] = [];

  for (const spot of spots) {
    const analysis = geodata.analyzeSurface(spot, dsm1m, dtm1m, {
      farDsm: dsm2m,
      farDtm: dtm2m,
      radiusM: 100,
      terrainRadiusM: 2000,
      datasetId: 'NRCAN-FHIMP-Quinte-2022-1m+8_2-mosaic-2m',
      buildingFootprints: buildings?.footprints,
      buildingBufferM: 1.0,
      buildingFootprintsSource: buildings?.source ?? 'none',
      bareAllYearZones: bareAllYear.zones,
      bareAllYearSectors: bareAllYear.sectors,
    });

    const snapRaw = geodata.findNearestLowCanopySpot(spot, dsm1m, dtm1m, {
      maxSearchM: 6,
      maxCanopyM: 1.5,
    });
    const corridorSnap: Omit<LowCanopySnapResult, 'snappedLat' | 'snappedLon'> = {
      found: snapRaw.found,
      snappedEastM: snapRaw.snappedEastM,
      snappedNorthM: snapRaw.snappedNorthM,
      shiftM: snapRaw.shiftM,
      directionDeg: snapRaw.directionDeg,
      directionCompass: snapRaw.directionCompass,
      canopyBeforeM: snapRaw.canopyBeforeM,
      canopyAfterM: snapRaw.canopyAfterM,
      lowCellsWithin5m: snapRaw.lowCellsWithin5m,
    };

    const spotWithElev: Spot = {
      ...spot,
      elevM: Math.round(analysis.spotGroundElevM),
      slopeDeg: analysis.localTilt.slopeDeg,
      aspectDeg: analysis.localTilt.aspectDeg,
    };

    const forecast = geodata.computeSevenDayForecast(
      spotWithElev,
      analysis.leafOffMask,
      startDate,
      days,
      engine.evaluateDay,
      engine.sunPosition,
    );
    const summerSolsticeForecast = geodata.computeSevenDayForecast(
      spotWithElev,
      analysis.leafOnMask,
      solsticeDate,
      1,
      engine.evaluateDay,
      engine.sunPosition,
    );
    const mar20Row = geodata.computeSevenDayForecast(
      spotWithElev,
      analysis.leafOffMask,
      `${year}-03-20`,
      1,
      engine.evaluateDay,
      engine.sunPosition,
    )[0]!;
    const sep22Row = geodata.computeSevenDayForecast(
      spotWithElev,
      analysis.leafOnMask,
      `${year}-09-22`,
      1,
      engine.evaluateDay,
      engine.sunPosition,
    )[0]!;
    const seasonalBenchmarks: SeasonalBenchmarkEntry[] = [
      { label: 'Spring Equinox (Mar 20)', leaf: 'off', row: mar20Row },
      { label: 'Summer Solstice (Jun 21)', leaf: 'on', row: summerSolsticeForecast[0]! },
      { label: 'Autumn Equinox (Sep 22)', leaf: 'on', row: sep22Row },
    ];

    const sunPaths = geodata.buildSunPathSeries(
      spotWithElev,
      [
        { label: 'Jun 21', date: solsticeDate },
        { label: 'Sep 22', date: `${year}-09-22` },
        { label: 'Dec 21', date: `${year}-12-21` },
      ],
      engine.sunPosition,
    );

    const histSvg = geodata.renderCanopyHistogramSvg(spot.label, analysis.canopySummary);
    const horizonSvg = geodata.renderHorizonMaskSvg(spot.label, analysis.bins, {
      sunPaths,
      showTerrainOnly: true,
    });

    fs.writeFileSync(
      path.join(REPORTS_DIR, `${spot.id}.canopy-hist.svg`),
      histSvg,
      'utf8',
    );
    fs.writeFileSync(
      path.join(REPORTS_DIR, `${spot.id}.horizon.svg`),
      horizonSvg,
      'utf8',
    );

    const occluderCounts = countOccludersBy(analysis.bins, (b) => b.occluder);
    const diagnosticOccluderCounts = countOccludersBy(
      analysis.bins,
      (b) => b.diagnosticRoughnessOccluder,
    );
    const buildingFootprintsMeta = {
      source: analysis.assumptions.buildingFootprintsSource,
      count: analysis.assumptions.buildingFootprintCount,
      bufferM: analysis.assumptions.buildingBufferM,
    };
    const localTiltRaw = analysis.localTiltRaw ?? analysis.localTilt;
    const stored: StoredSpotMaskReport = {
      spotId: spot.id,
      spotLabel: spot.label,
      tz: spot.tz,
      spotGroundElevM: Number(analysis.spotGroundElevM.toFixed(2)),
      spotGroundSampleCount: analysis.spotGroundSampleCount,
      hEyeM: analysis.hEyeM,
      localTilt: analysis.localTilt,
      localTiltRaw,
      corridorSnap,
      leafOnMask: analysis.leafOnMask,
      leafOffMask: analysis.leafOffMask,
      combinedMask: analysis.combinedMask,
      terrainMask: analysis.terrainMask,
      dsmLocalMask: analysis.dsmLocalMask,
      occluderCounts,
      diagnosticOccluderCounts,
      buildingFootprints: buildingFootprintsMeta,
      observations: analysis.observations,
      canopySummary: analysis.canopySummary,
      assumptions: analysis.assumptions,
      bins: analysis.bins,
      sevenDayForecast: forecast,
      summerSolsticeForecast,
      seasonalBenchmarks,
      generatedAtUtc: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(REPORTS_DIR, `${spot.id}.mask.json`),
      JSON.stringify(stored, null, 2),
      'utf8',
    );
    allSummaries.push(stored);

    const farDsmDominantBins = analysis.bins.filter(
      (b) => b.dominantZone === 'dsm-2km',
    ).length;
    const terrainPeak = Math.max(...analysis.bins.map((b) => b.terrainElDeg));
    const combinedPeak = Math.max(...analysis.bins.map((b) => b.combinedElDeg));

    const corridorDesc = !corridorSnap.found
      ? 'no <1.5 m cell within 6 m'
      : corridorSnap.shiftM <= 0.25
        ? `already inside low corridor (${corridorSnap.canopyBeforeM.toFixed(2)} m)`
        : `${corridorSnap.shiftM.toFixed(2)} m ${corridorSnap.directionCompass} (${corridorSnap.directionDeg.toFixed(0)}°, ΔE=${corridorSnap.snappedEastM.toFixed(1)} m, ΔN=${corridorSnap.snappedNorthM.toFixed(1)} m → ${corridorSnap.canopyAfterM.toFixed(2)} m)`;

    const excludedCells = analysis.localTilt.excludedBuildingCells ?? 0;
    mdLines.push(
      `## ${spot.label} (\`${spot.id}\`)`,
      `- **Ground elev (3×3 DTM mean, ${analysis.spotGroundSampleCount} cells):** ${analysis.spotGroundElevM.toFixed(2)} m | **Eye height:** ${analysis.hEyeM.toFixed(2)} m`,
      `- **Local 5 m tilt (building-excluded):** ${analysis.localTilt.slopeDeg.toFixed(1)}° slope facing ${analysis.localTilt.aspectDeg.toFixed(0)}° (${analysis.localTilt.sampleCount} cells; excluded ${excludedCells} bldg cells) | **Raw unfiltered:** ${localTiltRaw.slopeDeg.toFixed(1)}° facing ${localTiltRaw.aspectDeg.toFixed(0)}° (${localTiltRaw.sampleCount} cells)`,
      `- **Spot canopy & corridor:** ${corridorSnap.canopyBeforeM.toFixed(2)} m at spot | **<1.5 m cells within 5 m:** ${corridorSnap.lowCellsWithin5m} | **Nearest low corridor:** ${corridorDesc}`,
      `- **100 m Canopy (DSM − DTM):** median ${analysis.canopySummary.medianM.toFixed(1)} m, P90 ${analysis.canopySummary.p90M.toFixed(1)} m, max ${analysis.canopySummary.maxM.toFixed(1)} m, woody (≥1.5 m) ${analysis.canopySummary.woodyFractionPct.toFixed(0)}%`,
      `- **Horizon peaks:** Combined ${combinedPeak.toFixed(1)}° | Terrain-only (DTM 3 m–2 km) ${terrainPeak.toFixed(1)}° | Zone 2 (2 m mosaic DSM) dominant bins: ${farDsmDominantBins}/360`,
      `- **Building footprints:** source \`${buildingFootprintsMeta.source}\` (${buildingFootprintsMeta.count} footprints, +${buildingFootprintsMeta.bufferM.toFixed(1)} m buffer)`,
      `- **Occluders AFTER (footprints, 360°):** ${formatOccluderSummary(occluderCounts)}`,
      `- **Occluders BEFORE (3×3 roughness diagnostic, 360°):** ${formatOccluderSummary(diagnosticOccluderCounts)}`,
      `- **Cardinals (max combined vs terrain):** ${summarizeCardinals(analysis.bins)}`,
      `- **Plots:** \`canopy-map-40m.svg\`, \`${spot.id}.canopy-hist.svg\`, \`${spot.id}.horizon.svg\``,
      '',
      ...renderForecastTableLines(
        `Forecast (${days} day${days === 1 ? '' : 's'} from ${startDate}, ${spot.tz}, leaf-off prior)`,
        forecast,
      ),
      ...renderSeasonalBenchmarksTableLines(spot.tz, seasonalBenchmarks),
    );
  }

  const reportText = mdLines.join('\n');
  fs.writeFileSync(path.join(REPORTS_DIR, 'sanity-report.md'), reportText, 'utf8');
  fs.writeFileSync(
    path.join(REPORTS_DIR, 'sanity-summary.json'),
    JSON.stringify(
      allSummaries.map((s) => ({
        spotId: s.spotId,
        spotLabel: s.spotLabel,
        spotGroundElevM: s.spotGroundElevM,
        hEyeM: s.hEyeM,
        localTilt: s.localTilt,
        localTiltRaw: s.localTiltRaw,
        corridorSnap: s.corridorSnap,
        buildingFootprints: s.buildingFootprints,
        occluderCounts: s.occluderCounts,
        diagnosticOccluderCounts: s.diagnosticOccluderCounts,
        canopySummary: s.canopySummary,
        sevenDayForecast: s.sevenDayForecast,
        summerSolsticeForecast: s.summerSolsticeForecast,
        seasonalBenchmarks: s.seasonalBenchmarks,
      })),
      null,
      2,
    ),
    'utf8',
  );

  console.log(reportText);
}

main().catch((err: unknown) => {
  console.error('generateSanityReport failed:', err);
  process.exitCode = 1;
});
