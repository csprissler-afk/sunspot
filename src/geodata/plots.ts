import type { Spot } from '../../contracts/types.ts';
import { sunPosition } from '../engine/index.ts';
import { latLonToEnu } from './crs.ts';
import type { EngineSunLocator } from './groundTruth.ts';
import { findNearestLowCanopySpot, sampleSurfaceAtEnuOffset } from './raymarch.ts';
import type {
  AzimuthHorizonBin,
  BareAllYearZone,
  BuildingFootprint,
  CanopyHeightSummary,
  CanopyMapOptions,
  CanopyMapSpotInput,
  HorizonPlotOptions,
  LowCanopySnapResult,
  SunHorizonPlotSeries,
  SurfaceGrid,
} from './types.ts';

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * Generates an accessible Okabe-Ito SVG bar chart of `DSM - DTM` canopy heights
 * within `summary.radiusM` (typically 100 m) of an anonymized spot label.
 */
export function renderCanopyHistogramSvg(
  spotLabel: string,
  summary: CanopyHeightSummary,
): string {
  const width = 760;
  const height = 430;
  const padL = 70;
  const padR = 28;
  const padT = 68;
  const padB = 96;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxPct = Math.max(
    10,
    ...summary.bins.map((b) => Math.ceil((b.fraction * 100) / 10) * 10),
  );
  const barCount = Math.max(1, summary.bins.length);
  const stepW = plotW / barCount;
  const barW = Math.max(18, stepW * 0.72);

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Canopy height histogram within ${summary.radiusM} m for ${escapeXml(spotLabel)}">`,
    '<defs>',
    '<pattern id="woodyHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">',
    '<rect width="8" height="8" fill="#009E73" fill-opacity="0.32" />',
    '<line x1="0" y1="0" x2="0" y2="8" stroke="#000000" stroke-width="1.5" stroke-opacity="0.45" />',
    '</pattern>',
    '<pattern id="lowDots" width="8" height="8" patternUnits="userSpaceOnUse">',
    '<rect width="8" height="8" fill="#56B4E9" fill-opacity="0.30" />',
    '<circle cx="4" cy="4" r="1.4" fill="#0072B2" fill-opacity="0.6" />',
    '</pattern>',
    '</defs>',
    `<rect width="${width}" height="${height}" fill="#FFFFFF" />`,
    `<text x="${padL}" y="28" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="#000000">Canopy Height (DSM − DTM) within ${summary.radiusM} m — ${escapeXml(spotLabel)}</text>`,
    `<text x="${padL}" y="48" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="#000000">Samples: ${summary.sampleCount} | Median: ${summary.medianM.toFixed(1)} m | P90: ${summary.p90M.toFixed(1)} m | Max: ${summary.maxM.toFixed(1)} m | Woody (≥1.5 m): ${summary.woodyFractionPct.toFixed(0)}%</text>`,
  ];

  // Y gridlines
  const yTicks = 5;
  for (let i = 0; i <= yTicks; i++) {
    const pct = (maxPct * i) / yTicks;
    const y = padT + plotH - (pct / maxPct) * plotH;
    lines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="#000000" stroke-opacity="0.16" stroke-width="1" />`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${pct.toFixed(0)}%</text>`,
    );
  }

  // Axes
  lines.push(
    `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#000000" stroke-width="2" />`,
    `<line x1="${padL}" y1="${padT + plotH}" x2="${padL + plotW}" y2="${padT + plotH}" stroke="#000000" stroke-width="2" />`,
  );

  // Bars
  summary.bins.forEach((b, idx) => {
    const pct = b.fraction * 100;
    const barH = (pct / maxPct) * plotH;
    const x = padL + idx * stepW + (stepW - barW) / 2;
    const y = padT + plotH - barH;
    const isWoody = b.minM >= 2;
    const fillUrl = isWoody ? 'url(#woodyHatch)' : 'url(#lowDots)';
    const strokeCol = isWoody ? '#009E73' : '#0072B2';
    const shortLabel = b.label.split(' ')[0] ?? b.label;

    lines.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, barH).toFixed(1)}" fill="${fillUrl}" stroke="#000000" stroke-width="2" />`,
      `<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(x + barW).toFixed(1)}" y2="${y.toFixed(1)}" stroke="${strokeCol}" stroke-width="3" />`,
      `<text x="${(x + barW / 2).toFixed(1)}" y="${Math.max(padT + 12, y - 6).toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">${pct.toFixed(1)}%</text>`,
      `<text x="${(x + barW / 2).toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${escapeXml(shortLabel)}</text>`,
      `<text x="${(x + barW / 2).toFixed(1)}" y="${padT + plotH + 34}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10" fill="#000000">(${b.count})</text>`,
    );
  });

  // Legend
  const legY = height - 22;
  lines.push(
    `<rect x="${padL}" y="${legY - 11}" width="14" height="12" fill="url(#lowDots)" stroke="#000000" stroke-width="1.5" />`,
    `<text x="${padL + 20}" y="${legY}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Low cover (&lt; 2 m, dotted)</text>`,
    `<rect x="${padL + 200}" y="${legY - 11}" width="14" height="12" fill="url(#woodyHatch)" stroke="#000000" stroke-width="1.5" />`,
    `<text x="${padL + 220}" y="${legY}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Woody canopy (≥ 2 m, hatched) | Near-spot ≤2 m max: ${summary.nearSpotCanopyM.toFixed(1)} m</text>`,
    '</svg>',
  );

  return lines.join('\n');
}

/** Computes clear-sky solar trajectories (`azDeg`, `elDeg`) for horizon plot overlays. */
export function buildSunPathSeries(
  spot: Spot,
  dates: readonly { label: string; date: string }[],
  locateSun: EngineSunLocator = sunPosition,
): SunHorizonPlotSeries[] {
  return dates.map(({ label, date }) => {
    const points: { azDeg: number; elDeg: number }[] = [];
    const baseMs = Date.parse(`${date}T04:00:00Z`);
    for (let m = 0; m <= 24 * 60; m += 10) {
      const pos = locateSun(
        new Date(baseMs + m * 60_000).toISOString(),
        spot.lat,
        spot.lon,
        spot.elevM ?? 0,
      );
      if (pos.elDegApparent >= 0) {
        points.push({ azDeg: pos.azDeg, elDeg: pos.elDegApparent });
      }
    }
    points.sort((a, b) => a.azDeg - b.azDeg);
    return { label, points };
  });
}

/**
 * Generates an accessible Okabe-Ito SVG horizon mask plot (`0°–359°` azimuth vs `0°–90°` elevation)
 * overlaying the DTM-only terrain horizon against the combined 1 m (100 m) + 2 m (2 km) DSM horizon
 * and `[lo, hi]` uncertainty ribbon, readable in both color and 100% greyscale.
 */
export function renderHorizonMaskSvg(
  spotLabel: string,
  bins: readonly AzimuthHorizonBin[],
  options: HorizonPlotOptions = {},
): string {
  const width = options.width ?? 880;
  const height = options.height ?? 480;
  const padL = 62;
  const padR = 28;
  const padT = 74;
  const padB = 96;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const showTerrainOnly = options.showTerrainOnly ?? true;

  const xForAz = (az: number) => padL + (az / 360) * plotW;
  const yForEl = (el: number) => padT + plotH - (Math.max(0, Math.min(90, el)) / 90) * plotH;

  const sorted = [...bins].sort((a, b) => a.azDeg - b.azDeg);

  // Build uncertainty polygon [lo .. hi]
  const upperPts = sorted.map((b) => `${xForAz(b.azDeg).toFixed(1)},${yForEl(b.hiDeg).toFixed(1)}`);
  const lowerPts = [...sorted]
    .reverse()
    .map((b) => `${xForAz(b.azDeg).toFixed(1)},${yForEl(b.loDeg).toFixed(1)}`);
  const bandPolygon = [...upperPts, ...lowerPts].join(' ');

  const combinedPath = sorted
    .map(
      (b, idx) =>
        `${idx === 0 ? 'M' : 'L'}${xForAz(b.azDeg).toFixed(1)},${yForEl(b.combinedElDeg).toFixed(1)}`,
    )
    .join(' ');

  const terrainPath = sorted
    .map(
      (b, idx) =>
        `${idx === 0 ? 'M' : 'L'}${xForAz(b.azDeg).toFixed(1)},${yForEl(b.terrainElDeg).toFixed(1)}`,
    )
    .join(' ');

  const subtitle =
    options.subtitle ??
    'Combined 1 m DSM (≤100 m) + 2 m mosaic DSM (100 m–2 km) vs bare-earth DTM (≤2 km) | leaf: unknown';

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Horizon mask plot for ${escapeXml(spotLabel)}">`,
    '<defs>',
    '<pattern id="uncertHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">',
    '<rect width="8" height="8" fill="#E69F00" fill-opacity="0.22" />',
    '<line x1="0" y1="0" x2="0" y2="8" stroke="#D55E00" stroke-width="1.5" stroke-opacity="0.55" />',
    '</pattern>',
    '</defs>',
    `<rect width="${width}" height="${height}" fill="#FFFFFF" />`,
    `<text x="${padL}" y="28" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="#000000">Horizon Mask (0°–359°) — ${escapeXml(spotLabel)}</text>`,
    `<text x="${padL}" y="48" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="#000000">${escapeXml(subtitle)}</text>`,
  ];

  // Grid & axes
  for (let el = 0; el <= 90; el += 15) {
    const y = yForEl(el);
    lines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + plotW}" y2="${y.toFixed(1)}" stroke="#000000" stroke-opacity="0.16" stroke-width="1" />`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${el}°</text>`,
    );
  }

  const azMarkers: Array<{ az: number; label: string }> = [
    { az: 0, label: 'N 0°' },
    { az: 45, label: 'NE 45°' },
    { az: 90, label: 'E 90°' },
    { az: 135, label: 'SE 135°' },
    { az: 180, label: 'S 180°' },
    { az: 225, label: 'SW 225°' },
    { az: 270, label: 'W 270°' },
    { az: 315, label: 'NW 315°' },
    { az: 360, label: 'N 360°' },
  ];
  for (const m of azMarkers) {
    const x = xForAz(m.az);
    lines.push(
      `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="#000000" stroke-opacity="0.16" stroke-width="1" />`,
      `<text x="${x.toFixed(1)}" y="${padT + plotH + 18}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${m.label}</text>`,
    );
  }

  // Axis borders
  lines.push(
    `<rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="#000000" stroke-width="2" />`,
  );

  // Uncertainty ribbon
  if (sorted.length > 1) {
    lines.push(
      `<polygon points="${bandPolygon}" fill="url(#uncertHatch)" stroke="none" />`,
    );
  }

  // Optional solar path overlays
  if (options.sunPaths) {
    options.sunPaths.forEach((series, idx) => {
      if (series.points.length < 2) return;
      const dash = idx === 0 ? '2 3' : idx === 1 ? '6 3 2 3' : '1 4';
      const pathStr = series.points
        .map(
          (p, pIdx) =>
            `${pIdx === 0 ? 'M' : 'L'}${xForAz(p.azDeg).toFixed(1)},${yForEl(p.elDeg).toFixed(1)}`,
        )
        .join(' ');
      const peakPt = series.points.reduce((best, p) => (p.elDeg > best.elDeg ? p : best), series.points[0]!);
      lines.push(
        `<path d="${pathStr}" fill="none" stroke="#000000" stroke-width="3" stroke-dasharray="${dash}" stroke-opacity="0.35" />`,
        `<path d="${pathStr}" fill="none" stroke="#E69F00" stroke-width="2" stroke-dasharray="${dash}" />`,
        `<text x="${xForAz(peakPt.azDeg).toFixed(1)}" y="${Math.max(padT + 14, yForEl(peakPt.elDeg) - 6).toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">${escapeXml(series.label)}</text>`,
      );
    });
  }

  // Terrain-only DTM curve
  if (showTerrainOnly && sorted.length > 1) {
    lines.push(
      `<path d="${terrainPath}" fill="none" stroke="#0072B2" stroke-width="2.5" />`,
    );
  }

  // Combined DSM curve
  if (sorted.length > 1) {
    lines.push(
      `<path d="${combinedPath}" fill="none" stroke="#000000" stroke-width="3.5" stroke-dasharray="8 4" />`,
      `<path d="${combinedPath}" fill="none" stroke="#D55E00" stroke-width="2.2" stroke-dasharray="8 4" />`,
    );
  }

  // Highlight `'bare_all_year'` (standing dead trees) spans distinctly above terrain floor
  const bareSegments: AzimuthHorizonBin[][] = [];
  let curSeg: AzimuthHorizonBin[] = [];
  for (const b of sorted) {
    if (b.occluder === 'bare_all_year') {
      if (curSeg.length > 0 && b.azDeg !== curSeg[curSeg.length - 1]!.azDeg + 1) {
        bareSegments.push(curSeg);
        curSeg = [];
      }
      curSeg.push(b);
    } else if (curSeg.length > 0) {
      bareSegments.push(curSeg);
      curSeg = [];
    }
  }
  if (curSeg.length > 0) bareSegments.push(curSeg);

  for (const seg of bareSegments) {
    const first = seg[0]!;
    const last = seg[seg.length - 1]!;
    if (seg.length === 1) {
      const x = xForAz(first.azDeg);
      lines.push(
        `<line x1="${x.toFixed(1)}" y1="${yForEl(first.terrainElDeg).toFixed(1)}" x2="${x.toFixed(1)}" y2="${yForEl(first.combinedElDeg).toFixed(1)}" stroke="#E69F00" stroke-width="3.5" stroke-dasharray="3 2" />`,
      );
      continue;
    }
    const topPts = seg.map(
      (b) => `${xForAz(b.azDeg).toFixed(1)},${yForEl(b.combinedElDeg).toFixed(1)}`,
    );
    const botPts = [...seg]
      .reverse()
      .map((b) => `${xForAz(b.azDeg).toFixed(1)},${yForEl(b.terrainElDeg).toFixed(1)}`);
    lines.push(
      `<polygon points="${[...topPts, ...botPts].join(' ')}" fill="#E69F00" fill-opacity="0.24" stroke="none" />`,
    );
    const segPath = seg
      .map(
        (b, idx) =>
          `${idx === 0 ? 'M' : 'L'}${xForAz(b.azDeg).toFixed(1)},${yForEl(b.combinedElDeg).toFixed(1)}`,
      )
      .join(' ');
    lines.push(
      `<path d="${segPath}" fill="none" stroke="#000000" stroke-width="4" stroke-dasharray="4 3" />`,
      `<path d="${segPath}" fill="none" stroke="#E69F00" stroke-width="2.6" stroke-dasharray="4 3" />`,
    );
    const mid = seg[Math.floor(seg.length / 2)]!;
    const lx = Math.max(padL + 42, Math.min(padL + plotW - 42, xForAz(mid.azDeg)));
    const ly = Math.max(padT + 14, yForEl(Math.max(first.combinedElDeg, last.combinedElDeg, mid.combinedElDeg)) - 6);
    lines.push(
      `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10.5" font-weight="700" stroke="#FFFFFF" stroke-width="3.5" paint-order="stroke" fill="#000000">bare all year</text>`,
    );
  }

  // Legend row
  const legY = height - 40;
  lines.push(
    `<line x1="${padL}" y1="${legY}" x2="${padL + 28}" y2="${legY}" stroke="#D55E00" stroke-width="3" stroke-dasharray="8 4" />`,
    `<text x="${padL + 34}" y="${legY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">Combined DSM (100 m 1m + 2 km 2m, dashed)</text>`,
    `<rect x="${padL + 335}" y="${legY - 7}" width="18" height="14" fill="url(#uncertHatch)" stroke="#000000" stroke-width="1" />`,
    `<text x="${padL + 358}" y="${legY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">±2 m spot + 1 m pixel band</text>`,
  );
  if (bareSegments.length > 0) {
    lines.push(
      `<line x1="${padL + 538}" y1="${legY}" x2="${padL + 566}" y2="${legY}" stroke="#E69F00" stroke-width="3.2" stroke-dasharray="4 3" />`,
      `<text x="${padL + 572}" y="${legY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">Bare all year (dead trees)</text>`,
    );
  }

  const legY2 = height - 18;
  if (showTerrainOnly) {
    lines.push(
      `<line x1="${padL}" y1="${legY2}" x2="${padL + 28}" y2="${legY2}" stroke="#0072B2" stroke-width="2.5" />`,
      `<text x="${padL + 34}" y="${legY2 + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Terrain only (DTM ≤2 km, solid)</text>`,
    );
  }
  if (options.sunPaths && options.sunPaths.length > 0) {
    lines.push(
      `<line x1="${padL + 335}" y1="${legY2}" x2="${padL + 363}" y2="${legY2}" stroke="#E69F00" stroke-width="2.5" stroke-dasharray="2 3" />`,
      `<text x="${padL + 369}" y="${legY2 + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Clear-sky sun paths (dotted)</text>`,
    );
  }

  lines.push('</svg>');
  return lines.join('\n');
}

export type CanopyMapBucket = {
  label: string;
  minM: number;
  maxM: number | null;
  fill: string;
  stroke: string;
  textFill: string;
};

/** Okabe-Ito & monotonic greyscale-luminance palette from bright open corridor to tall canopy. */
export const CANOPY_MAP_BUCKETS: readonly CanopyMapBucket[] = [
  { label: '< 1.5 m (corridor)', minM: 0, maxM: 1.5, fill: '#F7FBFD', stroke: '#56B4E9', textFill: '#000000' },
  { label: '1.5–5 m', minM: 1.5, maxM: 5, fill: '#56B4E9', stroke: '#0072B2', textFill: '#000000' },
  { label: '5–10 m', minM: 5, maxM: 10, fill: '#E69F00', stroke: '#7A5200', textFill: '#000000' },
  { label: '10–15 m', minM: 10, maxM: 15, fill: '#009E73', stroke: '#005A40', textFill: '#FFFFFF' },
  { label: '15–22 m', minM: 15, maxM: 22, fill: '#D55E00', stroke: '#702E00', textFill: '#FFFFFF' },
  { label: '≥ 22 m', minM: 22, maxM: null, fill: '#003B5C', stroke: '#000000', textFill: '#FFFFFF' },
];

export type CanopyPatchSpotInfo = {
  id: string;
  label: string;
  relEastM: number;
  relNorthM: number;
  canopyAtSpotM: number;
  snap: LowCanopySnapResult;
};

export type CanopyPatchFootprint = {
  id: string;
  source: BuildingFootprint['source'];
  label: string;
  ringsEnu: Array<Array<{ eastM: number; northM: number }>>;
  centroidEastM: number;
  centroidNorthM: number;
};

export type CanopyPatchBareZone = {
  id: string;
  label: string;
  ringEnu: Array<{ eastM: number; northM: number }>;
  centroidEastM: number;
  centroidNorthM: number;
};

export type CanopyPatchData = {
  spanM: number;
  halfSpanM: number;
  cellSizeM: number;
  /** Row 0 = northmost (`+halfSpanM - 0.5`), Col 0 = westmost (`-halfSpanM + 0.5`). */
  cells: Array<{ eastM: number; northM: number; chmM: number | null }>;
  spots: CanopyPatchSpotInfo[];
  footprints: CanopyPatchFootprint[];
  bareAllYearZonesEnu: CanopyPatchBareZone[];
};

function classifyCanopyBucket(chmM: number | null): CanopyMapBucket | null {
  if (chmM === null) return null;
  for (const b of CANOPY_MAP_BUCKETS) {
    if (chmM >= b.minM && (b.maxM === null || chmM < b.maxM)) {
      return b;
    }
  }
  return CANOPY_MAP_BUCKETS[CANOPY_MAP_BUCKETS.length - 1]!;
}

/**
 * Extracts an anonymized `spanM × spanM` (default `40×40 m`) `1 m` canopy height
 * (`DSM - DTM`) patch centered on the centroid of `spots` (no raw coordinates returned).
 */
export function extractCanopyPatch(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  spots: readonly CanopyMapSpotInput[],
  options: {
    spanM?: number;
    maxSnapSearchM?: number;
    maxCanopyM?: number;
    buildingFootprints?: readonly BuildingFootprint[];
    buildingBufferM?: number;
    bareAllYearZones?: readonly BareAllYearZone[];
  } = {},
): CanopyPatchData {
  if (spots.length === 0) {
    throw new Error('extractCanopyPatch requires at least one spot.');
  }
  const spanM = Math.max(10, Math.round(options.spanM ?? 40));
  const halfSpanM = spanM / 2;
  const maxSearchM = options.maxSnapSearchM ?? 6;
  const maxCanopyM = options.maxCanopyM ?? 1.5;

  const centerLat = spots.reduce((s, p) => s + p.lat, 0) / spots.length;
  const centerLon = spots.reduce((s, p) => s + p.lon, 0) / spots.length;

  const centerSpot: Spot = {
    id: 'centroid',
    lat: centerLat,
    lon: centerLon,
    tz: spots[0]!.tz,
    heightAboveGroundM: 0,
  };
  const dsmCenterAnchor = {
    spotEastM: latLonToEnu(centerLat, centerLon, dsm.anchorLat, dsm.anchorLon).eastM,
    spotNorthM: latLonToEnu(centerLat, centerLon, dsm.anchorLat, dsm.anchorLon).northM,
  };
  const dtmCenterAnchor = {
    spotEastM: latLonToEnu(centerLat, centerLon, dtm.anchorLat, dtm.anchorLon).eastM,
    spotNorthM: latLonToEnu(centerLat, centerLon, dtm.anchorLat, dtm.anchorLon).northM,
  };

  const cells: Array<{ eastM: number; northM: number; chmM: number | null }> = [];
  for (let r = 0; r < spanM; r++) {
    const northM = halfSpanM - 0.5 - r;
    for (let c = 0; c < spanM; c++) {
      const eastM = -halfSpanM + 0.5 + c;
      const zS = sampleSurfaceAtEnuOffset(dsm, dsmCenterAnchor, eastM, northM);
      const zT = sampleSurfaceAtEnuOffset(dtm, dtmCenterAnchor, eastM, northM);
      const chmM =
        zS !== null && zT !== null ? Number(Math.max(0, zS - zT).toFixed(2)) : null;
      cells.push({ eastM, northM, chmM });
    }
  }

  const spotInfos: CanopyPatchSpotInfo[] = spots.map((sp) => {
    const enu = latLonToEnu(sp.lat, sp.lon, centerSpot.lat, centerSpot.lon);
    const snap = findNearestLowCanopySpot(sp, dsm, dtm, {
      maxSearchM,
      maxCanopyM,
    });
    return {
      id: sp.id,
      label: sp.label ?? sp.id,
      relEastM: Number(enu.eastM.toFixed(2)),
      relNorthM: Number(enu.northM.toFixed(2)),
      canopyAtSpotM: snap.canopyBeforeM,
      snap,
    };
  });

  const footprints: CanopyPatchFootprint[] = [];
  const rawFootprints = options.buildingFootprints ?? [];
  const bufMarginM = Math.max(0, options.buildingBufferM ?? 1.0);
  const clipExtentM = halfSpanM + bufMarginM + 1;

  for (let idx = 0; idx < rawFootprints.length; idx++) {
    const fp = rawFootprints[idx]!;
    if (!fp.rings || fp.rings.length === 0) continue;
    let minE = Infinity;
    let maxE = -Infinity;
    let minN = Infinity;
    let maxN = -Infinity;
    let sumE = 0;
    let sumN = 0;
    let outerCount = 0;

    const ringsEnu = fp.rings.map((ring, rIdx) =>
      ring.map((pt) => {
        const enu = latLonToEnu(pt.lat, pt.lon, centerLat, centerLon);
        const eastM = Number(enu.eastM.toFixed(2));
        const northM = Number(enu.northM.toFixed(2));
        if (rIdx === 0) {
          if (eastM < minE) minE = eastM;
          if (eastM > maxE) maxE = eastM;
          if (northM < minN) minN = northM;
          if (northM > maxN) maxN = northM;
          sumE += eastM;
          sumN += northM;
          outerCount++;
        }
        return { eastM, northM };
      }),
    );

    if (
      outerCount < 3 ||
      maxE < -clipExtentM ||
      minE > clipExtentM ||
      maxN < -clipExtentM ||
      minN > clipExtentM
    ) {
      continue;
    }

    const shortId = fp.id.length <= 18 ? fp.id : `Bldg ${footprints.length + 1}`;
    footprints.push({
      id: fp.id,
      source: fp.source,
      label: shortId,
      ringsEnu,
      centroidEastM: Number((sumE / outerCount).toFixed(2)),
      centroidNorthM: Number((sumN / outerCount).toFixed(2)),
    });
  }

  const bareAllYearZonesEnu: CanopyPatchBareZone[] = [];
  for (const z of options.bareAllYearZones ?? []) {
    if (!z.ring || z.ring.length < 3) continue;
    let minE = Infinity;
    let maxE = -Infinity;
    let minN = Infinity;
    let maxN = -Infinity;
    let sumE = 0;
    let sumN = 0;
    const ringEnu = z.ring.map((pt) => {
      const enu = latLonToEnu(pt.lat, pt.lon, centerLat, centerLon);
      const eastM = Number(enu.eastM.toFixed(2));
      const northM = Number(enu.northM.toFixed(2));
      if (eastM < minE) minE = eastM;
      if (eastM > maxE) maxE = eastM;
      if (northM < minN) minN = northM;
      if (northM > maxN) maxN = northM;
      sumE += eastM;
      sumN += northM;
      return { eastM, northM };
    });
    if (maxE < -clipExtentM || minE > clipExtentM || maxN < -clipExtentM || minN > clipExtentM) {
      continue;
    }
    bareAllYearZonesEnu.push({
      id: z.id,
      label: z.label?.trim() || `Dead trees ${bareAllYearZonesEnu.length + 1}`,
      ringEnu,
      centroidEastM: Number((sumE / ringEnu.length).toFixed(2)),
      centroidNorthM: Number((sumN / ringEnu.length).toFixed(2)),
    });
  }

  return {
    spanM,
    halfSpanM,
    cellSizeM: 1,
    cells,
    spots: spotInfos,
    footprints,
    bareAllYearZonesEnu,
  };
}

/**
 * Renders a crisp `40×40 m` (`1 m` cells) `DSM − DTM` canopy-height map SVG centered on
 * the centroid of `spots`, using an Okabe-Ito + greyscale-ordered scale, 5 m GPS rings,
 * nearest low-corridor snap indicators, scale bar, and north arrow (`N ↑`).
 * Contains ZERO raw latitude/longitude coordinates.
 */
export function renderCanopyMapSvg(
  dsm: SurfaceGrid,
  dtm: SurfaceGrid,
  spots: readonly CanopyMapSpotInput[],
  options: CanopyMapOptions = {},
): string {
  const buildingBufferM = Math.max(0, options.buildingBufferM ?? 1.0);
  const patch = extractCanopyPatch(dsm, dtm, spots, {
    spanM: options.spanM ?? 40,
    maxSnapSearchM: options.maxSnapSearchM ?? 6,
    maxCanopyM: options.maxCanopyM ?? 1.5,
    buildingFootprints: options.buildingFootprints,
    buildingBufferM,
    bareAllYearZones: options.bareAllYearZones,
  });

  const width = options.width ?? 820;
  const height = options.height ?? 740;
  const mapSizePx = 520;
  const padL = 70;
  const padT = 74;
  const pxPerM = mapSizePx / patch.spanM;
  const gpsRingRadiusM = options.gpsRingRadiusM ?? 5;

  const toX = (eastM: number) => padL + (eastM + patch.halfSpanM) * pxPerM;
  const toY = (northM: number) => padT + (patch.halfSpanM - northM) * pxPerM;

  const title =
    options.title ??
    `1 m Canopy Height Map (DSM − DTM, ${patch.spanM}×${patch.spanM} m around strip centroid)`;

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(title)}">`,
    '<defs>',
    '<marker id="snapArrow" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">',
    '<path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#000000" />',
    '</marker>',
    `<clipPath id="canopyMapClip"><rect x="${padL}" y="${padT}" width="${mapSizePx}" height="${mapSizePx}" /></clipPath>`,
    '</defs>',
    `<rect width="${width}" height="${height}" fill="#FFFFFF" />`,
    `<text x="${padL}" y="28" font-family="system-ui, -apple-system, sans-serif" font-size="16" font-weight="700" fill="#000000">${escapeXml(title)}</text>`,
    `<text x="${padL}" y="48" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="#000000">Bright cells (&lt; 1.5 m) highlight the open corridor; dashed rings show ±${gpsRingRadiusM} m phone GPS error.</text>`,
  ];

  // Grid cells
  for (const cell of patch.cells) {
    const bucket = classifyCanopyBucket(cell.chmM);
    const x = toX(cell.eastM - 0.5);
    const y = toY(cell.northM + 0.5);
    const fill = bucket ? bucket.fill : '#E5E7EB';
    const stroke = bucket ? bucket.stroke : '#9CA3AF';
    const chmText = cell.chmM !== null ? `${cell.chmM.toFixed(2)} m` : 'nodata';
    lines.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${pxPerM.toFixed(1)}" height="${pxPerM.toFixed(1)}" fill="${fill}" stroke="${stroke}" stroke-width="0.6" stroke-opacity="0.55"><title>(${cell.eastM.toFixed(1)} m E, ${cell.northM.toFixed(1)} m N): ${chmText}</title></rect>`,
    );
  }

  // Relative metre grid axes (every 10 m)
  for (let m = -patch.halfSpanM; m <= patch.halfSpanM; m += 10) {
    const x = toX(m);
    const y = toY(m);
    lines.push(
      `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + mapSizePx}" stroke="#000000" stroke-opacity="0.22" stroke-width="1" />`,
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${padL + mapSizePx}" y2="${y.toFixed(1)}" stroke="#000000" stroke-opacity="0.22" stroke-width="1" />`,
      `<text x="${x.toFixed(1)}" y="${padT + mapSizePx + 18}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${m > 0 ? `+${m}` : m} m</text>`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${m > 0 ? `+${m}` : m} m</text>`,
    );
  }

  lines.push(
    `<rect x="${padL}" y="${padT}" width="${mapSizePx}" height="${mapSizePx}" fill="none" stroke="#000000" stroke-width="2" />`,
    `<text x="${padL + mapSizePx / 2}" y="${padT + mapSizePx + 38}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="600" fill="#000000">East offset from strip centroid (m)</text>`,
  );

  // Buffered building footprints (in relative ENU metres, clipped inside the map box)
  if (patch.footprints.length > 0) {
    lines.push('<g clip-path="url(#canopyMapClip)">');
    const bufStrokePx = Math.max(0, 2 * buildingBufferM * pxPerM);
    for (const fp of patch.footprints) {
      const pathStr = fp.ringsEnu
        .filter((ring) => ring.length >= 3)
        .map(
          (ring) =>
            `${ring.map((pt, i) => `${i === 0 ? 'M' : 'L'}${toX(pt.eastM).toFixed(1)},${toY(pt.northM).toFixed(1)}`).join(' ')} Z`,
        )
        .join(' ');
      if (!pathStr) continue;
      if (bufStrokePx > 0) {
        lines.push(
          `<path d="${pathStr}" fill="none" stroke="#D55E00" stroke-width="${bufStrokePx.toFixed(1)}" stroke-linejoin="round" stroke-opacity="0.22" />`,
        );
      }
      lines.push(
        `<path d="${pathStr}" fill="#000000" fill-opacity="0.14" stroke="#000000" stroke-width="2" fill-rule="evenodd"><title>${escapeXml(fp.label)} (${escapeXml(fp.source)})</title></path>`,
      );
      const lx = Math.max(padL + 24, Math.min(padL + mapSizePx - 24, toX(fp.centroidEastM)));
      const ly = Math.max(padT + 14, Math.min(padT + mapSizePx - 10, toY(fp.centroidNorthM)));
      lines.push(
        `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10.5" font-weight="700" stroke="#FFFFFF" stroke-width="3.5" paint-order="stroke" fill="#000000">${escapeXml(fp.label)}</text>`,
      );
    }
    lines.push('</g>');
  }

  // Tagged standing dead-tree zones (bare all year, relative ENU metres, clipped inside map box)
  if (patch.bareAllYearZonesEnu.length > 0) {
    lines.push('<g clip-path="url(#canopyMapClip)">');
    for (const z of patch.bareAllYearZonesEnu) {
      if (z.ringEnu.length < 3) continue;
      const ptsStr = z.ringEnu
        .map((pt) => `${toX(pt.eastM).toFixed(1)},${toY(pt.northM).toFixed(1)}`)
        .join(' ');
      lines.push(
        `<polygon points="${ptsStr}" fill="#E69F00" fill-opacity="0.18" stroke="#000000" stroke-width="3.2" stroke-dasharray="6 3" />`,
        `<polygon points="${ptsStr}" fill="none" stroke="#E69F00" stroke-width="2.2" stroke-dasharray="6 3"><title>${escapeXml(z.label)} (bare all year)</title></polygon>`,
      );
      const lx = Math.max(padL + 28, Math.min(padL + mapSizePx - 28, toX(z.centroidEastM)));
      const ly = Math.max(padT + 14, Math.min(padT + mapSizePx - 10, toY(z.centroidNorthM)));
      lines.push(
        `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10.5" font-weight="700" stroke="#FFFFFF" stroke-width="3.5" paint-order="stroke" fill="#000000">${escapeXml(z.label)}</text>`,
      );
    }
    lines.push('</g>');
  }

  // Spot markers, 5 m GPS uncertainty rings, and low-corridor snap indicators
  patch.spots.forEach((sp, idx) => {
    const sx = toX(sp.relEastM);
    const sy = toY(sp.relNorthM);
    const ringR = gpsRingRadiusM * pxPerM;

    // 5 m GPS uncertainty ring
    lines.push(
      `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${ringR.toFixed(1)}" fill="none" stroke="#FFFFFF" stroke-width="3.5" stroke-opacity="0.75" stroke-dasharray="6 4" />`,
      `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${ringR.toFixed(1)}" fill="none" stroke="#000000" stroke-width="1.8" stroke-dasharray="6 4" />`,
    );

    // Snap arrow to nearest low-canopy corridor cell when shifted > 0.25 m
    if (sp.snap.found && sp.snap.shiftM > 0.25) {
      const tx = toX(sp.relEastM + sp.snap.snappedEastM);
      const ty = toY(sp.relNorthM + sp.snap.snappedNorthM);
      lines.push(
        `<line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="#FFFFFF" stroke-width="3.5" />`,
        `<line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${tx.toFixed(1)}" y2="${ty.toFixed(1)}" stroke="#000000" stroke-width="2" marker-end="url(#snapArrow)" />`,
        `<polygon points="${tx.toFixed(1)},${(ty - 6).toFixed(1)} ${(tx + 6).toFixed(1)},${(ty + 5).toFixed(1)} ${(tx - 6).toFixed(1)},${(ty + 5).toFixed(1)}" fill="#009E73" stroke="#000000" stroke-width="1.5" />`,
      );
    }

    // Spot marker
    const labelDy = idx === 0 ? -14 : idx === 1 ? 20 : -14;
    const shortTag = `${sp.id} (${sp.canopyAtSpotM.toFixed(1)} m)`;
    lines.push(
      `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="7" fill="#E69F00" stroke="#000000" stroke-width="2.2" />`,
      `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="2.2" fill="#000000" />`,
      `<text x="${sx.toFixed(1)}" y="${(sy + labelDy).toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11.5" font-weight="700" stroke="#FFFFFF" stroke-width="4" paint-order="stroke" fill="#000000">${escapeXml(shortTag)}</text>`,
    );
  });

  // Right-side legend, North arrow, and Scale bar
  const panelX = padL + mapSizePx + 22;
  let curY = padT + 14;

  // North arrow
  lines.push(
    `<g transform="translate(${panelX + 24}, ${curY + 26})">`,
    '<circle cx="0" cy="0" r="20" fill="#FFFFFF" stroke="#000000" stroke-width="2" />',
    '<path d="M 0 -13 L 5 6 L 0 2 L -5 6 Z" fill="#000000" />',
    '<text x="0" y="-17" dy="-7" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="700" fill="#000000">N ↑</text>',
    '</g>',
  );

  // Scale bar (10 m)
  const scale10Px = 10 * pxPerM;
  const scale5Px = 5 * pxPerM;
  const sbX = panelX + 64;
  const sbY = curY + 28;
  lines.push(
    `<text x="${sbX}" y="${sbY - 10}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">Scale (true metres)</text>`,
    `<rect x="${sbX}" y="${sbY}" width="${scale5Px.toFixed(1)}" height="7" fill="#000000" stroke="#000000" stroke-width="1" />`,
    `<rect x="${(sbX + scale5Px).toFixed(1)}" y="${sbY}" width="${scale5Px.toFixed(1)}" height="7" fill="#FFFFFF" stroke="#000000" stroke-width="1" />`,
    `<text x="${sbX}" y="${sbY + 20}" font-family="system-ui, -apple-system, sans-serif" font-size="10" fill="#000000">0</text>`,
    `<text x="${(sbX + scale5Px).toFixed(1)}" y="${sbY + 20}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10" fill="#000000">5</text>`,
    `<text x="${(sbX + scale10Px).toFixed(1)}" y="${sbY + 20}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="10" fill="#000000">10 m</text>`,
  );

  curY += 86;
  lines.push(
    `<text x="${panelX}" y="${curY}" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="700" fill="#000000">Canopy Height (DSM − DTM)</text>`,
  );
  curY += 14;

  for (const b of CANOPY_MAP_BUCKETS) {
    lines.push(
      `<rect x="${panelX}" y="${curY}" width="18" height="14" fill="${b.fill}" stroke="${b.stroke}" stroke-width="1.5" />`,
      `<text x="${panelX + 26}" y="${curY + 11}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">${escapeXml(b.label)}</text>`,
    );
    curY += 22;
  }

  curY += 12;
  lines.push(
    `<text x="${panelX}" y="${curY}" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="700" fill="#000000">Spots &amp; Corridor Clearance</text>`,
  );
  curY += 18;
  for (const sp of patch.spots) {
    const snapText =
      sp.snap.found && sp.snap.shiftM > 0.25
        ? `snap ${sp.snap.shiftM.toFixed(1)} m ${sp.snap.directionCompass}`
        : sp.snap.found
          ? 'in corridor'
          : 'no gap ≤6 m';
    lines.push(
      `<text x="${panelX}" y="${curY}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">${escapeXml(sp.id)}: ${sp.canopyAtSpotM.toFixed(2)} m</text>`,
      `<text x="${panelX}" y="${curY + 14}" font-family="system-ui, -apple-system, sans-serif" font-size="10.5" fill="#000000">${sp.snap.lowCellsWithin5m} low cells ≤5 m · ${escapeXml(snapText)}</text>`,
    );
    curY += 34;
  }

  // Bottom marker legend
  const botY = padT + mapSizePx + 66;
  lines.push(
    `<circle cx="${padL + 8}" cy="${botY}" r="6" fill="#E69F00" stroke="#000000" stroke-width="2" />`,
    `<text x="${padL + 20}" y="${botY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Test spot (GPS)</text>`,
    `<circle cx="${padL + 135}" cy="${botY}" r="7" fill="none" stroke="#000000" stroke-width="1.6" stroke-dasharray="4 3" />`,
    `<text x="${padL + 149}" y="${botY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">±${gpsRingRadiusM} m GPS uncertainty</text>`,
    `<polygon points="${padL + 305},${botY - 5} ${padL + 311},${botY + 5} ${padL + 299},${botY + 5}" fill="#009E73" stroke="#000000" stroke-width="1.4" />`,
    `<text x="${padL + 318}" y="${botY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Nearest low-canopy corridor target (&lt; 1.5 m)</text>`,
  );
  if (patch.footprints.length > 0) {
    lines.push(
      `<rect x="${padL + 565}" y="${botY - 6}" width="14" height="12" fill="#000000" fill-opacity="0.14" stroke="#000000" stroke-width="1.6" />`,
      `<text x="${padL + 585}" y="${botY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Building (+${buildingBufferM.toFixed(0)} m buf)</text>`,
    );
  }
  if (patch.bareAllYearZonesEnu.length > 0) {
    const botY2 = botY + 22;
    lines.push(
      `<rect x="${padL + 2}" y="${botY2 - 6}" width="16" height="12" fill="#E69F00" fill-opacity="0.18" stroke="#E69F00" stroke-width="2" stroke-dasharray="4 2" />`,
      `<text x="${padL + 24}" y="${botY2 + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">Dead trees (bare all year)</text>`,
    );
  }

  lines.push('</svg>');
  return lines.join('\n');
}

/** Alias for `renderCanopyMapSvg` (40×40 m overview canopy map with footprints and dead-tree zones). */
export const renderCanopyOverviewSvg = renderCanopyMapSvg;
