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

function countOccluders(
  bins: SurfaceAnalysisResult['bins'],
): Record<OccluderKind, number> {
  const counts: Record<OccluderKind, number> = {
    terrain: 0,
    vegetation: 0,
    structure: 0,
    unknown: 0,
  };
  for (const b of bins) {
    counts[b.occluder] = counts[b.occluder] + 1;
  }
  return counts;
}

export type StoredSpotMaskReport = {
  spotId: string;
  spotLabel: string;
  tz: string;
  spotGroundElevM: number;
  spotGroundSampleCount: number;
  hEyeM: number;
  localTilt: LocalTerrainTilt;
  corridorSnap: Omit<LowCanopySnapResult, 'snappedLat' | 'snappedLon'>;
  leafOnMask: SurfaceAnalysisResult['leafOnMask'];
  leafOffMask: SurfaceAnalysisResult['leafOffMask'];
  combinedMask: SurfaceAnalysisResult['combinedMask'];
  terrainMask: SurfaceAnalysisResult['terrainMask'];
  dsmLocalMask: SurfaceAnalysisResult['dsmLocalMask'];
  occluderCounts: Record<OccluderKind, number>;
  observations: SurfaceAnalysisResult['observations'];
  canopySummary: SurfaceAnalysisResult['canopySummary'];
  assumptions: SurfaceAnalysisResult['assumptions'];
  bins: SurfaceAnalysisResult['bins'];
  sevenDayForecast: SpotSevenDayRow[];
  generatedAtUtc: string;
};

async function main(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');

  const dsm1m = readSurfaceClip('dsm_1m');
  const dtm1m = readSurfaceClip('dtm_1m');
  const dsm2m = readSurfaceClip('dsm_2m');
  const dtm2m = readSurfaceClip('dtm_2m');

  const spots = loadTestSpots();
  fs.mkdirSync(REPORTS_DIR, { recursive: true });

  const canopyMapSvg = geodata.renderCanopyMapSvg(dsm1m, dtm1m, spots);
  fs.writeFileSync(
    path.join(REPORTS_DIR, 'canopy-map-40m.svg'),
    canopyMapSvg,
    'utf8',
  );

  const startDate = parseStartDate(spots[0]!.tz);
  const days = parseDays(7);
  const year = startDate.slice(0, 4);
  const mdLines: string[] = [
    '# SunSpot Phase 3 — Geodata Sanity Report (Anonymized)',
    '',
    `- **Generated (UTC):** ${new Date().toISOString()}`,
    '- **Zone 1 (0–100 m):** 1 m HRDEM DSM + 1 m HRDEM DTM (`z_ground` = 3×3 DTM mean, default `hEyeM = 0.4 m`, `d < 3.0 m` DSM requires canopy `≥ 1.5 m`)',
    '- **Zone 2 (100 m–2 km):** 2 m HRDEM mosaic DSM (combined) + 2 m mosaic DTM (`d >= 3.0 m`, separate terrain-only mask)',
    '- **Leaf state on raw lidar observations:** `leaf: "unknown"` (2022-10-01..24 campaign window spans autumn transition without swath-level dates)',
    '- **Canopy overview map:** `canopy-map-40m.svg` (40×40 m 1 m `DSM − DTM`, 5 m GPS rings, snap indicators)',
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

    const sunPaths = geodata.buildSunPathSeries(
      spotWithElev,
      [
        { label: 'Jun 21', date: `${year}-06-21` },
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

    const occluderCounts = countOccluders(analysis.bins);
    const stored: StoredSpotMaskReport = {
      spotId: spot.id,
      spotLabel: spot.label,
      tz: spot.tz,
      spotGroundElevM: Number(analysis.spotGroundElevM.toFixed(2)),
      spotGroundSampleCount: analysis.spotGroundSampleCount,
      hEyeM: analysis.hEyeM,
      localTilt: analysis.localTilt,
      corridorSnap,
      leafOnMask: analysis.leafOnMask,
      leafOffMask: analysis.leafOffMask,
      combinedMask: analysis.combinedMask,
      terrainMask: analysis.terrainMask,
      dsmLocalMask: analysis.dsmLocalMask,
      occluderCounts,
      observations: analysis.observations,
      canopySummary: analysis.canopySummary,
      assumptions: analysis.assumptions,
      bins: analysis.bins,
      sevenDayForecast: forecast,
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

    mdLines.push(
      `## ${spot.label} (\`${spot.id}\`)`,
      `- **Ground elev (3×3 DTM mean, ${analysis.spotGroundSampleCount} cells):** ${analysis.spotGroundElevM.toFixed(2)} m | **Eye height:** ${analysis.hEyeM.toFixed(2)} m | **Local 5 m tilt:** ${analysis.localTilt.slopeDeg.toFixed(1)}° slope facing ${analysis.localTilt.aspectDeg.toFixed(0)}° (${analysis.localTilt.sampleCount} cells)`,
      `- **Spot canopy & corridor:** ${corridorSnap.canopyBeforeM.toFixed(2)} m at spot | **<1.5 m cells within 5 m:** ${corridorSnap.lowCellsWithin5m} | **Nearest low corridor:** ${corridorDesc}`,
      `- **100 m Canopy (DSM − DTM):** median ${analysis.canopySummary.medianM.toFixed(1)} m, P90 ${analysis.canopySummary.p90M.toFixed(1)} m, max ${analysis.canopySummary.maxM.toFixed(1)} m, woody (≥1.5 m) ${analysis.canopySummary.woodyFractionPct.toFixed(0)}%`,
      `- **Horizon peaks:** Combined ${combinedPeak.toFixed(1)}° | Terrain-only (DTM 3 m–2 km) ${terrainPeak.toFixed(1)}° | Zone 2 (2 m mosaic DSM) dominant bins: ${farDsmDominantBins}/360`,
      `- **Occluders (360°):** vegetation ${occluderCounts.vegetation} | structure ${occluderCounts.structure} | terrain ${occluderCounts.terrain} | unknown ${occluderCounts.unknown}`,
      `- **Cardinals (max combined vs terrain):** ${summarizeCardinals(analysis.bins)}`,
      `- **Plots:** \`canopy-map-40m.svg\`, \`${spot.id}.canopy-hist.svg\`, \`${spot.id}.horizon.svg\``,
      '',
      `### Forecast (${days} day${days === 1 ? '' : 's'} from ${startDate}, ${spot.tz}, leaf-off prior)`,
      '| Date | Sunrise–Sunset | Clear Sun Arrives (band) | Clear Sun Leaves (band) | Direct Sun [min, max] h | Filtered Bare-Branch | Filtered h | Clear Energy [Evg, Dec] kWh/m² | Clear DLI [Evg, Dec] mol/m²/d | Status |',
      '|---|---|---|---|---|---:|---:|---:|---:|---|',
    );

    for (const row of forecast) {
      const arr =
        row.predictedArrive && row.earliestArrive
          ? `${row.predictedArrive} (from ${row.earliestArrive})`
          : (row.predictedArrive ?? 'no clear-sun hours');
      const lve =
        row.predictedLeave && row.latestLeave
          ? `${row.predictedLeave} (to ${row.latestLeave})`
          : (row.predictedLeave ?? 'no clear-sun hours');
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
      mdLines.push(
        `| ${row.date} | ${row.sunriseToSunset} | ${arr} | ${lve} | ${row.directSunH[0].toFixed(2)}–${row.directSunH[1].toFixed(2)} h | ${filtWindow} | ${row.filteredHours.toFixed(2)} h | ${energyRange} | ${dliRange} | ${statusCell} |`,
      );
    }
    mdLines.push('');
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
        corridorSnap: s.corridorSnap,
        occluderCounts: s.occluderCounts,
        canopySummary: s.canopySummary,
        sevenDayForecast: s.sevenDayForecast,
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
