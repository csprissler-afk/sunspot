import type { Spot } from '../../contracts/types.ts';
import { sunPosition } from '../engine/index.ts';
import type { EngineSunLocator } from './groundTruth.ts';
import type {
  AzimuthHorizonBin,
  CanopyHeightSummary,
  HorizonPlotOptions,
  SunHorizonPlotSeries,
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

  // Legend row
  const legY = height - 40;
  lines.push(
    `<line x1="${padL}" y1="${legY}" x2="${padL + 28}" y2="${legY}" stroke="#D55E00" stroke-width="3" stroke-dasharray="8 4" />`,
    `<text x="${padL + 34}" y="${legY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="#000000">Combined DSM (100 m 1m + 2 km 2m, dashed)</text>`,
    `<rect x="${padL + 335}" y="${legY - 7}" width="18" height="14" fill="url(#uncertHatch)" stroke="#000000" stroke-width="1" />`,
    `<text x="${padL + 358}" y="${legY + 4}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="#000000">±2 m spot + 1 m pixel band</text>`,
  );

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
