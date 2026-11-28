import type { DayResult } from '@contracts/types';

export type SunIrradianceChartProps = {
  day: DayResult;
  tzLabel: string;
};

type SeriesPoint = {
  t: string;
  minOfDay: number;
  wM2: number;
  lit: boolean | null;
};

type BandRun = {
  startMin: number;
  endMin: number;
  lit: boolean | null;
};

function parseHHMMToMinutes(t: string): number {
  const [hh, mm] = t.split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return 0;
  return hh! * 60 + mm!;
}

function buildBands(points: readonly SeriesPoint[]): BandRun[] {
  // Only shade daytime bands where sun strength > 0 or lit is true/null
  const daytime = points.filter((p) => p.wM2 > 1 || p.lit === true || p.lit === null);
  if (daytime.length === 0) return [];

  const runs: BandRun[] = [];
  let cur: BandRun = {
    startMin: daytime[0]!.minOfDay,
    endMin: daytime[0]!.minOfDay + 5,
    lit: daytime[0]!.lit,
  };

  for (let i = 1; i < daytime.length; i++) {
    const p = daytime[i]!;
    if (p.lit === cur.lit && p.minOfDay - cur.endMin <= 10) {
      cur.endMin = p.minOfDay + 5;
    } else {
      runs.push(cur);
      cur = {
        startMin: p.minOfDay,
        endMin: p.minOfDay + 5,
        lit: p.lit,
      };
    }
  }
  runs.push(cur);
  return runs;
}

/**
 * Accessible Okabe–Ito SVG irradiance chart (`W/m²` vs local clock time).
 * Uses `>= 2 px` strokes plus distinct `<pattern>` fills and text labels so
 * sunlit, shaded, and uncertain intervals remain distinguishable in 100% greyscale.
 */
export function SunIrradianceChart({ day, tzLabel }: SunIrradianceChartProps) {
  const points: SeriesPoint[] = day.series.map((s) => ({
    t: s.t,
    minOfDay: parseHHMMToMinutes(s.t),
    wM2: s.wM2,
    lit: s.lit,
  }));

  const W = 560;
  const H = 220;
  const padL = 48;
  const padR = 16;
  const padT = 26;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const activePoints = points.filter((p) => p.wM2 > 0 || p.lit === true || p.lit === null);
  const minX =
    activePoints.length > 0
      ? Math.max(0, Math.floor(activePoints[0]!.minOfDay / 60) * 60 - 30)
      : 5 * 60;
  const maxX =
    activePoints.length > 0
      ? Math.min(24 * 60, Math.ceil(activePoints[activePoints.length - 1]!.minOfDay / 60) * 60 + 30)
      : 21 * 60;
  const xSpan = Math.max(120, maxX - minX);

  const rawMaxY = points.reduce((m, p) => (p.wM2 > m ? p.wM2 : m), 200);
  const maxY = Math.ceil(rawMaxY / 200) * 200;

  const toX = (minOfDay: number) =>
    padL + ((minOfDay - minX) / xSpan) * plotW;
  const toY = (wM2: number) =>
    padT + plotH - (Math.max(0, Math.min(maxY, wM2)) / maxY) * plotH;

  const bands = buildBands(points);

  // Split curve into solid (known) vs dashed (uncertain lit === null) segments
  const curveSegments: Array<{ d: string; uncertain: boolean }> = [];
  const visiblePoints = points.filter(
    (p) => p.minOfDay >= minX && p.minOfDay <= maxX,
  );
  if (visiblePoints.length > 1) {
    let segUncertain = visiblePoints[0]!.lit === null;
    let d = `M ${toX(visiblePoints[0]!.minOfDay).toFixed(1)} ${toY(visiblePoints[0]!.wM2).toFixed(1)}`;
    for (let i = 1; i < visiblePoints.length; i++) {
      const p = visiblePoints[i]!;
      const pUnc = p.lit === null;
      const x = toX(p.minOfDay).toFixed(1);
      const y = toY(p.wM2).toFixed(1);
      if (pUnc !== segUncertain) {
        d += ` L ${x} ${y}`;
        curveSegments.push({ d, uncertain: segUncertain });
        segUncertain = pUnc;
        d = `M ${x} ${y}`;
      } else {
        d += ` L ${x} ${y}`;
      }
    }
    curveSegments.push({ d, uncertain: segUncertain });
  }

  const xTicks: number[] = [];
  const firstTickHr = Math.ceil(minX / 120) * 2;
  for (let hr = firstTickHr; hr * 60 <= maxX; hr += 2) {
    xTicks.push(hr * 60);
  }
  const yTicks = [0, Math.round(maxY / 2), maxY];

  return (
    <div className="analysis-chart-wrap">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        role="img"
        aria-label={`Sunlight strength across ${day.date} in ${tzLabel}, peaking at ${Math.round(day.peakWM2)} watts per square meter`}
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
          const bw = Math.max(2, x2 - x1);
          const fillPat =
            band.lit === true
              ? 'url(#sunspot-pat-sun)'
              : band.lit === false
                ? 'url(#sunspot-pat-shade)'
                : 'url(#sunspot-pat-uncertain)';
          const topColor =
            band.lit === true
              ? '#E69F00'
              : band.lit === false
                ? '#0072B2'
                : '#56B4E9';
          const bandText =
            band.lit === true ? '☀ Sun' : band.lit === false ? 'Shade' : '? Unsure';

          return (
            <g key={`band-${idx}`}>
              <rect
                x={x1}
                y={padT}
                width={bw}
                height={plotH}
                fill={fillPat}
                data-band-kind={band.lit === true ? 'sun' : band.lit === false ? 'shade' : 'uncertain'}
              />
              <line
                x1={x1}
                y1={padT + 2}
                x2={x2}
                y2={padT + 2}
                stroke={topColor}
                strokeWidth="4"
              />
              {bw >= 48 && (
                <text
                  x={x1 + bw / 2}
                  y={padT - 7}
                  textAnchor="middle"
                  fontSize="11"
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
                x={padL - 6}
                y={yy + 4}
                textAnchor="end"
                fontSize="11"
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
          const hh = String(Math.floor(xm / 60)).padStart(2, '0');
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
                y={padT + plotH + 18}
                textAnchor="middle"
                fontSize="11"
                fontWeight="600"
                fill="#000000"
              >
                {`${hh}:00`}
              </text>
            </g>
          );
        })}

        {/* Main light curve >= 2 px */}
        {curveSegments.map((seg, i) => (
          <path
            key={`seg-${i}`}
            d={seg.d}
            fill="none"
            stroke="#000000"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={seg.uncertain ? '6 4' : undefined}
          />
        ))}

        {/* Axis captions (zero jargon) */}
        <text
          x={padL}
          y={13}
          fontSize="11"
          fontWeight="700"
          fill="#000000"
        >
          W/m²
        </text>
        <text
          x={W - padR}
          y={H - 4}
          textAnchor="end"
          fontSize="11"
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
        <span className="analysis-legend-item">
          <svg width="20" height="14" aria-hidden="true">
            <rect width="20" height="14" fill="url(#sunspot-pat-uncertain)" stroke="#000000" strokeWidth="1.5" />
          </svg>
          <span>? Uncertain (dashed line)</span>
        </span>
      </div>
    </div>
  );
}
