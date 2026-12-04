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
  readSurfaceClip,
  saveGroundTruthEntries,
  saveUpdatedTestSpots,
  type LoadedSpot,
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
}> {
  const geodata = await import('../../src/geodata/index.ts');
  const loadedSpots = loadTestSpots();
  const spotsById = new Map<string, Spot>();
  const masksBySpotId = new Map<string, HorizonMask>();
  const spotLabels = new Map<string, string>();
  const clips = tryLoadClips();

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

  return { loadedSpots, spotsById, masksBySpotId, spotLabels, clips };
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

type InteractiveMapPayload = {
  available: boolean;
  spanM: number;
  halfSpanM: number;
  cells: Array<{ eastM: number; northM: number; chmM: number | null }>;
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

async function buildInteractiveMapPayload(
  loadedSpots: readonly LoadedSpot[],
  clips: ClipBundle | null,
  centerLat: number,
  centerLon: number,
): Promise<InteractiveMapPayload> {
  if (!clips) {
    return { available: false, spanM: 40, halfSpanM: 20, cells: [], spots: [] };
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

  return { available: true, spanM, halfSpanM, cells, spots };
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
    // North arrow & 10 m scale bar
    baseGroup.appendChild(el('text', { x: padL + mapPx - 14, y: padT + 16, 'font-size': 12, 'font-weight': 700, fill: '#000', stroke: '#fff', 'stroke-width': 3, 'paint-order': 'stroke' }, 'N ↑'));
    baseGroup.appendChild(el('rect', { x: padL + 8, y: padT + mapPx - 14, width: 10 * pxPerM, height: 5, fill: '#000', stroke: '#fff', 'stroke-width': 1 }));
    baseGroup.appendChild(el('text', { x: padL + 8, y: padT + mapPx - 18, 'font-size': 10, 'font-weight': 700, fill: '#000', stroke: '#fff', 'stroke-width': 3, 'paint-order': 'stroke' }, '10 m'));
    svg.appendChild(baseGroup);

    const overlayGroup = el('g');
    svg.appendChild(overlayGroup);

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

    renderOverlays();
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
      mapCenterLat,
      mapCenterLon,
    );
    return renderLocalHtmlPage(spotOptions, comps, mapPayload, message);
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

    if (req.method === 'POST' && (req.url === '/log' || req.url === '/spots')) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        (async () => {
          const params = new URLSearchParams(body);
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
