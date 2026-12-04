import type { DayResult } from '@contracts/types';

export type SunIrradianceChartProps = {
  day: DayResult;
  dayMin?: DayResult;
  dayMax?: DayResult;
  daySeriesFiltered?: readonly boolean[];
  tzLabel: string;
};

type BandKind = 'lit' | 'shaded' | 'filtered' | 'uncertain';

type SeriesPoint = {
  t: string;
  minOfDay: number;
  wM2: number;
  highWM2: number;
  lowWM2: number;
  lit: boolean | null;
  bandKind: BandKind;
  isDaytime: boolean;
};

type BandRun = {
  startMin: number;
  endMin: number;
  kind: BandKind;
};

type CurveSegment = {
  d: string;
  lit: boolean;
};

type FilteredCurveSegment = {
  d: string;
  kind: 'filtered-high' | 'filtered-low';
};

function parseHHMMToMinutes(t: string): number {
  const [hh, mm] = t.split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return 0;
  return hh! * 60 + mm!;
}

function formatHourTick12Plain(minOfDay: number): string {
  const hr = ((Math.round(minOfDay / 60) % 24) + 24) % 24;
  if (hr === 0) return '12 am';
  if (hr < 12) return `${hr} am`;
  if (hr === 12) return '12 pm';
  return `${hr - 12} pm`;
}

function buildBands(points: readonly SeriesPoint[]): BandRun[] {
  const daytime = points.filter((p) => p.isDaytime);
  if (daytime.length === 0) return [];

  const runs: BandRun[] = [];
  let cur: BandRun = {
    startMin: daytime[0]!.minOfDay,
    endMin: daytime[0]!.minOfDay + 5,
    kind: daytime[0]!.bandKind,
  };

  for (let i = 1; i < daytime.length; i++) {
    const p = daytime[i]!;
    if (p.bandKind === cur.kind && p.minOfDay <= cur.endMin + 1) {
      cur.endMin = p.minOfDay + 5;
    } else {
      runs.push(cur);
      cur = {
        startMin: p.minOfDay,
        endMin: p.minOfDay + 5,
        kind: p.bandKind,
      };
    }
  }
  runs.push(cur);
  return runs;
}

/**
 * Accessible Okabe–Ito SVG irradiance chart (`W/m²` vs local clock time).
 * Plots the curve ONLY where `lit === true` or `lit === false`; `lit === null`
 * intervals show the hatched uncertain band alone with ZERO curve segments.
 * Under leaf-off vegetation (`filtered`), draws both evergreen (`filtered-low`, dashed)
 * and leafless (`filtered-high`, solid) curves across a distinct `Filtered` band.
 */
export function SunIrradianceChart({
  day,
  dayMin,
  dayMax,
  daySeriesFiltered,
  tzLabel,
}: SunIrradianceChartProps) {
  const points: SeriesPoint[] = day.series.map((s, i) => {
    const highWM2 = dayMax?.series[i]?.wM2 ?? s.wM2;
    const lowWM2 = dayMin?.series[i]?.wM2 ?? s.wM2;
    const isFiltered = s.lit === false && Boolean(daySeriesFiltered?.[i]);
    const bandKind: BandKind =
      s.lit === true
        ? 'lit'
        : s.lit === null
          ? 'uncertain'
          : isFiltered
            ? 'filtered'
            : 'shaded';
    const plotWM2 =
      bandKind === 'lit' || bandKind === 'filtered'
        ? highWM2
        : bandKind === 'shaded'
          ? s.wM2
          : 0;
    const isDaytime =
      s.lit === true || s.lit === null || isFiltered || s.wM2 > 0 || highWM2 > 0;
    return {
      t: s.t,
      minOfDay: parseHHMMToMinutes(s.t),
      wM2: plotWM2,
      highWM2,
      lowWM2,
      lit: s.lit,
      bandKind,
      isDaytime,
    };
  });

  const W = 340;
  const H = 230;
  const padL = 44;
  const padR = 14;
  const padT = 30;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const activePoints = points.filter((p) => p.isDaytime);
  const minX =
    activePoints.length > 0
      ? Math.max(0, Math.floor(activePoints[0]!.minOfDay / 60) * 60 - 30)
      : 5 * 60;
  const maxX =
    activePoints.length > 0
      ? Math.min(24 * 60, Math.ceil(activePoints[activePoints.length - 1]!.minOfDay / 60) * 60 + 30)
      : 21 * 60;
  const xSpan = Math.max(120, maxX - minX);

  const plottedKnown = activePoints.filter((p) => p.bandKind !== 'uncertain');
  const rawMaxY =
    plottedKnown.length > 0
      ? plottedKnown.reduce((m, p) => Math.max(m, p.wM2, p.highWM2, p.lowWM2), 200)
      : 1000;
  const maxY = Math.ceil(rawMaxY / 200) * 200;

  const toX = (minOfDay: number) =>
    padL + ((minOfDay - minX) / xSpan) * plotW;
  const toY = (wM2: number) =>
    padT + plotH - (Math.max(0, Math.min(maxY, wM2)) / maxY) * plotH;

  const bands = buildBands(points);

  const buildPathD = (run: readonly SeriesPoint[], pickY: (pt: SeriesPoint) => number): string => {
    if (run.length === 1) {
      const only = run[0]!;
      const x1 = toX(only.minOfDay).toFixed(1);
      const x2 = toX(only.minOfDay + 3).toFixed(1);
      const y = toY(pickY(only)).toFixed(1);
      return `M ${x1} ${y} L ${x2} ${y}`;
    }
    return run
      .map((pt, idx) => {
        const cmd = idx === 0 ? 'M' : 'L';
        return `${cmd} ${toX(pt.minOfDay).toFixed(1)} ${toY(pickY(pt)).toFixed(1)}`;
      })
      .join(' ');
  };

  // Split curve strictly across known ('lit' | 'shaded') vs 'filtered' vs 'uncertain';
  // break completely whenever bandKind === 'uncertain' or !isDaytime.
  const curveSegments: CurveSegment[] = [];
  const filteredSegments: FilteredCurveSegment[] = [];
  const visiblePoints = points.filter(
    (p) => p.minOfDay >= minX && p.minOfDay <= maxX,
  );
  let activeLit: boolean | null = null;
  let activeRun: SeriesPoint[] = [];
  let filteredRun: SeriesPoint[] = [];

  const flushRun = () => {
    if (activeLit === null || activeRun.length === 0) {
      activeRun = [];
      activeLit = null;
      return;
    }
    curveSegments.push({ d: buildPathD(activeRun, (pt) => pt.wM2), lit: activeLit });
    activeRun = [];
    activeLit = null;
  };

  const flushFilteredRun = () => {
    if (filteredRun.length === 0) return;
    filteredSegments.push({
      d: buildPathD(filteredRun, (pt) => pt.highWM2),
      kind: 'filtered-high',
    });
    filteredSegments.push({
      d: buildPathD(filteredRun, (pt) => pt.lowWM2),
      kind: 'filtered-low',
    });
    filteredRun = [];
  };

  for (const p of visiblePoints) {
    if (!p.isDaytime || p.bandKind === 'uncertain') {
      flushRun();
      flushFilteredRun();
      continue;
    }
    if (p.bandKind === 'filtered') {
      flushRun();
      filteredRun.push(p);
      continue;
    }
    flushFilteredRun();
    const isLit = p.bandKind === 'lit';
    if (activeLit === null || activeLit === isLit) {
      activeLit = isLit;
      activeRun.push(p);
    } else {
      flushRun();
      activeLit = isLit;
      activeRun.push(p);
    }
  }
  flushRun();
  flushFilteredRun();

  const stepHr = xSpan <= 10 * 60 ? 2 : xSpan <= 14 * 60 ? 3 : 4;
  const xTicks: number[] = [];
  const firstTickHr = Math.ceil(minX / (stepHr * 60)) * stepHr;
  for (let hr = firstTickHr; hr * 60 <= maxX; hr += stepHr) {
    xTicks.push(hr * 60);
  }
  const yTicks = [0, Math.round(maxY / 2), maxY];

  const hasUncertain = bands.some((b) => b.kind === 'uncertain');
  const hasFiltered = bands.some((b) => b.kind === 'filtered');
  const hasAnyCurve = curveSegments.length > 0 || filteredSegments.length > 0;
  const svgAriaLabel = !hasAnyCurve
    ? `Sun availability across ${day.date} in ${tzLabel}: needs more photos before sunlight strength can be plotted.`
    : hasFiltered
      ? hasUncertain
        ? `Sunlight strength across ${day.date} in ${tzLabel} for confirmed sun, shade, and light through bare branches (between evergreen and leafless).`
        : `Sunlight strength across ${day.date} in ${tzLabel}, with light through bare branches: between evergreen and leafless, peaking at ${Math.round((dayMax ?? day).peakWM2)} watts per square meter.`
      : hasUncertain
        ? `Sunlight strength across ${day.date} in ${tzLabel} for confirmed sun and shade periods.`
        : `Sunlight strength across ${day.date} in ${tzLabel}, peaking at ${Math.round((dayMax ?? day).peakWM2)} watts per square meter.`;

  return (
    <div className="analysis-chart-wrap">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        role="img"
        aria-label={svgAriaLabel}
        style={{ display: 'block', height: 'auto' }}
      >
        <defs>
          {/* 45-deg diagonal stripe pattern for direct sun (readable in greyscale) */}
          <pattern
            id="sunspot-pat-sun"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width="8" height="8" fill="#E69F00" fillOpacity="0.28" />
            <line x1="0" y1="0" x2="0" y2="8" stroke="#664400" strokeWidth="2" />
          </pattern>

          {/* Horizontal dotted/line pattern for shade (readable in greyscale) */}
          <pattern
            id="sunspot-pat-shade"
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
          >
            <rect width="8" height="8" fill="#0072B2" fillOpacity="0.16" />
            <line x1="0" y1="4" x2="8" y2="4" stroke="#003E63" strokeWidth="1.2" strokeDasharray="2 2" />
          </pattern>

          {/* -45-deg diagonal dashed crosshatch pattern for filtered bare-branch light */}
          <pattern
            id="sunspot-pat-filtered"
            width="10"
            height="10"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(-45)"
          >
            <rect width="10" height="10" fill="#009E73" fillOpacity="0.18" />
            <line x1="0" y1="0" x2="0" y2="10" stroke="#004D38" strokeWidth="1.6" strokeDasharray="3 2" />
            <line x1="0" y1="5" x2="10" y2="5" stroke="#004D38" strokeWidth="1.2" strokeDasharray="2 3" />
          </pattern>

          {/* Vertical dashed stripe pattern for uncertain mask interval */}
          <pattern
            id="sunspot-pat-uncertain"
            width="10"
            height="10"
            patternUnits="userSpaceOnUse"
          >
            <rect width="10" height="10" fill="#56B4E9" fillOpacity="0.22" />
            <line x1="5" y1="0" x2="5" y2="10" stroke="#000000" strokeWidth="1.2" strokeDasharray="3 3" />
          </pattern>
        </defs>

        {/* Background bands with pattern + top bar + label */}
        {bands.map((band, idx) => {
          const x1 = Math.max(padL, toX(band.startMin));
          const x2 = Math.min(W - padR, toX(band.endMin));
          const bw = Math.max(0.5, x2 - x1);
          const fillPat =
            band.kind === 'lit'
              ? 'url(#sunspot-pat-sun)'
              : band.kind === 'shaded'
                ? 'url(#sunspot-pat-shade)'
                : band.kind === 'filtered'
                  ? 'url(#sunspot-pat-filtered)'
                  : 'url(#sunspot-pat-uncertain)';
          const topColor =
            band.kind === 'lit'
              ? '#E69F00'
              : band.kind === 'shaded'
                ? '#0072B2'
                : band.kind === 'filtered'
                  ? '#009E73'
                  : '#56B4E9';
          const bandText =
            band.kind === 'lit'
              ? '☀ Sun'
              : band.kind === 'shaded'
                ? 'Shade'
                : band.kind === 'filtered'
                  ? '◐ Filtered'
                  : '? Unsure';

          return (
            <g key={`band-${idx}`}>
              <rect
                x={x1}
                y={padT}
                width={bw}
                height={plotH}
                fill={fillPat}
                data-band-kind={band.kind}
                data-x-start={x1.toFixed(1)}
                data-x-end={(x1 + bw).toFixed(1)}
              />
              <line
                x1={x1}
                y1={padT + 2}
                x2={x2}
                y2={padT + 2}
                stroke={topColor}
                strokeWidth="4"
              />
              {bw >= 62 && (
                <text
                  x={x1 + bw / 2}
                  y={padT - 8}
                  textAnchor="middle"
                  fontSize="15"
                  fontWeight="700"
                  fill="#000000"
                >
                  {bandText}
                </text>
              )}
            </g>
          );
        })}

        {/* Grid lines */}
        {yTicks.map((yt) => {
          const yy = toY(yt);
          return (
            <g key={`yt-${yt}`}>
              <line
                x1={padL}
                y1={yy}
                x2={W - padR}
                y2={yy}
                stroke="#CCCCCC"
                strokeWidth="1"
              />
              <text
                x={padL - 5}
                y={yy + 5}
                textAnchor="end"
                fontSize="15"
                fontWeight="600"
                fill="#000000"
              >
                {yt}
              </text>
            </g>
          );
        })}

        {/* Axes >= 2 px */}
        <line
          x1={padL}
          y1={padT}
          x2={padL}
          y2={padT + plotH}
          stroke="#000000"
          strokeWidth="2"
        />
        <line
          x1={padL}
          y1={padT + plotH}
          x2={W - padR}
          y2={padT + plotH}
          stroke="#000000"
          strokeWidth="2"
        />

        {/* X axis ticks */}
        {xTicks.map((xm) => {
          const xx = toX(xm);
          const anchor =
            xx - padL < 18 ? 'start' : W - padR - xx < 18 ? 'end' : 'middle';
          return (
            <g key={`xt-${xm}`}>
              <line
                x1={xx}
                y1={padT + plotH}
                x2={xx}
                y2={padT + plotH + 5}
                stroke="#000000"
                strokeWidth="2"
              />
              <text
                x={xx}
                y={padT + plotH + 20}
                textAnchor={anchor}
                fontSize="15"
                fontWeight="600"
                fill="#000000"
              >
                {formatHourTick12Plain(xm)}
              </text>
            </g>
          );
        })}

        {/* Main light curve ONLY where lit === true or lit === false (zero paths in uncertain bands) */}
        {curveSegments.map((seg, i) => (
          <path
            key={`seg-${i}`}
            d={seg.d}
            fill="none"
            stroke="#000000"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            data-segment-lit={String(seg.lit)}
          />
        ))}

        {/* Filtered bare-branch range curves: deciduous high (solid 2.5px) & evergreen low (dashed 2px) */}
        {filteredSegments.map((seg, i) => (
          <path
            key={`fseg-${i}`}
            d={seg.d}
            fill="none"
            stroke="#000000"
            strokeWidth={seg.kind === 'filtered-high' ? '2.5' : '2'}
            strokeDasharray={seg.kind === 'filtered-low' ? '6 4' : undefined}
            strokeLinecap="round"
            strokeLinejoin="round"
            data-segment-kind={seg.kind}
          />
        ))}

        {/* Axis captions (zero jargon) */}
        <text
          x={padL - 4}
          y={15}
          textAnchor="end"
          fontSize="15"
          fontWeight="700"
          fill="#000000"
        >
          W/m²
        </text>
        <text
          x={W - padR}
          y={H - 5}
          textAnchor="end"
          fontSize="15"
          fontWeight="600"
          fill="#000000"
        >
          {`Local time (${tzLabel})`}
        </text>
      </svg>

      {/* Greyscale-friendly pattern legend */}
      <div className="analysis-chart-legend" aria-label="Chart key">
        <span className="analysis-legend-item">
          <svg width="20" height="14" aria-hidden="true">
            <rect width="20" height="14" fill="url(#sunspot-pat-sun)" stroke="#000000" strokeWidth="1.5" />
          </svg>
          <span>☀ Direct sun</span>
        </span>
        <span className="analysis-legend-item">
          <svg width="20" height="14" aria-hidden="true">
            <rect width="20" height="14" fill="url(#sunspot-pat-shade)" stroke="#000000" strokeWidth="1.5" />
          </svg>
          <span>☁ Shade</span>
        </span>
        {hasFiltered && (
          <span className="analysis-legend-item">
            <svg width="20" height="14" aria-hidden="true">
              <rect width="20" height="14" fill="url(#sunspot-pat-filtered)" stroke="#000000" strokeWidth="1.5" />
            </svg>
            <span>◐ Filtered (bare branches)</span>
          </span>
        )}
        <span className="analysis-legend-item">
          <svg width="20" height="14" aria-hidden="true">
            <rect width="20" height="14" fill="url(#sunspot-pat-uncertain)" stroke="#000000" strokeWidth="1.5" />
          </svg>
          <span>? Uncertain (needs photo — no curve)</span>
        </span>
      </div>
      {hasFiltered && (
        <p className="analysis-chart-caption">
          Dashed line: evergreen trees · Solid line: leafless trees (light through bare branches: between evergreen and leafless).
        </p>
      )}
    </div>
  );
}
