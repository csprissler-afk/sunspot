/**
 * CLI + lightweight localhost HTML validator backed by gitignored `data/ground-truth.json`
 * and interactive 40×40 m canopy-height spot-positioning map (`data/test-spots.json`).
 * Supports two observed times per transition:
 *  - Arrival: "first dappled light" and "clear sun (sharp shadow)"
 *  - Departure: "clear sun (sharp shadow)" ends and "last dappled light"
 * Reports minute errors against both times + implied horizon angle deltas, and flags
 * predictions falling between dappled and clear-sun times as
 * "consistent with bare-branch transmission".
 *
 * Usage:
 *   node tools/geo/validateGroundTruth.ts report
 *   node tools/geo/validateGroundTruth.ts log --spot=middle --date=2026-11-29 --arrive-dappled=09:15 --arrive-clear=09:35 --depart-clear=15:05 --depart-dappled=15:20 [--meter-open=28000 --meter-canopy=12500 --meter-shade=3200 --meter-time=12:15 --meter-unit=lux] [--sky=clear] [--notes="..."]
 *   node tools/geo/validateGroundTruth.ts serve [--port=4175]
 */
import './_register.ts';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { HorizonMask, Spot } from '../../contracts/types.ts';
import type {
  BareAllYearZonesCollection,
  BuildingFootprintCollection,
  GroundTruthComparison,
  GroundTruthEntry,
  GroundTruthLightMeterReading,
  GroundTruthSkyCondition,
  SurfaceGrid,
} from '../../src/geodata/types.ts';
import {
  GROUND_TRUTH_PATH,
  REPORTS_DIR,
  loadGroundTruthEntries,
  loadTestSpots,
  readBareAllYearZones,
  readBuildingFootprints,
  readSurfaceClip,
  saveBareAllYearZones,
  saveGroundTruthEntries,
  saveUpdatedTestSpots,
  upsertSpotWithOffset,
  type LoadedSpot,
  type SpotPlacementMetadata,
} from './io.ts';
import type { StoredSpotMaskReport } from './generateSanityReport.ts';

function parseFlag(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

type ClipBundle = {
  dsm1m: SurfaceGrid;
  dtm1m: SurfaceGrid;
  dsm2m: SurfaceGrid;
  dtm2m: SurfaceGrid;
};

function tryLoadClips(): ClipBundle | null {
  try {
    return {
      dsm1m: readSurfaceClip('dsm_1m'),
      dtm1m: readSurfaceClip('dtm_1m'),
      dsm2m: readSurfaceClip('dsm_2m'),
      dtm2m: readSurfaceClip('dtm_2m'),
    };
  } catch {
    return null;
  }
}

async function loadSpotsAndMasks(forceRecompute = false): Promise<{
  loadedSpots: LoadedSpot[];
  spotsById: Map<string, Spot>;
  masksBySpotId: Map<string, HorizonMask>;
  spotLabels: Map<string, string>;
  clips: ClipBundle | null;
  buildings: BuildingFootprintCollection | null;
  bareAllYear: BareAllYearZonesCollection;
}> {
  const geodata = await import('../../src/geodata/index.ts');
  const loadedSpots = loadTestSpots();
  const spotsById = new Map<string, Spot>();
  const masksBySpotId = new Map<string, HorizonMask>();
  const spotLabels = new Map<string, string>();
  const clips = tryLoadClips();
  const buildings = readBuildingFootprints();
  const bareAllYear = readBareAllYearZones();

  for (const s of loadedSpots) {
    spotLabels.set(s.id, s.label);
    const cachedPath = path.join(REPORTS_DIR, `${s.id}.mask.json`);
    if (!forceRecompute && fs.existsSync(cachedPath)) {
      const cached = JSON.parse(
        fs.readFileSync(cachedPath, 'utf8'),
      ) as StoredSpotMaskReport;
      spotsById.set(s.id, {
        ...s,
        elevM: Math.round(cached.spotGroundElevM),
        slopeDeg: cached.localTilt?.slopeDeg,
        aspectDeg: cached.localTilt?.aspectDeg,
      });
      masksBySpotId.set(s.id, cached.leafOffMask ?? cached.combinedMask);
    } else if (clips) {
      const analysis = geodata.analyzeSurface(s, clips.dsm1m, clips.dtm1m, {
        farDsm: clips.dsm2m,
        farDtm: clips.dtm2m,
        buildingFootprints: buildings?.footprints,
        buildingBufferM: 1.0,
        buildingFootprintsSource: buildings?.source ?? 'none',
        bareAllYearZones: bareAllYear.zones,
        bareAllYearSectors: bareAllYear.sectors,
      });
      spotsById.set(s.id, {
        ...s,
        elevM: Math.round(analysis.spotGroundElevM),
        slopeDeg: analysis.localTilt.slopeDeg,
        aspectDeg: analysis.localTilt.aspectDeg,
      });
      masksBySpotId.set(s.id, analysis.leafOffMask);
    } else {
      throw new Error(
        `Missing both cached mask (${cachedPath}) and surface clips in data/geodata/clips/. Run fetchClips.ts first.`,
      );
    }
  }

  return { loadedSpots, spotsById, masksBySpotId, spotLabels, clips, buildings, bareAllYear };
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderStatusBadge(status: string, consistent: boolean): string {
  if (consistent) {
    return '<span class="badge badge-ok">✓ consistent with bare-branch transmission</span>';
  }
  return `<span class="badge badge-warn">• ${escapeHtml(status)}</span>`;
}

function fmtMin(v: number | null): string {
  if (v === null) return '—';
  return `${v > 0 ? '+' : ''}${v} min`;
}

function fmtDeg(v: number | null): string {
  if (v === null) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}°`;
}

type InteractiveMapFootprint = {
  id: string;
  label: string;
  source: string;
  ringsEnu: Array<Array<{ eastM: number; northM: number }>>;
};

type InteractiveMapAnchor = {
  id: string;
  label: string;
  relEastM: number;
  relNorthM: number;
  lat: number;
  lon: number;
};

type InteractiveMapBareZone = {
  id: string;
  label: string;
  centroidEastM: number;
  centroidNorthM: number;
  ringEnu: Array<{ eastM: number; northM: number }>;
};

type InteractiveMapBareSector = {
  index: number;
  spotId: string;
  startAzDeg: number;
  endAzDeg: number;
  label: string;
};

type InteractiveMapPayload = {
  available: boolean;
  spanM: number;
  halfSpanM: number;
  cells: Array<{ eastM: number; northM: number; chmM: number | null }>;
  footprints: InteractiveMapFootprint[];
  anchors: InteractiveMapAnchor[];
  bareZones: InteractiveMapBareZone[];
  bareSectors: InteractiveMapBareSector[];
  spots: Array<{
    id: string;
    label: string;
    relEastM: number;
    relNorthM: number;
    origEastM: number;
    origNorthM: number;
    canopyAtSpotM: number;
    lowCellsWithin5m: number;
    snapRelEastM: number;
    snapRelNorthM: number;
    snapShiftM: number;
    snapDirectionCompass: string;
    snapCanopyM: number;
    snapFound: boolean;
  }>;
};

function cornerCardinalTag(de: number, dn: number): string {
  const ns = dn >= 0 ? 'N' : 'S';
  const ew = de >= 0 ? 'E' : 'W';
  return `${ns}${ew}`;
}

async function buildInteractiveMapPayload(
  loadedSpots: readonly LoadedSpot[],
  clips: ClipBundle | null,
  buildings: BuildingFootprintCollection | null,
  bareAllYear: BareAllYearZonesCollection,
  centerLat: number,
  centerLon: number,
): Promise<InteractiveMapPayload> {
  if (!clips) {
    return {
      available: false,
      spanM: 40,
      halfSpanM: 20,
      cells: [],
      footprints: [],
      anchors: [],
      bareZones: [],
      bareSectors: [],
      spots: [],
    };
  }
  const geodata = await import('../../src/geodata/index.ts');
  const spanM = 40;
  const halfSpanM = 20;

  const dsmCenterAnchor = {
    spotEastM: geodata.latLonToEnu(centerLat, centerLon, clips.dsm1m.anchorLat, clips.dsm1m.anchorLon).eastM,
    spotNorthM: geodata.latLonToEnu(centerLat, centerLon, clips.dsm1m.anchorLat, clips.dsm1m.anchorLon).northM,
  };
  const dtmCenterAnchor = {
    spotEastM: geodata.latLonToEnu(centerLat, centerLon, clips.dtm1m.anchorLat, clips.dtm1m.anchorLon).eastM,
    spotNorthM: geodata.latLonToEnu(centerLat, centerLon, clips.dtm1m.anchorLat, clips.dtm1m.anchorLon).northM,
  };

  const cells: Array<{ eastM: number; northM: number; chmM: number | null }> = [];
  for (let r = 0; r < spanM; r++) {
    const northM = halfSpanM - 0.5 - r;
    for (let c = 0; c < spanM; c++) {
      const eastM = -halfSpanM + 0.5 + c;
      const zS = geodata.sampleSurfaceAtEnuOffset(clips.dsm1m, dsmCenterAnchor, eastM, northM);
      const zT = geodata.sampleSurfaceAtEnuOffset(clips.dtm1m, dtmCenterAnchor, eastM, northM);
      const chmM = zS !== null && zT !== null ? Number(Math.max(0, zS - zT).toFixed(2)) : null;
      cells.push({ eastM, northM, chmM });
    }
  }

  const footprints: InteractiveMapFootprint[] = [];
  const anchors: InteractiveMapAnchor[] = [];
  const nearClipM = 60;
  for (const fp of buildings?.footprints ?? []) {
    if (!fp.rings || fp.rings.length === 0) continue;
    let minE = Infinity;
    let maxE = -Infinity;
    let minN = Infinity;
    let maxN = -Infinity;
    let sumE = 0;
    let sumN = 0;
    let outerPtsCount = 0;

    const ringsEnu = fp.rings.map((ring, rIdx) =>
      ring.map((pt) => {
        const enu = geodata.latLonToEnu(pt.lat, pt.lon, centerLat, centerLon);
        const eastM = Number(enu.eastM.toFixed(2));
        const northM = Number(enu.northM.toFixed(2));
        if (rIdx === 0) {
          if (eastM < minE) minE = eastM;
          if (eastM > maxE) maxE = eastM;
          if (northM < minN) minN = northM;
          if (northM > maxN) maxN = northM;
          sumE += eastM;
          sumN += northM;
          outerPtsCount++;
        }
        return { eastM, northM };
      }),
    );

    if (
      outerPtsCount < 3 ||
      maxE < -nearClipM ||
      minE > nearClipM ||
      maxN < -nearClipM ||
      minN > nearClipM
    ) {
      continue;
    }

    const bldgLabel = `Bldg ${footprints.length + 1}`;
    footprints.push({
      id: fp.id,
      label: bldgLabel,
      source: fp.source,
      ringsEnu,
    });

    const outerLatLon = fp.rings[0]!;
    const outerEnu = ringsEnu[0]!;
    const centE = sumE / outerPtsCount;
    const centN = sumN / outerPtsCount;
    let cornerNum = 0;
    for (let i = 0; i < outerLatLon.length; i++) {
      const pt = outerLatLon[i]!;
      const enu = outerEnu[i]!;
      // Skip duplicate closing vertex
      if (
        i === outerLatLon.length - 1 &&
        Math.abs(pt.lat - outerLatLon[0]!.lat) < 1e-8 &&
        Math.abs(pt.lon - outerLatLon[0]!.lon) < 1e-8
      ) {
        continue;
      }
      if (Math.abs(enu.eastM) > 40 || Math.abs(enu.northM) > 40) continue;
      cornerNum++;
      const dir = cornerCardinalTag(enu.eastM - centE, enu.northM - centN);
      anchors.push({
        id: `${fp.id}-c${cornerNum}`,
        label: `${bldgLabel} corner ${cornerNum} (${dir}, ΔE=${enu.eastM >= 0 ? '+' : ''}${enu.eastM.toFixed(1)}, ΔN=${enu.northM >= 0 ? '+' : ''}${enu.northM.toFixed(1)} m)`,
        relEastM: enu.eastM,
        relNorthM: enu.northM,
        lat: pt.lat,
        lon: pt.lon,
      });
    }
  }

  const spots = loadedSpots.map((sp) => {
    const curEnu = geodata.latLonToEnu(sp.lat, sp.lon, centerLat, centerLon);
    const origEnu = geodata.latLonToEnu(sp.originalLat, sp.originalLon, centerLat, centerLon);
    const snap = geodata.findNearestLowCanopySpot(sp, clips.dsm1m, clips.dtm1m, {
      maxSearchM: 6,
      maxCanopyM: 1.5,
    });
    return {
      id: sp.id,
      label: sp.label,
      relEastM: Number(curEnu.eastM.toFixed(2)),
      relNorthM: Number(curEnu.northM.toFixed(2)),
      origEastM: Number(origEnu.eastM.toFixed(2)),
      origNorthM: Number(origEnu.northM.toFixed(2)),
      canopyAtSpotM: snap.canopyBeforeM,
      lowCellsWithin5m: snap.lowCellsWithin5m,
      snapRelEastM: Number((curEnu.eastM + snap.snappedEastM).toFixed(2)),
      snapRelNorthM: Number((curEnu.northM + snap.snappedNorthM).toFixed(2)),
      snapShiftM: snap.shiftM,
      snapDirectionCompass: snap.directionCompass,
      snapCanopyM: snap.canopyAfterM,
      snapFound: snap.found,
    };
  });

  const bareZones: InteractiveMapBareZone[] = bareAllYear.zones
    .filter((z) => z.ring && z.ring.length >= 3)
    .map((z, idx) => {
      let sumE = 0;
      let sumN = 0;
      const ringEnu = z.ring.map((pt) => {
        const enu = geodata.latLonToEnu(pt.lat, pt.lon, centerLat, centerLon);
        const eastM = Number(enu.eastM.toFixed(2));
        const northM = Number(enu.northM.toFixed(2));
        sumE += eastM;
        sumN += northM;
        return { eastM, northM };
      });
      return {
        id: z.id,
        label: z.label?.trim() || `Dead trees ${idx + 1}`,
        centroidEastM: Number((sumE / ringEnu.length).toFixed(2)),
        centroidNorthM: Number((sumN / ringEnu.length).toFixed(2)),
        ringEnu,
      };
    });

  const bareSectors: InteractiveMapBareSector[] = bareAllYear.sectors.map((s, idx) => ({
    index: idx,
    spotId: s.spotId,
    startAzDeg: s.startAzDeg,
    endAzDeg: s.endAzDeg,
    label: s.label?.trim() || 'dead trees',
  }));

  return {
    available: true,
    spanM,
    halfSpanM,
    cells,
    footprints,
    anchors,
    bareZones,
    bareSectors,
    spots,
  };
}

function renderLocalHtmlPage(
  spotOptions: Array<{ id: string; label: string }>,
  comparisons: readonly GroundTruthComparison[],
  mapPayload: InteractiveMapPayload,
  message?: string,
): string {
  const rowsHtml = comparisons
    .map((c) => {
      const e = c.entry;
      const cal = c.lightMeterCalibration;
      const calCellHtml = cal
        ? `<td rowspan="2"><strong>${escapeHtml(cal.tauBeamEst.toFixed(3))}</strong> (${escapeHtml(cal.deltaVsDefault >= 0 ? '+' : '')}${escapeHtml(cal.deltaVsDefault.toFixed(3))} vs 0.40)<br><small>${escapeHtml(cal.method)}${cal.time ? ` @ ${escapeHtml(cal.time)}` : ''}</small><br><small>${escapeHtml(String(cal.underCanopyReading))}/${escapeHtml(String(cal.openReading))} ${escapeHtml(cal.unit)}${cal.ambientShadeReading !== null ? ` (shade ${escapeHtml(String(cal.ambientShadeReading))})` : ''}</small></td>`
        : '<td rowspan="2">—</td>';
      const renderRow = (label: string, t: GroundTruthComparison['arrival'], includeCalCell: boolean) => {
        const predLabel =
          t.predictedTime ?? 'no clear-sun hours (leaf-on Oct 2022 lidar)';
        return `
        <tr>
          <td><strong>${escapeHtml(e.spotId)}</strong></td>
          <td>${escapeHtml(e.date)}</td>
          <td>${escapeHtml(label)}</td>
          <td>${escapeHtml(predLabel)}<br><small>${escapeHtml(t.predictedEarliestTime ?? '—')} – ${escapeHtml(t.predictedLatestTime ?? '—')}</small></td>
          <td>${escapeHtml(t.dappledObservedTime ?? '—')}</td>
          <td>${escapeHtml(t.clearSunObservedTime ?? '—')}</td>
          <td>${escapeHtml(fmtMin(t.errVsDappledMin))}</td>
          <td>${escapeHtml(fmtMin(t.errVsClearSunMin))}</td>
          <td>${escapeHtml(fmtDeg(t.impliedElDeltaVsDappledDeg))} / ${escapeHtml(fmtDeg(t.impliedElDeltaVsClearSunDeg))}</td>
          <td>${renderStatusBadge(t.status, t.consistentWithBareBranchTransmission)}</td>
          ${includeCalCell ? calCellHtml : ''}
        </tr>`;
      };
      return renderRow('Arrival', c.arrival, true) + renderRow('Departure', c.departure, false);
    })
    .join('\n');

  const optsHtml = spotOptions
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)} (${escapeHtml(s.id)})</option>`)
    .join('');

  const mapJsonSafe = JSON.stringify(mapPayload).replaceAll('<', '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SunSpot Geodata Ground-Truth Validator</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #000; background: #fff; margin: 1.5rem auto; max-width: 1180px; padding: 0 1rem; line-height: 1.45; }
    h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
    h2 { font-size: 1.15rem; margin: 1.25rem 0 0.5rem; }
    .note { border-left: 4px solid #0072B2; padding: 0.5rem 0.75rem; background: #f4f8fb; margin-bottom: 1rem; font-size: 0.92rem; }
    .msg { border: 2px solid #009E73; background: #e8f6f0; padding: 0.6rem 0.8rem; margin-bottom: 1rem; font-weight: 600; }
    .panel { border: 2px solid #000; padding: 1rem; margin-bottom: 1.5rem; }
    .map-grid { display: grid; grid-template-columns: minmax(340px, 520px) 1fr; gap: 1rem; align-items: start; }
    @media (max-width: 900px) { .map-grid { grid-template-columns: 1fr; } }
    form.log-form { border: 2px solid #000; padding: 1rem; margin-bottom: 1.5rem; display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 0.75rem; }
    label { display: flex; flex-direction: column; font-size: 0.88rem; font-weight: 600; gap: 0.25rem; }
    input, select { min-height: 44px; padding: 0.4rem 0.5rem; border: 1.5px solid #000; font-size: 1rem; background: #fff; color: #000; }
    button { min-height: 44px; padding: 0.45rem 0.95rem; background: #0072B2; color: #fff; border: 2px solid #000; font-size: 0.94rem; font-weight: 700; cursor: pointer; }
    button.secondary { background: #fff; color: #000; }
    button.accent { background: #009E73; color: #fff; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; margin-bottom: 0.75rem; }
    th, td { border: 1px solid #000; padding: 0.45rem 0.5rem; text-align: left; vertical-align: top; }
    th { background: #f0f0f0; }
    .badge { display: inline-block; padding: 0.15rem 0.45rem; border: 1.5px solid #000; font-weight: 600; font-size: 0.82rem; }
    .badge-ok { background: #e8f6f0; border-color: #009E73; }
    .badge-warn { background: #fff7e6; border-color: #D55E00; }
    .spot-handle { cursor: grab; }
    .spot-handle:active { cursor: grabbing; }
    .actions-row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
    .legend-row { display: flex; flex-wrap: wrap; gap: 0.65rem; font-size: 0.82rem; margin-top: 0.5rem; }
    .swatch { display: inline-block; width: 14px; height: 12px; border: 1px solid #000; vertical-align: middle; margin-right: 4px; }
    .offset-box { border: 1.5px solid #0072B2; background: #f4f8fb; padding: 0.75rem; margin-top: 0.75rem; }
    .offset-box h3 { font-size: 0.98rem; margin: 0 0 0.5rem; }
    .offset-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.5rem; }
    .offset-preview { font-size: 0.85rem; margin-top: 0.5rem; padding: 0.4rem 0.5rem; background: #fff; border: 1px solid #000; }
    .offset-preview.error { border-color: #9e1f1c; background: #fef2f2; color: #7f1d1d; font-weight: 600; }
    .trilat-radios { display: flex; flex-direction: column; gap: 0.35rem; margin-top: 0.5rem; }
    .trilat-radio-opt { display: flex; flex-direction: row; align-items: center; gap: 0.45rem; font-size: 0.86rem; font-weight: 600; background: #fff; border: 1px solid #000; padding: 0.3rem 0.5rem; cursor: pointer; }
    .trilat-radio-opt input[type="radio"] { min-height: auto; margin: 0; width: 16px; height: 16px; }
    .trilat-target-row { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-top: 0.45rem; font-size: 0.84rem; font-weight: 600; }
    .trilat-target-row label { flex-direction: row; align-items: center; gap: 0.3rem; cursor: pointer; }
    .trilat-target-row input[type="radio"] { min-height: auto; margin: 0; }
    .corner-dot, .trilat-pin { cursor: pointer; }
    .dead-tree-box { border: 1.5px solid #E69F00; background: #fffbf2; padding: 0.75rem; margin-top: 0.75rem; }
    .dead-tree-box h3 { font-size: 0.98rem; margin: 0 0 0.5rem; }
    .dead-tags-list { display: flex; flex-direction: column; gap: 0.35rem; margin-top: 0.6rem; font-size: 0.85rem; }
    .dead-tag-row { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; background: #fff; border: 1px solid #000; padding: 0.3rem 0.5rem; }
    .dead-tag-row button { min-height: 32px; padding: 0.25rem 0.6rem; font-size: 0.82rem; background: #fff; color: #000; }
  </style>
</head>
<body>
  <h1>SunSpot — Local Geodata Canopy Map &amp; Ground-Truth Validator</h1>
  <div class="note">
    All coordinates stay strictly local in gitignored <code>data/test-spots.json</code> (with original phone GPS preserved under <code>originalLat/originalLon</code>) and observations in <code>data/ground-truth.json</code>. No raw lat/lon is rendered in this UI.
  </div>
  ${message ? `<div class="msg">${escapeHtml(message)}</div>` : ''}

  <div class="panel">
    <h2>1. Interactive 40×40 m Canopy-Height Map (Drag Markers or Snap to Low Corridor)</h2>
    ${
      mapPayload.available
        ? `<div class="map-grid">
            <div>
              <svg id="canopySvg" viewBox="0 0 460 460" width="100%" style="max-width:500px; touch-action:none; border:1px solid #000;"></svg>
              <div class="legend-row">
                <span><span class="swatch" style="background:#F7FBFD"></span>&lt; 1.5 m (corridor)</span>
                <span><span class="swatch" style="background:#56B4E9"></span>1.5–5 m</span>
                <span><span class="swatch" style="background:#E69F00"></span>5–10 m</span>
                <span><span class="swatch" style="background:#009E73"></span>10–15 m</span>
                <span><span class="swatch" style="background:#D55E00"></span>15–22 m</span>
                <span><span class="swatch" style="background:#003B5C"></span>≥ 22 m</span>
                <span><span class="swatch" style="background:rgba(196,60,57,0.28); border:1.5px solid #9e1f1c;"></span>Building footprint (+1 m buffer)</span>
                <span><span class="swatch" style="background:rgba(230,159,0,0.28); border:1.5px dashed #E69F00;"></span>Dead trees (bare all year)</span>
                <span><span class="swatch" style="background:#0072B2; border-radius:50%;"></span>Corner / offset anchor</span>
              </div>
            </div>
            <div>
              <table id="spotsTable">
                <thead>
                  <tr><th>Spot</th><th>Canopy (m)</th><th>≤5 m Low Cells</th><th>Shift from GPS (ΔE, ΔN)</th><th>Actions</th></tr>
                </thead>
                <tbody></tbody>
              </table>
              <form method="POST" action="/spots" id="saveSpotsForm">
                <input type="hidden" name="payload" id="spotsPayloadInput" />
                <div class="actions-row">
                  <button type="submit" class="accent">Save Spot Positions to test-spots.json</button>
                  <button type="button" class="secondary" id="snapAllBtn">Snap All to Low Corridor</button>
                  <button type="button" class="secondary" id="resetAllBtn">Reset All to Original GPS</button>
                </div>
              </form>
              <form method="POST" action="/spots/place-offset" id="placeOffsetForm" class="offset-box">
                <h3>Offset from known point</h3>
                <div class="offset-grid">
                  <label>
                    Target spot
                    <select name="targetSpotId" id="offsetTargetSpot">
                      ${optsHtml}
                      <option value="__new__">+ New spot ID...</option>
                    </select>
                  </label>
                  <label id="newSpotIdWrap" style="display:none;">
                    New spot ID
                    <input type="text" name="newSpotId" id="newSpotIdInput" placeholder="e.g. patio-edge" />
                  </label>
                  <label>
                    Label (optional)
                    <input type="text" name="newSpotLabel" id="newSpotLabelInput" placeholder="Keep existing or set label" />
                  </label>
                  <label>
                    Anchor A source
                    <select name="anchorMode" id="anchorModeSelect">
                      <option value="corner">Building corner</option>
                      <option value="spot">Existing spot</option>
                      <option value="map">Pick anchor on map</option>
                      <option value="manual">Manual lat/lon</option>
                    </select>
                  </label>
                  <label id="cornerAnchorWrap">
                    Building corner anchor A
                    <select name="cornerId" id="cornerAnchorSelect"></select>
                  </label>
                  <label id="anchorASpotWrap" style="display:none;">
                    Existing spot A
                    <select name="anchorASpotId" id="anchorASpotSelect">
                      ${optsHtml}
                    </select>
                  </label>
                  <label id="manualLatWrap" style="display:none;">
                    Anchor A lat (deg)
                    <input type="number" step="0.000001" name="manualLat" id="manualLatInput" placeholder="45.xxxxxx" />
                  </label>
                  <label id="manualLonWrap" style="display:none;">
                    Anchor A lon (deg)
                    <input type="number" step="0.000001" name="manualLon" id="manualLonInput" placeholder="-75.xxxxxx" />
                  </label>
                  <label>
                    Offset mode
                    <select name="offsetMode" id="offsetModeSelect">
                      <option value="cartesian">Cartesian (ΔE / ΔN m)</option>
                      <option value="polar">Polar (Distance / Bearing)</option>
                      <option value="trilateration">Two distances (trilateration)</option>
                    </select>
                  </label>
                  <label id="cartEastWrap">
                    Offset East ΔE (m)
                    <input type="number" step="0.1" name="offsetEastM" id="offsetEastInput" value="0" />
                  </label>
                  <label id="cartNorthWrap">
                    Offset North ΔN (m)
                    <input type="number" step="0.1" name="offsetNorthM" id="offsetNorthInput" value="-2" />
                  </label>
                  <label id="polarDistWrap" style="display:none;">
                    Distance (m)
                    <input type="number" step="0.1" min="0" name="offsetDistanceM" id="offsetDistanceInput" value="2" />
                  </label>
                  <label id="polarBearingWrap" style="display:none;">
                    Bearing (° CW from N)
                    <input type="number" step="1" name="offsetBearingDeg" id="offsetBearingInput" value="180" />
                  </label>
                  <label id="distAWrap" style="display:none;">
                    Distance from Anchor A (m)
                    <input type="number" step="0.05" min="0.05" name="distAM" id="distAMInput" value="10" />
                  </label>
                  <label id="anchorBModeWrap" style="display:none;">
                    Anchor B source
                    <select name="anchorBMode" id="anchorBModeSelect">
                      <option value="corner">Building corner</option>
                      <option value="spot">Existing spot</option>
                      <option value="map">Pick anchor on map</option>
                      <option value="manual">Manual lat/lon</option>
                    </select>
                  </label>
                  <label id="cornerBAnchorWrap" style="display:none;">
                    Building corner anchor B
                    <select name="cornerBId" id="cornerBAnchorSelect"></select>
                  </label>
                  <label id="anchorBSpotWrap" style="display:none;">
                    Existing spot B
                    <select name="anchorBSpotId" id="anchorBSpotSelect">
                      ${optsHtml}
                    </select>
                  </label>
                  <label id="manualBLatWrap" style="display:none;">
                    Anchor B lat (deg)
                    <input type="number" step="0.000001" name="manualBLat" id="manualBLatInput" placeholder="45.xxxxxx" />
                  </label>
                  <label id="manualBLonWrap" style="display:none;">
                    Anchor B lon (deg)
                    <input type="number" step="0.000001" name="manualBLon" id="manualBLonInput" placeholder="-75.xxxxxx" />
                  </label>
                  <label id="distBWrap" style="display:none;">
                    Distance from Anchor B (m)
                    <input type="number" step="0.05" min="0.05" name="distBM" id="distBMInput" value="10" />
                  </label>
                </div>
                <div class="trilat-target-row" id="trilatPickTargetRow" style="display:none;">
                  <span>Map / corner click assigns:</span>
                  <label><input type="radio" name="trilatPickTarget" id="pickTargetARadio" value="A" checked /> Anchor A</label>
                  <label><input type="radio" name="trilatPickTarget" id="pickTargetBRadio" value="B" /> Anchor B</label>
                </div>
                <div class="trilat-radios" id="trilatChoicesBox" style="display:none;">
                  <label class="trilat-radio-opt">
                    <input type="radio" name="chosenSide" id="chosenLeftRadio" value="left" checked />
                    <span id="chosenLeftLabel">Option 1 (left)</span>
                  </label>
                  <label class="trilat-radio-opt">
                    <input type="radio" name="chosenSide" id="chosenRightRadio" value="right" />
                    <span id="chosenRightLabel">Option 2 (right)</span>
                  </label>
                </div>
                <input type="hidden" name="anchorRelEastM" id="anchorRelEastInput" value="0" />
                <input type="hidden" name="anchorRelNorthM" id="anchorRelNorthInput" value="0" />
                <input type="hidden" name="anchorBRelEastM" id="anchorBRelEastInput" value="0" />
                <input type="hidden" name="anchorBRelNorthM" id="anchorBRelNorthInput" value="0" />
                <div class="offset-preview" id="offsetPreviewText">Select an anchor or click on the map to preview offset placement.</div>
                <div class="actions-row">
                  <button type="submit">Place / Update spot by offset</button>
                </div>
              </form>
              <div class="dead-tree-box">
                <h3>Tag dead trees (bare all year)</h3>
                <p style="font-size:0.84rem; margin:0 0 0.5rem;">Standing dead trees transmit bare-branch light year-round (even Jun–Sep) while buffered building footprints always stay opaque. Coordinates convert server-side to gitignored <code>data/bare-all-year-zones.json</code>.</p>
                <div class="actions-row" style="margin-top:0; margin-bottom:0.5rem;">
                  <button type="button" id="toggleDrawDeadZoneBtn">Draw dead-tree zone on map</button>
                  <button type="button" class="secondary" id="undoDeadZoneBtn" style="display:none;">Undo vertex</button>
                  <button type="button" class="secondary" id="cancelDeadZoneBtn" style="display:none;">Cancel</button>
                </div>
                <form method="POST" action="/bare-all-year/zone" id="saveDeadZoneForm" style="display:none; margin-bottom:0.65rem;">
                  <div class="offset-grid">
                    <label>
                      Dead-tree zone label
                      <input type="text" name="label" id="deadZoneLabelInput" placeholder="e.g. Standing dead ash cluster" />
                    </label>
                  </div>
                  <input type="hidden" name="vertices" id="deadZoneVerticesInput" value="[]" />
                  <div class="offset-preview" id="deadZonePreviewText">Click 3 or more vertices on the 40×40 m map.</div>
                  <div class="actions-row">
                    <button type="submit" class="accent">Save Dead-Tree Zone</button>
                  </div>
                </form>
                <form method="POST" action="/bare-all-year/sector" id="saveDeadSectorForm">
                  <div class="offset-grid">
                    <label>
                      Sector spot
                      <select name="spotId">${optsHtml}</select>
                    </label>
                    <label>
                      Start azimuth (°)
                      <input type="number" name="startAzDeg" min="0" max="359" step="1" value="150" required />
                    </label>
                    <label>
                      End azimuth (°)
                      <input type="number" name="endAzDeg" min="0" max="360" step="1" value="210" required />
                    </label>
                    <label>
                      Label (optional)
                      <input type="text" name="label" placeholder="Dead ash" />
                    </label>
                  </div>
                  <div class="actions-row">
                    <button type="submit" class="secondary">Add bare-all-year sector</button>
                  </div>
                </form>
                <div class="dead-tags-list" id="deadTagsList"></div>
              </div>
            </div>
          </div>`
        : '<p>Clips not found in <code>data/geodata/clips/</code>. Run <code>node tools/geo/fetchClips.ts</code> to enable the interactive 40×40 m canopy map.</p>'
    }
  </div>

  <h2>2. Log Clear-Day Ground-Truth Transition Times</h2>
  <form class="log-form" method="POST" action="/log">
    <label>Spot
      <select name="spotId" required>${optsHtml}</select>
    </label>
    <label>Date (local)
      <input type="date" name="date" required value="${new Date().toISOString().slice(0, 10)}" />
    </label>
    <label>Arrival — First dappled light
      <input type="time" name="arriveDappled" />
    </label>
    <label>Arrival — Clear sun (sharp shadow)
      <input type="time" name="arriveClear" />
    </label>
    <label>Departure — Clear sun ends
      <input type="time" name="departClear" />
    </label>
    <label>Departure — Last dappled light
      <input type="time" name="departDappled" />
    </label>
    <label>Sky condition
      <select name="skyCondition">
        <option value="clear">clear</option>
        <option value="mostly-clear">mostly-clear</option>
        <option value="hazy">hazy</option>
      </select>
    </label>
    <label>Notes
      <input type="text" name="notes" placeholder="e.g. bare deciduous edge" />
    </label>
    <label>Light meter — Time (optional)
      <input type="time" name="meterTime" />
    </label>
    <label>Light meter — Open direct sun (optional)
      <input type="number" step="any" min="0" name="meterOpen" placeholder="e.g. 28000" />
    </label>
    <label>Light meter — Under bare canopy
      <input type="number" step="any" min="0" name="meterCanopy" placeholder="e.g. 12500" />
    </label>
    <label>Light meter — Ambient shade (optional)
      <input type="number" step="any" min="0" name="meterShade" placeholder="e.g. 3200" />
    </label>
    <label>Light meter — Unit
      <input type="text" name="meterUnit" value="lux" placeholder="lux" />
    </label>
    <button type="submit" style="align-self:end;">Log &amp; Compare</button>
  </form>

  <h2>3. Observed vs Predicted Comparison</h2>
  <table>
    <thead>
      <tr>
        <th>Spot</th><th>Date</th><th>Transition</th><th>Predicted (Band)</th>
        <th>Dappled Obs</th><th>Clear-Sun Obs</th>
        <th>Err vs Dappled</th><th>Err vs Clear</th>
        <th>Implied ΔEl (Dap / Clr)</th><th>Verdict</th><th>τ_beam (Meter)</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml || '<tr><td colspan="11">No observations logged yet.</td></tr>'}
    </tbody>
  </table>

  <script>
  (function() {
    const MAP_DATA = ${mapJsonSafe};
    if (!MAP_DATA.available) return;

    const svg = document.getElementById('canopySvg');
    const tbody = document.querySelector('#spotsTable tbody');
    const payloadInput = document.getElementById('spotsPayloadInput');
    const saveForm = document.getElementById('saveSpotsForm');
    const padL = 36, padT = 24, mapPx = 400;
    const pxPerM = mapPx / MAP_DATA.spanM;
    const ns = 'http://www.w3.org/2000/svg';

    const toX = (e) => padL + (e + MAP_DATA.halfSpanM) * pxPerM;
    const toY = (n) => padT + (MAP_DATA.halfSpanM - n) * pxPerM;
    const fromX = (px) => (px - padL) / pxPerM - MAP_DATA.halfSpanM;
    const fromY = (py) => MAP_DATA.halfSpanM - (py - padT) / pxPerM;

    function colorFor(chm) {
      if (chm === null) return ['#E5E7EB', '#9CA3AF'];
      if (chm < 1.5) return ['#F7FBFD', '#56B4E9'];
      if (chm < 5) return ['#56B4E9', '#0072B2'];
      if (chm < 10) return ['#E69F00', '#7A5200'];
      if (chm < 15) return ['#009E73', '#005A40'];
      if (chm < 22) return ['#D55E00', '#702E00'];
      return ['#003B5C', '#000000'];
    }

    function sampleChm(eastM, northM) {
      const col = Math.max(0, Math.min(MAP_DATA.spanM - 1, Math.floor(eastM + MAP_DATA.halfSpanM)));
      const row = Math.max(0, Math.min(MAP_DATA.spanM - 1, Math.floor(MAP_DATA.halfSpanM - northM)));
      const cell = MAP_DATA.cells[row * MAP_DATA.spanM + col];
      return cell && cell.chmM !== null ? cell.chmM : 0;
    }

    function el(tag, attrs, text) {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, String(v));
      if (text !== undefined) node.textContent = text;
      return node;
    }

    // Draw base cells & grid
    const baseGroup = el('g');
    for (const cell of MAP_DATA.cells) {
      const [fill, stroke] = colorFor(cell.chmM);
      const r = el('rect', {
        x: toX(cell.eastM - 0.5).toFixed(1),
        y: toY(cell.northM + 0.5).toFixed(1),
        width: pxPerM.toFixed(1),
        height: pxPerM.toFixed(1),
        fill,
        stroke,
        'stroke-width': 0.5,
        'stroke-opacity': 0.55,
      });
      r.appendChild(el('title', {}, '(' + cell.eastM.toFixed(1) + ' m E, ' + cell.northM.toFixed(1) + ' m N): ' + (cell.chmM !== null ? cell.chmM.toFixed(2) + ' m' : 'nodata')));
      baseGroup.appendChild(r);
    }
    for (let m = -MAP_DATA.halfSpanM; m <= MAP_DATA.halfSpanM; m += 10) {
      baseGroup.appendChild(el('line', { x1: toX(m), y1: padT, x2: toX(m), y2: padT + mapPx, stroke: '#000', 'stroke-opacity': 0.25, 'stroke-width': 1 }));
      baseGroup.appendChild(el('line', { x1: padL, y1: toY(m), x2: padL + mapPx, y2: toY(m), stroke: '#000', 'stroke-opacity': 0.25, 'stroke-width': 1 }));
      baseGroup.appendChild(el('text', { x: toX(m), y: padT + mapPx + 14, 'text-anchor': 'middle', 'font-size': 10, fill: '#000' }, (m > 0 ? '+' + m : m) + ' m'));
      baseGroup.appendChild(el('text', { x: padL - 4, y: toY(m) + 3, 'text-anchor': 'end', 'font-size': 10, fill: '#000' }, (m > 0 ? '+' + m : m)));
    }
    baseGroup.appendChild(el('rect', { x: padL, y: padT, width: mapPx, height: mapPx, fill: 'none', stroke: '#000', 'stroke-width': 1.8 }));
    // Building footprints (+1 m buffer) clipped to the 40x40 m viewport
    const defs = el('defs');
    const clip = el('clipPath', { id: 'serveCanopyClip' });
    clip.appendChild(el('rect', { x: padL, y: padT, width: mapPx, height: mapPx }));
    defs.appendChild(clip);
    baseGroup.appendChild(defs);

    const fpGroup = el('g', { 'clip-path': 'url(#serveCanopyClip)' });
    for (const fp of MAP_DATA.footprints || []) {
      const pathParts = [];
      for (const ring of fp.ringsEnu || []) {
        if (!ring || ring.length < 3) continue;
        pathParts.push(
          ring
            .map((pt, idx) => (idx === 0 ? 'M' : 'L') + toX(pt.eastM).toFixed(1) + ',' + toY(pt.northM).toFixed(1))
            .join(' ') + ' Z',
        );
      }
      if (pathParts.length === 0) continue;
      const d = pathParts.join(' ');
      // 1 m exclusion buffer halo (radius 1 m = 2*pxPerM stroke-width)
      fpGroup.appendChild(el('path', {
        d,
        fill: 'none',
        stroke: '#9e1f1c',
        'stroke-opacity': 0.35,
        'stroke-width': (2 * pxPerM).toFixed(1),
        'stroke-linejoin': 'round',
        'fill-rule': 'evenodd',
      }));
      const poly = el('path', {
        d,
        fill: 'rgba(196,60,57,0.28)',
        stroke: '#9e1f1c',
        'stroke-width': 1.8,
        'fill-rule': 'evenodd',
      });
      poly.appendChild(el('title', {}, fp.label + ' (' + fp.source + ')'));
      fpGroup.appendChild(poly);
    }
    for (const bz of MAP_DATA.bareZones || []) {
      if (!bz.ringEnu || bz.ringEnu.length < 3) continue;
      const ptsStr = bz.ringEnu
        .map((pt) => toX(pt.eastM).toFixed(1) + ',' + toY(pt.northM).toFixed(1))
        .join(' ');
      fpGroup.appendChild(el('polygon', {
        points: ptsStr,
        fill: 'rgba(230,159,0,0.22)',
        stroke: '#000',
        'stroke-width': 3.2,
        'stroke-dasharray': '6 3',
      }));
      const bzPoly = el('polygon', {
        points: ptsStr,
        fill: 'none',
        stroke: '#E69F00',
        'stroke-width': 2.2,
        'stroke-dasharray': '6 3',
      });
      bzPoly.appendChild(el('title', {}, bz.label + ' (bare all year)'));
      fpGroup.appendChild(bzPoly);
      fpGroup.appendChild(el('text', {
        x: toX(bz.centroidEastM).toFixed(1),
        y: toY(bz.centroidNorthM).toFixed(1),
        'text-anchor': 'middle',
        'font-size': 10,
        'font-weight': 700,
        fill: '#000',
        stroke: '#fff',
        'stroke-width': 3,
        'paint-order': 'stroke',
      }, bz.label));
    }
    baseGroup.appendChild(fpGroup);

    // North arrow & 10 m scale bar
    baseGroup.appendChild(el('text', { x: padL + mapPx - 14, y: padT + 16, 'font-size': 12, 'font-weight': 700, fill: '#000', stroke: '#fff', 'stroke-width': 3, 'paint-order': 'stroke' }, 'N ↑'));
    baseGroup.appendChild(el('rect', { x: padL + 8, y: padT + mapPx - 14, width: 10 * pxPerM, height: 5, fill: '#000', stroke: '#fff', 'stroke-width': 1 }));
    baseGroup.appendChild(el('text', { x: padL + 8, y: padT + mapPx - 18, 'font-size': 10, 'font-weight': 700, fill: '#000', stroke: '#fff', 'stroke-width': 3, 'paint-order': 'stroke' }, '10 m'));
    svg.appendChild(baseGroup);

    const anchorGroup = el('g', { 'clip-path': 'url(#serveCanopyClip)' });
    svg.appendChild(anchorGroup);

    const overlayGroup = el('g');
    svg.appendChild(overlayGroup);

    // Offset form references & helpers
    const targetSpotSel = document.getElementById('offsetTargetSpot');
    const newSpotIdWrap = document.getElementById('newSpotIdWrap');
    const anchorModeSel = document.getElementById('anchorModeSelect');
    const cornerAnchorWrap = document.getElementById('cornerAnchorWrap');
    const cornerAnchorSel = document.getElementById('cornerAnchorSelect');
    const anchorASpotWrap = document.getElementById('anchorASpotWrap');
    const anchorASpotSel = document.getElementById('anchorASpotSelect');
    const manualLatWrap = document.getElementById('manualLatWrap');
    const manualLonWrap = document.getElementById('manualLonWrap');
    const offsetModeSel = document.getElementById('offsetModeSelect');
    const cartEastWrap = document.getElementById('cartEastWrap');
    const cartNorthWrap = document.getElementById('cartNorthWrap');
    const polarDistWrap = document.getElementById('polarDistWrap');
    const polarBearingWrap = document.getElementById('polarBearingWrap');
    const distAWrap = document.getElementById('distAWrap');
    const anchorBModeWrap = document.getElementById('anchorBModeWrap');
    const anchorBModeSel = document.getElementById('anchorBModeSelect');
    const cornerBAnchorWrap = document.getElementById('cornerBAnchorWrap');
    const cornerBAnchorSel = document.getElementById('cornerBAnchorSelect');
    const anchorBSpotWrap = document.getElementById('anchorBSpotWrap');
    const anchorBSpotSel = document.getElementById('anchorBSpotSelect');
    const manualBLatWrap = document.getElementById('manualBLatWrap');
    const manualBLonWrap = document.getElementById('manualBLonWrap');
    const distBWrap = document.getElementById('distBWrap');
    const distAMInput = document.getElementById('distAMInput');
    const distBMInput = document.getElementById('distBMInput');
    const trilatPickTargetRow = document.getElementById('trilatPickTargetRow');
    const pickTargetARadio = document.getElementById('pickTargetARadio');
    const pickTargetBRadio = document.getElementById('pickTargetBRadio');
    const trilatChoicesBox = document.getElementById('trilatChoicesBox');
    const chosenLeftRadio = document.getElementById('chosenLeftRadio');
    const chosenRightRadio = document.getElementById('chosenRightRadio');
    const chosenLeftLabel = document.getElementById('chosenLeftLabel');
    const chosenRightLabel = document.getElementById('chosenRightLabel');
    const offsetEastInput = document.getElementById('offsetEastInput');
    const offsetNorthInput = document.getElementById('offsetNorthInput');
    const offsetDistInput = document.getElementById('offsetDistanceInput');
    const offsetBearingInput = document.getElementById('offsetBearingInput');
    const anchorRelEastInput = document.getElementById('anchorRelEastInput');
    const anchorRelNorthInput = document.getElementById('anchorRelNorthInput');
    const anchorBRelEastInput = document.getElementById('anchorBRelEastInput');
    const anchorBRelNorthInput = document.getElementById('anchorBRelNorthInput');
    const offsetPreviewText = document.getElementById('offsetPreviewText');

    function populateCornerSelect(sel, defaultIdx) {
      const anchorsList = MAP_DATA.anchors || [];
      for (const anc of anchorsList) {
        const opt = document.createElement('option');
        opt.value = anc.id;
        opt.textContent = anc.label;
        sel.appendChild(opt);
      }
      if (anchorsList.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '(No nearby building corners found)';
        sel.appendChild(opt);
      } else {
        const picked = anchorsList[Math.min(defaultIdx, anchorsList.length - 1)];
        sel.value = picked.id;
      }
    }

    populateCornerSelect(cornerAnchorSel, 0);
    populateCornerSelect(cornerBAnchorSel, 1);
    if ((MAP_DATA.anchors || []).length === 0) {
      anchorModeSel.value = 'spot';
      anchorBModeSel.value = 'spot';
    } else {
      const a0 = MAP_DATA.anchors[0];
      const b0 = MAP_DATA.anchors[Math.min(1, MAP_DATA.anchors.length - 1)];
      anchorRelEastInput.value = String(a0.relEastM);
      anchorRelNorthInput.value = String(a0.relNorthM);
      anchorBRelEastInput.value = String(b0.relEastM);
      anchorBRelNorthInput.value = String(b0.relNorthM);
    }
    if ((MAP_DATA.spots || []).length > 1) {
      anchorBSpotSel.value = MAP_DATA.spots[1].id;
    }

    for (const anc of MAP_DATA.anchors || []) {
      const dot = el('circle', {
        cx: toX(anc.relEastM).toFixed(1),
        cy: toY(anc.relNorthM).toFixed(1),
        r: 4.5,
        fill: '#0072B2',
        stroke: '#fff',
        'stroke-width': 1.4,
        class: 'corner-dot',
      });
      dot.appendChild(el('title', {}, anc.label));
      dot.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const assignB = offsetModeSel.value === 'trilateration' && pickTargetBRadio.checked;
        if (assignB) {
          anchorBModeSel.value = 'corner';
          cornerBAnchorSel.value = anc.id;
          anchorBRelEastInput.value = String(anc.relEastM);
          anchorBRelNorthInput.value = String(anc.relNorthM);
        } else {
          anchorModeSel.value = 'corner';
          cornerAnchorSel.value = anc.id;
          anchorRelEastInput.value = String(anc.relEastM);
          anchorRelNorthInput.value = String(anc.relNorthM);
        }
        syncOffsetUiState();
      });
      anchorGroup.appendChild(dot);
    }

    function compass16(bearingDeg) {
      const dirs = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
      const norm = ((bearingDeg % 360) + 360) % 360;
      return dirs[Math.round(norm / 22.5) % 16];
    }

    function solveTrilatEnu(ax, ay, da, bx, by, db) {
      if (!Number.isFinite(da) || da <= 0 || !Number.isFinite(db) || db <= 0) {
        return { ok: false, reason: 'Distances from Anchor A and Anchor B must both be positive finite numbers.' };
      }
      const dx = bx - ax;
      const dy = by - ay;
      const D = Math.hypot(dx, dy);
      if (D <= 1e-6) {
        return { ok: false, reason: 'Anchor A and Anchor B are coincident (baseline = 0 m).' };
      }
      if (D > da + db + 1e-3) {
        return { ok: false, reason: 'Circles do not intersect: A–B baseline (' + D.toFixed(2) + ' m) exceeds distA + distB (' + (da + db).toFixed(2) + ' m).' };
      }
      if (D < Math.abs(da - db) - 1e-3) {
        return { ok: false, reason: 'Circles do not intersect: one encloses the other (|distA - distB| = ' + Math.abs(da - db).toFixed(2) + ' m > baseline ' + D.toFixed(2) + ' m).' };
      }
      const a = (da * da - db * db + D * D) / (2 * D);
      const h = Math.sqrt(Math.max(0, da * da - a * a));
      const ux = dx / D;
      const uy = dy / D;
      const makeCand = (side, px, py, sgn) => {
        const dirE = h > 1e-6 ? (px - (ax + a * ux)) : (-sgn * uy);
        const dirN = h > 1e-6 ? (py - (ay + a * uy)) : (sgn * ux);
        const brg = (Math.atan2(dirE, dirN) * 180) / Math.PI;
        return { side, compassLabel: compass16(brg) + ' side', eastM: px, northM: py };
      };
      return {
        ok: true,
        baselineM: D,
        tangent: h <= 1e-3,
        candidates: [
          makeCand('left', ax + a * ux - h * uy, ay + a * uy + h * ux, 1),
          makeCand('right', ax + a * ux + h * uy, ay + a * uy - h * ux, -1),
        ],
      };
    }

    function computeOffsetDelta() {
      if (offsetModeSel.value === 'polar') {
        const d = Number(offsetDistInput.value);
        const brg = Number(offsetBearingInput.value);
        if (!Number.isFinite(d) || d < 0 || !Number.isFinite(brg)) return null;
        const rad = (brg * Math.PI) / 180;
        return { dE: d * Math.sin(rad), dN: d * Math.cos(rad) };
      }
      const dE = Number(offsetEastInput.value);
      const dN = Number(offsetNorthInput.value);
      if (!Number.isFinite(dE) || !Number.isFinite(dN)) return null;
      return { dE, dN };
    }

    function getAnchorEnuFor(mode, cornerId, spotId, relEastInput, relNorthInput) {
      if (mode === 'corner') {
        const anc = (MAP_DATA.anchors || []).find((a) => a.id === cornerId);
        return anc ? { eastM: anc.relEastM, northM: anc.relNorthM, label: anc.label } : null;
      }
      if (mode === 'spot') {
        const sp = (MAP_DATA.spots || []).find((s) => s.id === spotId);
        return sp ? { eastM: sp.relEastM, northM: sp.relNorthM, label: 'spot ' + sp.id } : null;
      }
      if (mode === 'map') {
        const eastM = Number(relEastInput.value);
        const northM = Number(relNorthInput.value);
        if (!Number.isFinite(eastM) || !Number.isFinite(northM)) return null;
        return { eastM, northM, label: 'map pick (' + (eastM >= 0 ? '+' : '') + eastM.toFixed(1) + ' E, ' + (northM >= 0 ? '+' : '') + northM.toFixed(1) + ' N m)' };
      }
      return null;
    }

    function formatChmBadge(eM, nM) {
      const inMap = Math.abs(eM) <= MAP_DATA.halfSpanM && Math.abs(nM) <= MAP_DATA.halfSpanM;
      return inMap ? sampleChm(eM, nM).toFixed(2) + ' m CHM' : 'outside 40×40 m frame';
    }

    function syncOffsetUiState() {
      const isNew = targetSpotSel.value === '__new__';
      newSpotIdWrap.style.display = isNew ? 'flex' : 'none';
      const aMode = anchorModeSel.value;
      cornerAnchorWrap.style.display = aMode === 'corner' ? 'flex' : 'none';
      anchorASpotWrap.style.display = aMode === 'spot' ? 'flex' : 'none';
      manualLatWrap.style.display = aMode === 'manual' ? 'flex' : 'none';
      manualLonWrap.style.display = aMode === 'manual' ? 'flex' : 'none';

      const oMode = offsetModeSel.value;
      const isPolar = oMode === 'polar';
      const isTrilat = oMode === 'trilateration';
      cartEastWrap.style.display = oMode === 'cartesian' ? 'flex' : 'none';
      cartNorthWrap.style.display = oMode === 'cartesian' ? 'flex' : 'none';
      polarDistWrap.style.display = isPolar ? 'flex' : 'none';
      polarBearingWrap.style.display = isPolar ? 'flex' : 'none';

      const bMode = anchorBModeSel.value;
      distAWrap.style.display = isTrilat ? 'flex' : 'none';
      anchorBModeWrap.style.display = isTrilat ? 'flex' : 'none';
      cornerBAnchorWrap.style.display = isTrilat && bMode === 'corner' ? 'flex' : 'none';
      anchorBSpotWrap.style.display = isTrilat && bMode === 'spot' ? 'flex' : 'none';
      manualBLatWrap.style.display = isTrilat && bMode === 'manual' ? 'flex' : 'none';
      manualBLonWrap.style.display = isTrilat && bMode === 'manual' ? 'flex' : 'none';
      distBWrap.style.display = isTrilat ? 'flex' : 'none';
      trilatPickTargetRow.style.display = isTrilat ? 'flex' : 'none';
      trilatChoicesBox.style.display = isTrilat ? 'flex' : 'none';

      offsetPreviewText.className = 'offset-preview';
      const ancA = getAnchorEnuFor(aMode, cornerAnchorSel.value, anchorASpotSel.value, anchorRelEastInput, anchorRelNorthInput);

      if (isTrilat) {
        const ancB = getAnchorEnuFor(bMode, cornerBAnchorSel.value, anchorBSpotSel.value, anchorBRelEastInput, anchorBRelNorthInput);
        if (aMode === 'manual' || bMode === 'manual') {
          chosenLeftLabel.textContent = 'Option 1 (left — solved on submit for manual lat/lon)';
          chosenRightLabel.textContent = 'Option 2 (right — solved on submit for manual lat/lon)';
          offsetPreviewText.textContent = 'Manual lat/lon trilateration intersection will be computed server-side.';
        } else if (!ancA || !ancB) {
          chosenLeftLabel.textContent = 'Option 1 (left)';
          chosenRightLabel.textContent = 'Option 2 (right)';
          offsetPreviewText.textContent = 'Select or click Anchor A and Anchor B on the map to preview two-distance circles.';
        } else {
          const da = Number(distAMInput.value);
          const db = Number(distBMInput.value);
          const res = solveTrilatEnu(ancA.eastM, ancA.northM, da, ancB.eastM, ancB.northM, db);
          if (!res.ok) {
            chosenLeftLabel.textContent = 'Option 1 (left — no intersection)';
            chosenRightLabel.textContent = 'Option 2 (right — no intersection)';
            offsetPreviewText.className = 'offset-preview error';
            offsetPreviewText.textContent = res.reason;
          } else {
            const c1 = res.candidates[0];
            const c2 = res.candidates[1];
            chosenLeftLabel.textContent =
              'Option 1 (left · ' + c1.compassLabel + '): (' + (c1.eastM >= 0 ? '+' : '') + c1.eastM.toFixed(2) + ' E, ' + (c1.northM >= 0 ? '+' : '') + c1.northM.toFixed(2) + ' N m; ' + formatChmBadge(c1.eastM, c1.northM) + ')';
            chosenRightLabel.textContent =
              'Option 2 (right · ' + c2.compassLabel + '): (' + (c2.eastM >= 0 ? '+' : '') + c2.eastM.toFixed(2) + ' E, ' + (c2.northM >= 0 ? '+' : '') + c2.northM.toFixed(2) + ' N m; ' + formatChmBadge(c2.eastM, c2.northM) + ')';
            const sel = chosenRightRadio.checked ? c2 : c1;
            const num = chosenRightRadio.checked ? '2' : '1';
            offsetPreviewText.textContent =
              'Baseline A–B = ' + res.baselineM.toFixed(2) + ' m' + (res.tangent ? ' (tangent)' : '') +
              ' · Selected Option ' + num + ' (' + sel.compassLabel + '): (' + (sel.eastM >= 0 ? '+' : '') + sel.eastM.toFixed(2) + ' E, ' + (sel.northM >= 0 ? '+' : '') + sel.northM.toFixed(2) + ' N m; ' + formatChmBadge(sel.eastM, sel.northM) + '). Click pin 1 or 2 on map to switch.';
          }
        }
      } else {
        const delta = computeOffsetDelta();
        if (aMode === 'manual') {
          offsetPreviewText.textContent = delta
            ? 'Manual anchor + offset (ΔE=' + (delta.dE >= 0 ? '+' : '') + delta.dE.toFixed(2) + ' m, ΔN=' + (delta.dN >= 0 ? '+' : '') + delta.dN.toFixed(2) + ' m) will be solved server-side.'
            : 'Enter valid anchor lat/lon and offset values.';
        } else if (ancA && delta) {
          const te = ancA.eastM + delta.dE;
          const tn = ancA.northM + delta.dN;
          offsetPreviewText.textContent =
            'Preview from ' + ancA.label + ' → target (' + (te >= 0 ? '+' : '') + te.toFixed(2) + ' E, ' + (tn >= 0 ? '+' : '') + tn.toFixed(2) + ' N m; ' + formatChmBadge(te, tn) + ')';
        } else {
          offsetPreviewText.textContent = aMode === 'map'
            ? 'Click anywhere on the 40×40 m map to set Anchor A.'
            : 'Select an Anchor A corner or existing spot to preview.';
        }
      }
      renderOverlays();
    }

    let dragSpotId = null;

    function renderOverlays() {
      overlayGroup.innerHTML = '';
      tbody.innerHTML = '';

      for (const sp of MAP_DATA.spots) {
        const ox = toX(sp.origEastM);
        const oy = toY(sp.origNorthM);
        const sx = toX(sp.relEastM);
        const sy = toY(sp.relNorthM);
        const ringR = 5 * pxPerM;

        // 5 m GPS ring around original phone GPS
        overlayGroup.appendChild(el('circle', { cx: ox, cy: oy, r: ringR, fill: 'none', stroke: '#fff', 'stroke-width': 3, 'stroke-opacity': 0.75, 'stroke-dasharray': '5 4' }));
        overlayGroup.appendChild(el('circle', { cx: ox, cy: oy, r: ringR, fill: 'none', stroke: '#000', 'stroke-width': 1.5, 'stroke-dasharray': '5 4' }));

        // Nearest low-corridor target marker
        if (sp.snapFound) {
          const tx = toX(sp.snapRelEastM);
          const ty = toY(sp.snapRelNorthM);
          overlayGroup.appendChild(el('polygon', { points: tx + ',' + (ty - 5) + ' ' + (tx + 5) + ',' + (ty + 4) + ' ' + (tx - 5) + ',' + (ty + 4), fill: '#009E73', stroke: '#000', 'stroke-width': 1.2 }));
        }

        // Shift vector from original GPS
        const dE = sp.relEastM - sp.origEastM;
        const dN = sp.relNorthM - sp.origNorthM;
        const shiftM = Math.hypot(dE, dN);
        if (shiftM > 0.1) {
          overlayGroup.appendChild(el('line', { x1: ox, y1: oy, x2: sx, y2: sy, stroke: '#000', 'stroke-width': 2 }));
        }

        const handle = el('g', { class: 'spot-handle', 'data-spot': sp.id });
        handle.appendChild(el('circle', { cx: sx, cy: sy, r: 8, fill: '#E69F00', stroke: '#000', 'stroke-width': 2.2 }));
        handle.appendChild(el('circle', { cx: sx, cy: sy, r: 2.2, fill: '#000' }));
        const liveChm = sampleChm(sp.relEastM, sp.relNorthM);
        handle.appendChild(el('text', { x: sx, y: sy - 11, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 700, stroke: '#fff', 'stroke-width': 3.5, 'paint-order': 'stroke', fill: '#000' }, sp.id + ' (' + liveChm.toFixed(1) + ' m)'));
        handle.addEventListener('pointerdown', (ev) => {
          dragSpotId = sp.id;
          svg.setPointerCapture(ev.pointerId);
        });
        overlayGroup.appendChild(handle);

        const tr = document.createElement('tr');
        const chmColor = liveChm < 1.5 ? 'badge-ok' : 'badge-warn';
        tr.innerHTML = '<td><strong>' + sp.id + '</strong></td>' +
          '<td><span class="badge ' + chmColor + '">' + liveChm.toFixed(2) + ' m</span></td>' +
          '<td>' + sp.lowCellsWithin5m + '</td>' +
          '<td>' + shiftM.toFixed(2) + ' m (' + (dE >= 0 ? '+' : '') + dE.toFixed(1) + ' E, ' + (dN >= 0 ? '+' : '') + dN.toFixed(1) + ' N)</td>' +
          '<td></td>';
        const btnCell = tr.lastElementChild;
        const snapBtn = document.createElement('button');
        snapBtn.type = 'button';
        snapBtn.textContent = 'Snap to low corridor';
        snapBtn.style.marginRight = '4px';
        snapBtn.disabled = !sp.snapFound;
        snapBtn.addEventListener('click', () => {
          sp.relEastM = sp.snapRelEastM;
          sp.relNorthM = sp.snapRelNorthM;
          renderOverlays();
        });
        const rstBtn = document.createElement('button');
        rstBtn.type = 'button';
        rstBtn.className = 'secondary';
        rstBtn.textContent = 'Reset';
        rstBtn.addEventListener('click', () => {
          sp.relEastM = sp.origEastM;
          sp.relNorthM = sp.origNorthM;
          renderOverlays();
        });
        btnCell.appendChild(snapBtn);
        btnCell.appendChild(rstBtn);
        tbody.appendChild(tr);
      }

      const ancA = getAnchorEnuFor(anchorModeSel.value, cornerAnchorSel.value, anchorASpotSel.value, anchorRelEastInput, anchorRelNorthInput);
      const clippedOverlay = el('g', { 'clip-path': 'url(#serveCanopyClip)' });
      overlayGroup.appendChild(clippedOverlay);

      if (offsetModeSel.value === 'trilateration') {
        const ancB = getAnchorEnuFor(anchorBModeSel.value, cornerBAnchorSel.value, anchorBSpotSel.value, anchorBRelEastInput, anchorBRelNorthInput);
        const da = Number(distAMInput.value);
        const db = Number(distBMInput.value);
        if (ancA) {
          const ax = toX(ancA.eastM);
          const ay = toY(ancA.northM);
          if (Number.isFinite(da) && da > 0) {
            clippedOverlay.appendChild(el('circle', {
              cx: ax,
              cy: ay,
              r: (da * pxPerM).toFixed(1),
              fill: 'none',
              stroke: '#0072B2',
              'stroke-width': 1.5,
              'stroke-opacity': 0.7,
              'stroke-dasharray': '5 4',
            }));
          }
          overlayGroup.appendChild(el('line', { x1: ax - 7, y1: ay, x2: ax + 7, y2: ay, stroke: '#0072B2', 'stroke-width': 2.2 }));
          overlayGroup.appendChild(el('line', { x1: ax, y1: ay - 7, x2: ax, y2: ay + 7, stroke: '#0072B2', 'stroke-width': 2.2 }));
          overlayGroup.appendChild(el('text', { x: ax + 7, y: ay - 6, 'font-size': 10, 'font-weight': 700, fill: '#0072B2', stroke: '#fff', 'stroke-width': 2.5, 'paint-order': 'stroke' }, 'A'));
        }
        if (ancB) {
          const bx = toX(ancB.eastM);
          const by = toY(ancB.northM);
          if (Number.isFinite(db) && db > 0) {
            clippedOverlay.appendChild(el('circle', {
              cx: bx,
              cy: by,
              r: (db * pxPerM).toFixed(1),
              fill: 'none',
              stroke: '#009E73',
              'stroke-width': 1.5,
              'stroke-opacity': 0.7,
              'stroke-dasharray': '5 4',
            }));
          }
          overlayGroup.appendChild(el('line', { x1: bx - 7, y1: by, x2: bx + 7, y2: by, stroke: '#009E73', 'stroke-width': 2.2 }));
          overlayGroup.appendChild(el('line', { x1: bx, y1: by - 7, x2: bx, y2: by + 7, stroke: '#009E73', 'stroke-width': 2.2 }));
          overlayGroup.appendChild(el('text', { x: bx + 7, y: by - 6, 'font-size': 10, 'font-weight': 700, fill: '#009E73', stroke: '#fff', 'stroke-width': 2.5, 'paint-order': 'stroke' }, 'B'));
        }
        if (ancA && ancB) {
          const tri = solveTrilatEnu(ancA.eastM, ancA.northM, da, ancB.eastM, ancB.northM, db);
          if (tri.ok) {
            const selectedSide = chosenRightRadio.checked ? 'right' : 'left';
            tri.candidates.forEach((cand, idx) => {
              const num = idx + 1;
              const isSel = cand.side === selectedSide;
              const cx = toX(cand.eastM);
              const cy = toY(cand.northM);
              if (isSel) {
                clippedOverlay.appendChild(el('line', { x1: toX(ancA.eastM), y1: toY(ancA.northM), x2: cx, y2: cy, stroke: '#0072B2', 'stroke-width': 1.5, 'stroke-dasharray': '3 3' }));
                clippedOverlay.appendChild(el('line', { x1: toX(ancB.eastM), y1: toY(ancB.northM), x2: cx, y2: cy, stroke: '#009E73', 'stroke-width': 1.5, 'stroke-dasharray': '3 3' }));
              }
              const pin = el('g', { class: 'trilat-pin' });
              pin.appendChild(el('circle', {
                cx,
                cy,
                r: isSel ? 9 : 7.5,
                fill: isSel ? '#D55E00' : '#ffffff',
                stroke: '#000',
                'stroke-width': isSel ? 2.4 : 1.6,
              }));
              pin.appendChild(el('text', {
                x: cx,
                y: cy + 3.5,
                'text-anchor': 'middle',
                'font-size': 10.5,
                'font-weight': 700,
                fill: isSel ? '#ffffff' : '#000000',
              }, String(num)));
              pin.appendChild(el('title', {}, 'Option ' + num + ' (' + cand.side + ' · ' + cand.compassLabel + ')'));
              pin.addEventListener('click', (ev) => {
                ev.stopPropagation();
                if (cand.side === 'right') chosenRightRadio.checked = true;
                else chosenLeftRadio.checked = true;
                syncOffsetUiState();
              });
              overlayGroup.appendChild(pin);
            });
          }
        }
      } else {
        const delta = computeOffsetDelta();
        if (ancA) {
          const ax = toX(ancA.eastM);
          const ay = toY(ancA.northM);
          overlayGroup.appendChild(el('line', { x1: ax - 7, y1: ay, x2: ax + 7, y2: ay, stroke: '#0072B2', 'stroke-width': 2.2 }));
          overlayGroup.appendChild(el('line', { x1: ax, y1: ay - 7, x2: ax, y2: ay + 7, stroke: '#0072B2', 'stroke-width': 2.2 }));
          if (delta) {
            const te = ancA.eastM + delta.dE;
            const tn = ancA.northM + delta.dN;
            const tx = toX(te);
            const ty = toY(tn);
            clippedOverlay.appendChild(el('line', { x1: ax, y1: ay, x2: tx, y2: ty, stroke: '#0072B2', 'stroke-width': 2, 'stroke-dasharray': '4 3' }));
            overlayGroup.appendChild(el('polygon', {
              points: tx + ',' + (ty - 7) + ' ' + (tx + 7) + ',' + ty + ' ' + tx + ',' + (ty + 7) + ' ' + (tx - 7) + ',' + ty,
              fill: '#D55E00',
              stroke: '#000',
              'stroke-width': 1.8,
            }));
            overlayGroup.appendChild(el('text', {
              x: tx,
              y: ty - 10,
              'text-anchor': 'middle',
              'font-size': 10,
              'font-weight': 700,
              fill: '#D55E00',
              stroke: '#fff',
              'stroke-width': 3,
              'paint-order': 'stroke',
            }, 'offset target'));
          }
        }
      }

      if (draftDeadVertices.length > 0) {
        const ptsStr = draftDeadVertices
          .map((pt) => toX(pt.eastM).toFixed(1) + ',' + toY(pt.northM).toFixed(1))
          .join(' ');
        if (draftDeadVertices.length >= 3) {
          clippedOverlay.appendChild(el('polygon', {
            points: ptsStr,
            fill: 'rgba(230,159,0,0.28)',
            stroke: '#E69F00',
            'stroke-width': 2.2,
            'stroke-dasharray': '5 3',
          }));
        } else if (draftDeadVertices.length === 2) {
          clippedOverlay.appendChild(el('line', {
            x1: toX(draftDeadVertices[0].eastM),
            y1: toY(draftDeadVertices[0].northM),
            x2: toX(draftDeadVertices[1].eastM),
            y2: toY(draftDeadVertices[1].northM),
            stroke: '#E69F00',
            'stroke-width': 2.2,
            'stroke-dasharray': '5 3',
          }));
        }
        draftDeadVertices.forEach((pt, idx) => {
          const vx = toX(pt.eastM);
          const vy = toY(pt.northM);
          overlayGroup.appendChild(el('circle', {
            cx: vx,
            cy: vy,
            r: 5,
            fill: '#E69F00',
            stroke: '#000',
            'stroke-width': 1.5,
          }));
          overlayGroup.appendChild(el('text', {
            x: vx + 7,
            y: vy - 5,
            'font-size': 9.5,
            'font-weight': 700,
            fill: '#000',
            stroke: '#fff',
            'stroke-width': 2.5,
            'paint-order': 'stroke',
          }, 'v' + (idx + 1)));
        });
      }
    }

    svg.addEventListener('pointermove', (ev) => {
      if (!dragSpotId) return;
      const rect = svg.getBoundingClientRect();
      const svgX = ((ev.clientX - rect.left) / rect.width) * 460;
      const svgY = ((ev.clientY - rect.top) / rect.height) * 460;
      const sp = MAP_DATA.spots.find((s) => s.id === dragSpotId);
      if (!sp) return;
      sp.relEastM = Math.max(-MAP_DATA.halfSpanM + 0.5, Math.min(MAP_DATA.halfSpanM - 0.5, Number((Math.round(fromX(svgX) * 2) / 2).toFixed(2))));
      sp.relNorthM = Math.max(-MAP_DATA.halfSpanM + 0.5, Math.min(MAP_DATA.halfSpanM - 0.5, Number((Math.round(fromY(svgY) * 2) / 2).toFixed(2))));
      renderOverlays();
    });

    const stopDrag = () => { dragSpotId = null; };
    svg.addEventListener('pointerup', stopDrag);
    svg.addEventListener('pointercancel', stopDrag);

    document.getElementById('snapAllBtn').addEventListener('click', () => {
      for (const sp of MAP_DATA.spots) {
        if (sp.snapFound) {
          sp.relEastM = sp.snapRelEastM;
          sp.relNorthM = sp.snapRelNorthM;
        }
      }
      renderOverlays();
    });
    document.getElementById('resetAllBtn').addEventListener('click', () => {
      for (const sp of MAP_DATA.spots) {
        sp.relEastM = sp.origEastM;
        sp.relNorthM = sp.origNorthM;
      }
      renderOverlays();
    });

    saveForm.addEventListener('submit', () => {
      payloadInput.value = JSON.stringify(
        MAP_DATA.spots.map((sp) => ({ id: sp.id, relEastM: sp.relEastM, relNorthM: sp.relNorthM })),
      );
    });

    const toggleDrawDeadZoneBtn = document.getElementById('toggleDrawDeadZoneBtn');
    const undoDeadZoneBtn = document.getElementById('undoDeadZoneBtn');
    const cancelDeadZoneBtn = document.getElementById('cancelDeadZoneBtn');
    const saveDeadZoneForm = document.getElementById('saveDeadZoneForm');
    const deadZoneVerticesInput = document.getElementById('deadZoneVerticesInput');
    const deadZonePreviewText = document.getElementById('deadZonePreviewText');
    const deadTagsList = document.getElementById('deadTagsList');
    let drawDeadZoneActive = false;
    let draftDeadVertices = [];

    function syncDeadZoneUi() {
      toggleDrawDeadZoneBtn.textContent = drawDeadZoneActive
        ? 'Drawing zone... (click vertices on map)'
        : 'Draw dead-tree zone on map';
      undoDeadZoneBtn.style.display = drawDeadZoneActive ? 'inline-block' : 'none';
      undoDeadZoneBtn.disabled = draftDeadVertices.length === 0;
      cancelDeadZoneBtn.style.display = drawDeadZoneActive ? 'inline-block' : 'none';
      saveDeadZoneForm.style.display = drawDeadZoneActive ? 'block' : 'none';
      deadZoneVerticesInput.value = JSON.stringify(draftDeadVertices);
      deadZonePreviewText.textContent = draftDeadVertices.length < 3
        ? 'Clicked ' + draftDeadVertices.length + ' vertices (need >= 3 to save polygon).'
        : 'Polygon ready with ' + draftDeadVertices.length + ' vertices (ENU metres; converted to WGS84 server-side).';
      renderOverlays();
    }

    function renderDeadTagsList() {
      deadTagsList.innerHTML = '';
      for (const bz of MAP_DATA.bareZones || []) {
        const row = document.createElement('div');
        row.className = 'dead-tag-row';
        const txt = document.createElement('span');
        txt.textContent =
          bz.label + ' (' + bz.ringEnu.length + ' vertices, center ΔE=' +
          (bz.centroidEastM >= 0 ? '+' : '') + bz.centroidEastM.toFixed(1) + ' m, ΔN=' +
          (bz.centroidNorthM >= 0 ? '+' : '') + bz.centroidNorthM.toFixed(1) + ' m)';
        const delForm = document.createElement('form');
        delForm.method = 'POST';
        delForm.action = '/bare-all-year/delete';
        delForm.innerHTML = '<input type="hidden" name="kind" value="zone" /><input type="hidden" name="id" value="' + bz.id.replaceAll('"', '&quot;') + '" /><button type="submit">Delete</button>';
        row.appendChild(txt);
        row.appendChild(delForm);
        deadTagsList.appendChild(row);
      }
      for (const bs of MAP_DATA.bareSectors || []) {
        const row = document.createElement('div');
        row.className = 'dead-tag-row';
        const txt = document.createElement('span');
        txt.textContent = bs.spotId + ' sector ' + bs.startAzDeg + '°–' + bs.endAzDeg + '° (' + bs.label + ')';
        const delForm = document.createElement('form');
        delForm.method = 'POST';
        delForm.action = '/bare-all-year/delete';
        delForm.innerHTML = '<input type="hidden" name="kind" value="sector" /><input type="hidden" name="index" value="' + bs.index + '" /><button type="submit">Delete</button>';
        row.appendChild(txt);
        row.appendChild(delForm);
        deadTagsList.appendChild(row);
      }
      if ((MAP_DATA.bareZones || []).length === 0 && (MAP_DATA.bareSectors || []).length === 0) {
        const empty = document.createElement('span');
        empty.style.color = '#4b5563';
        empty.textContent = 'No bare-all-year dead-tree tags saved yet.';
        deadTagsList.appendChild(empty);
      }
    }

    toggleDrawDeadZoneBtn.addEventListener('click', () => {
      drawDeadZoneActive = !drawDeadZoneActive;
      if (!drawDeadZoneActive) draftDeadVertices = [];
      syncDeadZoneUi();
    });
    undoDeadZoneBtn.addEventListener('click', () => {
      draftDeadVertices.pop();
      syncDeadZoneUi();
    });
    cancelDeadZoneBtn.addEventListener('click', () => {
      drawDeadZoneActive = false;
      draftDeadVertices = [];
      syncDeadZoneUi();
    });
    saveDeadZoneForm.addEventListener('submit', (ev) => {
      if (draftDeadVertices.length < 3) {
        ev.preventDefault();
        deadZonePreviewText.textContent = 'Click at least 3 vertices on the 40×40 m map before saving.';
        return;
      }
      deadZoneVerticesInput.value = JSON.stringify(draftDeadVertices);
    });

    svg.addEventListener('click', (ev) => {
      const rect = svg.getBoundingClientRect();
      const svgX = ((ev.clientX - rect.left) / rect.width) * 460;
      const svgY = ((ev.clientY - rect.top) / rect.height) * 460;
      const eM = Math.max(-MAP_DATA.halfSpanM, Math.min(MAP_DATA.halfSpanM, Number((Math.round(fromX(svgX) * 4) / 4).toFixed(2))));
      const nM = Math.max(-MAP_DATA.halfSpanM, Math.min(MAP_DATA.halfSpanM, Number((Math.round(fromY(svgY) * 4) / 4).toFixed(2))));
      if (drawDeadZoneActive) {
        draftDeadVertices.push({ eastM: eM, northM: nM });
        syncDeadZoneUi();
        return;
      }
      const assignB = offsetModeSel.value === 'trilateration' && pickTargetBRadio.checked;
      const targetMode = assignB ? anchorBModeSel.value : anchorModeSel.value;
      if (targetMode !== 'map') return;
      const eSnap = Number((Math.round(eM * 2) / 2).toFixed(2));
      const nSnap = Number((Math.round(nM * 2) / 2).toFixed(2));
      if (assignB) {
        anchorBRelEastInput.value = String(eSnap);
        anchorBRelNorthInput.value = String(nSnap);
      } else {
        anchorRelEastInput.value = String(eSnap);
        anchorRelNorthInput.value = String(nSnap);
      }
      syncOffsetUiState();
    });

    cornerAnchorSel.addEventListener('change', () => {
      const anc = (MAP_DATA.anchors || []).find((a) => a.id === cornerAnchorSel.value);
      if (anc) {
        anchorRelEastInput.value = String(anc.relEastM);
        anchorRelNorthInput.value = String(anc.relNorthM);
      }
      syncOffsetUiState();
    });

    cornerBAnchorSel.addEventListener('change', () => {
      const anc = (MAP_DATA.anchors || []).find((a) => a.id === cornerBAnchorSel.value);
      if (anc) {
        anchorBRelEastInput.value = String(anc.relEastM);
        anchorBRelNorthInput.value = String(anc.relNorthM);
      }
      syncOffsetUiState();
    });

    anchorModeSel.addEventListener('change', () => {
      if (anchorModeSel.value === 'map') pickTargetARadio.checked = true;
      syncOffsetUiState();
    });
    anchorBModeSel.addEventListener('change', () => {
      if (anchorBModeSel.value === 'map') pickTargetBRadio.checked = true;
      syncOffsetUiState();
    });

    for (const ctrl of [
      targetSpotSel,
      anchorASpotSel,
      offsetModeSel,
      anchorBSpotSel,
      distAMInput,
      distBMInput,
      chosenLeftRadio,
      chosenRightRadio,
      pickTargetARadio,
      pickTargetBRadio,
      offsetEastInput,
      offsetNorthInput,
      offsetDistInput,
      offsetBearingInput,
    ]) {
      ctrl.addEventListener('input', syncOffsetUiState);
      ctrl.addEventListener('change', syncOffsetUiState);
    }

    syncOffsetUiState();
    renderDeadTagsList();
  })();
  </script>
</body>
</html>`;
}

async function runReport(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');
  const entries = loadGroundTruthEntries();
  if (entries.length === 0) {
    console.log(
      `No ground-truth observations found at ${GROUND_TRUTH_PATH}. Use "log" or "serve" to add entries.`,
    );
    return;
  }
  const { spotsById, masksBySpotId } = await loadSpotsAndMasks();
  const comparisons = geodata.evaluateGroundTruthSuite(
    spotsById,
    masksBySpotId,
    entries,
    engine.evaluateDay,
    engine.sunPosition,
  );
  console.log(geodata.formatGroundTruthReport(comparisons));
}

function parseOptionalLightMeter(raw: {
  openRaw?: string;
  canopyRaw?: string;
  shadeRaw?: string;
  timeRaw?: string;
  unitRaw?: string;
}): GroundTruthLightMeterReading | undefined {
  const openStr = raw.openRaw?.trim() ?? '';
  const canopyStr = raw.canopyRaw?.trim() ?? '';
  const shadeStr = raw.shadeRaw?.trim() ?? '';
  const timeStr = raw.timeRaw?.trim() ?? '';
  const unitStr = raw.unitRaw?.trim() ?? '';

  if (!openStr && !canopyStr && !shadeStr && !timeStr) {
    return undefined;
  }
  if (!openStr || !canopyStr) {
    throw new Error(
      'Both open and under-canopy light-meter readings are required when logging light-meter calibration.',
    );
  }
  const openReading = Number(openStr);
  const underCanopyReading = Number(canopyStr);
  const ambientShadeReading = shadeStr ? Number(shadeStr) : undefined;

  if (!Number.isFinite(openReading) || !Number.isFinite(underCanopyReading)) {
    throw new Error('Invalid numeric light-meter open/canopy reading.');
  }
  if (ambientShadeReading !== undefined && !Number.isFinite(ambientShadeReading)) {
    throw new Error('Invalid numeric light-meter ambient shade reading.');
  }

  return {
    openReading,
    underCanopyReading,
    ...(ambientShadeReading !== undefined ? { ambientShadeReading } : {}),
    ...(timeStr ? { time: timeStr } : {}),
    ...(unitStr ? { unit: unitStr } : {}),
  };
}

async function runLog(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');

  const spotId = parseFlag('--spot=');
  const date = parseFlag('--date=');
  if (!spotId || !date) {
    throw new Error(
      'Usage: node tools/geo/validateGroundTruth.ts log --spot=<id> --date=YYYY-MM-DD [--arrive-dappled=HH:MM] [--arrive-clear=HH:MM] [--depart-clear=HH:MM] [--depart-dappled=HH:MM] [--meter-open=N --meter-canopy=N --meter-shade=N --meter-time=HH:MM --meter-unit=lux] [--sky=clear] [--notes=...]',
    );
  }

  const skyRaw = parseFlag('--sky=') ?? 'clear';
  const skyCondition: GroundTruthSkyCondition =
    skyRaw === 'mostly-clear' || skyRaw === 'hazy' ? skyRaw : 'clear';

  const lightMeter = parseOptionalLightMeter({
    openRaw: parseFlag('--meter-open='),
    canopyRaw: parseFlag('--meter-canopy='),
    shadeRaw: parseFlag('--meter-shade='),
    timeRaw: parseFlag('--meter-time='),
    unitRaw: parseFlag('--meter-unit='),
  });

  const entry: GroundTruthEntry = {
    id: `${spotId}-${date}-${Date.now()}`,
    spotId,
    date,
    arrival: {
      firstDappled: parseFlag('--arrive-dappled='),
      clearSun: parseFlag('--arrive-clear='),
    },
    departure: {
      clearSunEnds: parseFlag('--depart-clear='),
      lastDappled: parseFlag('--depart-dappled='),
    },
    skyCondition,
    ...(lightMeter ? { lightMeter } : {}),
    notes: parseFlag('--notes='),
    loggedAtUtc: new Date().toISOString(),
  };

  const { spotsById, masksBySpotId } = await loadSpotsAndMasks();
  const spot = spotsById.get(spotId);
  const mask = masksBySpotId.get(spotId);
  if (!spot || !mask) {
    throw new Error(`Unknown spotId "${spotId}" in data/test-spots.json.`);
  }

  const comp = geodata.compareGroundTruthEntry(
    spot,
    mask,
    entry,
    engine.evaluateDay,
    engine.sunPosition,
  );

  const entries = loadGroundTruthEntries();
  entries.push(entry);
  saveGroundTruthEntries(entries);
  console.log(`Saved entry ${entry.id} to ${GROUND_TRUTH_PATH}.\n`);
  console.log(geodata.formatGroundTruthReport([comp]));
}

async function runServe(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');
  const port = Number(parseFlag('--port=') ?? '4175') || 4175;

  let state = await loadSpotsAndMasks();
  // Anchor the 40x40 m interactive map to the original GPS centroid so dragging never shifts the map frame
  const mapCenterLat =
    state.loadedSpots.reduce((s, p) => s + p.originalLat, 0) / state.loadedSpots.length;
  const mapCenterLon =
    state.loadedSpots.reduce((s, p) => s + p.originalLon, 0) / state.loadedSpots.length;

  const getPageHtml = async (message?: string) => {
    const entries = loadGroundTruthEntries();
    const comps = geodata.evaluateGroundTruthSuite(
      state.spotsById,
      state.masksBySpotId,
      entries,
      engine.evaluateDay,
      engine.sunPosition,
    );
    const spotOptions = Array.from(state.spotLabels.entries()).map(([id, label]) => ({
      id,
      label,
    }));
    const mapPayload = await buildInteractiveMapPayload(
      state.loadedSpots,
      state.clips,
      state.buildings,
      state.bareAllYear,
      mapCenterLat,
      mapCenterLon,
    );
    return renderLocalHtmlPage(spotOptions, comps, mapPayload, message);
  };

  const clearCachedMaskFiles = (spotIds: readonly string[]) => {
    for (const id of spotIds) {
      const cachedMaskPath = path.join(REPORTS_DIR, `${id}.mask.json`);
      if (fs.existsSync(cachedMaskPath)) fs.unlinkSync(cachedMaskPath);
    }
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      getPageHtml()
        .then((html) => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        })
        .catch((err) => {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(String(err));
        });
      return;
    }

    const postRoutes = new Set([
      '/log',
      '/spots',
      '/spots/place-offset',
      '/bare-all-year/zone',
      '/bare-all-year/sector',
      '/bare-all-year/delete',
    ]);
    if (req.method === 'POST' && req.url && postRoutes.has(req.url)) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const isJsonReq = Boolean(req.headers['content-type']?.includes('application/json'));
        (async () => {
          const jsonPayload = isJsonReq
            ? (JSON.parse(body || '{}') as Record<string, unknown>)
            : null;
          const params = new URLSearchParams(isJsonReq ? '' : body);
          const replySuccess = async (message: string) => {
            if (isJsonReq) {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(
                JSON.stringify({
                  ok: true,
                  zonesCount: state.bareAllYear.zones.length,
                  sectorsCount: state.bareAllYear.sectors.length,
                  message,
                }),
              );
              return;
            }
            const html = await getPageHtml(message);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
          };

          if (req.url === '/bare-all-year/zone') {
            const labelRaw =
              typeof jsonPayload?.label === 'string'
                ? jsonPayload.label
                : (params.get('label') ?? '');
            const label = labelRaw.trim() || undefined;
            const rawVertices = jsonPayload
              ? jsonPayload.vertices
              : JSON.parse(params.get('vertices') ?? '[]');
            if (!Array.isArray(rawVertices) || rawVertices.length < 3) {
              throw new Error('Provide at least 3 ENU { eastM, northM } vertices for a zone.');
            }
            const ring = rawVertices.map((v: unknown) => {
              const obj = v as { eastM?: unknown; northM?: unknown };
              const eastM = Number(obj?.eastM);
              const northM = Number(obj?.northM);
              if (!Number.isFinite(eastM) || !Number.isFinite(northM)) {
                throw new Error('Every zone vertex requires finite eastM and northM values.');
              }
              const ll = geodata.enuToLatLon(eastM, northM, mapCenterLat, mapCenterLon);
              return { lat: ll.latDeg, lon: ll.lonDeg };
            });

            const existingBare = readBareAllYearZones();
            const zoneId = `bare-zone-${Date.now()}`;
            existingBare.zones.push({
              id: zoneId,
              ...(label ? { label } : {}),
              ring,
            });
            saveBareAllYearZones(existingBare);
            clearCachedMaskFiles(state.loadedSpots.map((s) => s.id));
            state = await loadSpotsAndMasks(true);
            await replySuccess(
              `Saved bare-all-year dead-tree zone "${label ?? zoneId}" (${ring.length} vertices) and recomputed masks.`,
            );
            return;
          }

          if (req.url === '/bare-all-year/sector') {
            const spotId = String(jsonPayload?.spotId ?? params.get('spotId') ?? '').trim();
            if (!state.loadedSpots.some((s) => s.id === spotId)) {
              throw new Error(`Unknown spotId "${spotId}" for bare-all-year sector.`);
            }
            const startAzDeg = Number(jsonPayload?.startAzDeg ?? params.get('startAzDeg'));
            const endAzDeg = Number(jsonPayload?.endAzDeg ?? params.get('endAzDeg'));
            if (!Number.isFinite(startAzDeg) || !Number.isFinite(endAzDeg)) {
              throw new Error('Sector startAzDeg and endAzDeg must be finite degrees.');
            }
            const labelRaw = String(jsonPayload?.label ?? params.get('label') ?? '').trim();
            const existingBare = readBareAllYearZones();
            existingBare.sectors.push({
              spotId,
              startAzDeg: ((startAzDeg % 360) + 360) % 360,
              endAzDeg: endAzDeg === 360 ? 360 : ((endAzDeg % 360) + 360) % 360,
              ...(labelRaw ? { label: labelRaw } : {}),
            });
            saveBareAllYearZones(existingBare);
            clearCachedMaskFiles(state.loadedSpots.map((s) => s.id));
            state = await loadSpotsAndMasks(true);
            await replySuccess(
              `Added bare-all-year sector ${startAzDeg}°–${endAzDeg}° for "${spotId}" and recomputed masks.`,
            );
            return;
          }

          if (req.url === '/bare-all-year/delete') {
            const kind = String(jsonPayload?.kind ?? params.get('kind') ?? '').trim();
            const existingBare = readBareAllYearZones();
            let detail = '';
            if (kind === 'zone') {
              const id = String(jsonPayload?.id ?? params.get('id') ?? '').trim();
              const before = existingBare.zones.length;
              existingBare.zones = existingBare.zones.filter((z) => z.id !== id);
              if (existingBare.zones.length === before) {
                throw new Error(`Dead-tree zone "${id}" not found.`);
              }
              detail = `Deleted dead-tree zone "${id}"`;
            } else if (kind === 'sector') {
              const idx = Number(jsonPayload?.index ?? params.get('index'));
              if (!Number.isInteger(idx) || idx < 0 || idx >= existingBare.sectors.length) {
                throw new Error(`Invalid dead-tree sector index "${String(idx)}".`);
              }
              const removed = existingBare.sectors.splice(idx, 1)[0]!;
              detail = `Deleted bare-all-year sector ${removed.spotId} (${removed.startAzDeg}°–${removed.endAzDeg}°)`;
            } else {
              throw new Error(`Invalid delete kind "${kind}"; expected "zone" or "sector".`);
            }
            saveBareAllYearZones(existingBare);
            clearCachedMaskFiles(state.loadedSpots.map((s) => s.id));
            state = await loadSpotsAndMasks(true);
            await replySuccess(`${detail} and recomputed masks.`);
            return;
          }

          if (req.url === '/spots/place-offset') {
            const targetSpotId = (params.get('targetSpotId') ?? '').trim();
            const newSpotId = (params.get('newSpotId') ?? '').trim();
            const newSpotLabel = (params.get('newSpotLabel') ?? '').trim();
            const spotId = targetSpotId === '__new__' ? newSpotId : targetSpotId;
            if (!spotId) {
              throw new Error('Provide a target spot or non-empty new spot ID.');
            }

            let cachedMapPayload: InteractiveMapPayload | null = null;
            const resolveAnchor = async (opts: {
              tag: string;
              modeRaw: string;
              cornerId: string;
              spotIdRef: string;
              relEastRaw: string | null;
              relNorthRaw: string | null;
              manualLatRaw: string | null;
              manualLonRaw: string | null;
            }): Promise<{
              lat: number;
              lon: number;
              source: string;
              label?: string;
            }> => {
              const mode =
                opts.modeRaw === 'spot' || opts.modeRaw === 'map' || opts.modeRaw === 'manual'
                  ? opts.modeRaw
                  : 'corner';
              if (mode === 'corner') {
                cachedMapPayload ??= await buildInteractiveMapPayload(
                  state.loadedSpots,
                  state.clips,
                  state.buildings,
                  state.bareAllYear,
                  mapCenterLat,
                  mapCenterLon,
                );
                const matched = cachedMapPayload.anchors.find((a) => a.id === opts.cornerId.trim());
                if (matched) {
                  return {
                    lat: matched.lat,
                    lon: matched.lon,
                    source: 'building-corner',
                    label: matched.label,
                  };
                }
                const relE = Number(opts.relEastRaw);
                const relN = Number(opts.relNorthRaw);
                if (!Number.isFinite(relE) || !Number.isFinite(relN)) {
                  throw new Error(`Selected building corner for ${opts.tag} not found.`);
                }
                const ll = geodata.enuToLatLon(relE, relN, mapCenterLat, mapCenterLon);
                return { lat: ll.latDeg, lon: ll.lonDeg, source: 'building-corner' };
              }
              if (mode === 'spot') {
                const freshSpots = loadTestSpots();
                const ref = freshSpots.find((s) => s.id === opts.spotIdRef.trim());
                if (!ref) {
                  throw new Error(`Selected existing spot "${opts.spotIdRef}" for ${opts.tag} not found.`);
                }
                return {
                  lat: ref.lat,
                  lon: ref.lon,
                  source: 'existing-spot',
                  label: `spot ${ref.id}`,
                };
              }
              if (mode === 'map') {
                const relE = Number(opts.relEastRaw);
                const relN = Number(opts.relNorthRaw);
                if (!Number.isFinite(relE) || !Number.isFinite(relN)) {
                  throw new Error(`Invalid map anchor coordinates for ${opts.tag}.`);
                }
                const ll = geodata.enuToLatLon(relE, relN, mapCenterLat, mapCenterLon);
                return {
                  lat: ll.latDeg,
                  lon: ll.lonDeg,
                  source: 'map-pick',
                  label: `map pick (${relE >= 0 ? '+' : ''}${relE.toFixed(1)} E, ${relN >= 0 ? '+' : ''}${relN.toFixed(1)} N m)`,
                };
              }
              const lat = Number(opts.manualLatRaw);
              const lon = Number(opts.manualLonRaw);
              if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lon) ||
                lat < -90 ||
                lat > 90 ||
                lon < -180 ||
                lon > 180
              ) {
                throw new Error(`Manual ${opts.tag} lat/lon must be finite valid WGS84 degrees.`);
              }
              return { lat, lon, source: 'manual-latlon', label: 'manual lat/lon' };
            };

            const anchorA = await resolveAnchor({
              tag: 'Anchor A',
              modeRaw: params.get('anchorMode') ?? 'corner',
              cornerId: params.get('cornerId') ?? '',
              spotIdRef: params.get('anchorASpotId') ?? '',
              relEastRaw: params.get('anchorRelEastM'),
              relNorthRaw: params.get('anchorRelNorthM'),
              manualLatRaw: params.get('manualLat'),
              manualLonRaw: params.get('manualLon'),
            });

            const offsetModeRaw = params.get('offsetMode') ?? 'cartesian';
            const offsetMode =
              offsetModeRaw === 'polar' || offsetModeRaw === 'trilateration'
                ? offsetModeRaw
                : 'cartesian';
            const existing = state.loadedSpots.find((s) => s.id === spotId);

            let placedLat: number;
            let placedLon: number;
            let placement: SpotPlacementMetadata;
            let statusDetail: string;

            if (offsetMode === 'trilateration') {
              const anchorB = await resolveAnchor({
                tag: 'Anchor B',
                modeRaw: params.get('anchorBMode') ?? 'corner',
                cornerId: params.get('cornerBId') ?? '',
                spotIdRef: params.get('anchorBSpotId') ?? '',
                relEastRaw: params.get('anchorBRelEastM'),
                relNorthRaw: params.get('anchorBRelNorthM'),
                manualLatRaw: params.get('manualBLat'),
                manualLonRaw: params.get('manualBLon'),
              });
              const distAM = Number(params.get('distAM'));
              const distBM = Number(params.get('distBM'));
              const tri = geodata.solveTwoDistanceTrilateration(
                anchorA.lat,
                anchorA.lon,
                distAM,
                anchorB.lat,
                anchorB.lon,
                distBM,
              );
              if (!tri.ok) {
                throw new Error(tri.reason);
              }
              const chosenSide = params.get('chosenSide') === 'right' ? 'right' : 'left';
              const cand =
                tri.candidates.find((c) => c.side === chosenSide) ?? tri.candidates[0];
              placedLat = cand.lat;
              placedLon = cand.lon;
              placement = {
                ...(anchorA.label ? { anchorLabel: anchorA.label } : {}),
                anchorLat: anchorA.lat,
                anchorLon: anchorA.lon,
                mode: 'trilateration',
                eastM: cand.eastM,
                northM: cand.northM,
                ...(anchorB.label ? { anchorBLabel: anchorB.label } : {}),
                anchorBLat: anchorB.lat,
                anchorBLon: anchorB.lon,
                distAM,
                distBM,
                chosenSide,
              };
              statusDetail = `via trilateration (${chosenSide}, ${cand.compassLabel}; ΔE=${cand.eastM >= 0 ? '+' : ''}${cand.eastM.toFixed(2)} m, ΔN=${cand.northM >= 0 ? '+' : ''}${cand.northM.toFixed(2)} m from A; residual ${cand.residualM.toFixed(4)} m)`;
            } else {
              const offsetInput =
                offsetMode === 'polar'
                  ? ({
                      mode: 'polar',
                      distanceM: Number(params.get('offsetDistanceM')),
                      bearingDeg: Number(params.get('offsetBearingDeg')),
                    } as const)
                  : ({
                      mode: 'cartesian',
                      eastM: Number(params.get('offsetEastM')),
                      northM: Number(params.get('offsetNorthM')),
                    } as const);

              const placed = geodata.computePointFromKnownOffset(
                anchorA.lat,
                anchorA.lon,
                offsetInput,
              );
              placedLat = placed.lat;
              placedLon = placed.lon;
              placement = {
                ...(anchorA.label ? { anchorLabel: anchorA.label } : {}),
                anchorLat: anchorA.lat,
                anchorLon: anchorA.lon,
                mode: offsetMode,
                eastM: placed.eastM,
                northM: placed.northM,
                ...(offsetInput.mode === 'polar'
                  ? {
                      distanceM: offsetInput.distanceM,
                      bearingDeg: offsetInput.bearingDeg,
                    }
                  : {}),
              };
              statusDetail = `via ${anchorA.source} offset (ΔE=${placed.eastM >= 0 ? '+' : ''}${placed.eastM.toFixed(2)} m, ΔN=${placed.northM >= 0 ? '+' : ''}${placed.northM.toFixed(2)} m)`;
            }

            upsertSpotWithOffset({
              id: spotId,
              label: newSpotLabel || existing?.label || spotId,
              lat: placedLat,
              lon: placedLon,
              placement,
              tz: existing?.tz ?? 'America/Toronto',
              ...(existing?.heightAboveGroundM !== undefined
                ? { heightAboveGroundM: existing.heightAboveGroundM }
                : {}),
            });

            const cachedMaskPath = path.join(REPORTS_DIR, `${spotId}.mask.json`);
            if (fs.existsSync(cachedMaskPath)) fs.unlinkSync(cachedMaskPath);
            state = await loadSpotsAndMasks(true);
            const html = await getPageHtml(
              `Placed "${spotId}" ${statusDetail} and recomputed masks.`,
            );
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
          }

          if (req.url === '/spots') {
            const rawPayload = params.get('payload');
            if (!rawPayload) throw new Error('Missing spot positions payload.');
            const parsed = JSON.parse(rawPayload) as Array<{
              id: string;
              relEastM: number;
              relNorthM: number;
            }>;
            const updates = parsed.map((p) => {
              const ll = geodata.enuToLatLon(
                p.relEastM,
                p.relNorthM,
                mapCenterLat,
                mapCenterLon,
              );
              return { id: p.id, lat: ll.latDeg, lon: ll.lonDeg };
            });
            saveUpdatedTestSpots(updates);
            for (const u of updates) {
              const cachedMaskPath = path.join(REPORTS_DIR, `${u.id}.mask.json`);
              if (fs.existsSync(cachedMaskPath)) fs.unlinkSync(cachedMaskPath);
            }
            state = await loadSpotsAndMasks(true);
            const html = await getPageHtml(
              `Saved updated positions for ${updates.length} spots to data/test-spots.json (original GPS preserved) and recomputed masks.`,
            );
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
          }

          const spotId = params.get('spotId') ?? '';
          const date = params.get('date') ?? '';
          const sky = params.get('skyCondition');
          const skyCondition: GroundTruthSkyCondition =
            sky === 'mostly-clear' || sky === 'hazy' ? sky : 'clear';
          const cleanTime = (k: string) => {
            const v = params.get(k)?.trim();
            return v ? v : undefined;
          };

          const lightMeter = parseOptionalLightMeter({
            openRaw: params.get('meterOpen') ?? undefined,
            canopyRaw: params.get('meterCanopy') ?? undefined,
            shadeRaw: params.get('meterShade') ?? undefined,
            timeRaw: params.get('meterTime') ?? undefined,
            unitRaw: params.get('meterUnit') ?? undefined,
          });

          const entry: GroundTruthEntry = {
            id: `${spotId}-${date}-${Date.now()}`,
            spotId,
            date,
            arrival: {
              firstDappled: cleanTime('arriveDappled'),
              clearSun: cleanTime('arriveClear'),
            },
            departure: {
              clearSunEnds: cleanTime('departClear'),
              lastDappled: cleanTime('departDappled'),
            },
            skyCondition,
            ...(lightMeter ? { lightMeter } : {}),
            notes: params.get('notes')?.trim() || undefined,
            loggedAtUtc: new Date().toISOString(),
          };

          // Validate transitions + light-meter τ_beam calibration before persisting
          const spot = state.spotsById.get(spotId);
          const mask = state.masksBySpotId.get(spotId);
          if (!spot || !mask) {
            throw new Error(`Unknown spotId "${spotId}" in data/test-spots.json.`);
          }
          const comp = geodata.compareGroundTruthEntry(
            spot,
            mask,
            entry,
            engine.evaluateDay,
            engine.sunPosition,
          );

          const entries = loadGroundTruthEntries();
          entries.push(entry);
          saveGroundTruthEntries(entries);

          const calMsg = comp.lightMeterCalibration
            ? ` (τ_beam ≈ ${comp.lightMeterCalibration.tauBeamEst.toFixed(3)}, ${comp.lightMeterCalibration.method})`
            : '';
          const html = await getPageHtml(`Logged observation for ${spotId} on ${date}${calMsg}.`);
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        })().catch((err) => {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Invalid submission: ${err instanceof Error ? err.message : String(err)}`);
        });
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(
      `Localhost Ground-Truth Validator listening at http://127.0.0.1:${port}/ (Ctrl+C to stop)`,
    );
  });
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'report';
  if (cmd === 'report') await runReport();
  else if (cmd === 'log') await runLog();
  else if (cmd === 'serve') await runServe();
  else {
    throw new Error(`Unknown command "${cmd}". Expected "report", "log", or "serve".`);
  }
}

main().catch((err: unknown) => {
  console.error('validateGroundTruth failed:', err);
  process.exitCode = 1;
});
