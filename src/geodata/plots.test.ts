import { describe, expect, it } from 'vitest';
import type { Spot } from '../../contracts/types.ts';
import {
  buildSunPathSeries,
  renderCanopyHistogramSvg,
  renderHorizonMaskSvg,
} from './plots.ts';
import type { AzimuthHorizonBin, CanopyHeightSummary } from './types.ts';

describe('plots (Okabe-Ito & greyscale-accessible SVGs)', () => {
  it('renders canopy histogram SVG with non-color patterns and zero leaked coordinates', () => {
    const summary: CanopyHeightSummary = {
      radiusM: 100,
      sampleCount: 100,
      minM: 0,
      medianM: 8.5,
      p90M: 19.2,
      maxM: 24.1,
      meanM: 9.4,
      woodyFractionPct: 62,
      nearSpotCanopyM: 0.4,
      negativeAnomalyCount: 0,
      bins: [
        { label: '0–0.5 m (ground / low)', minM: 0, maxM: 0.5, count: 30, fraction: 0.3 },
        { label: '0.5–2 m (shrub / garden)', minM: 0.5, maxM: 2, count: 10, fraction: 0.1 },
        { label: '2–5 m (sapling / hedge)', minM: 2, maxM: 5, count: 10, fraction: 0.1 },
        { label: '5–10 m (understory)', minM: 5, maxM: 10, count: 15, fraction: 0.15 },
        { label: '10–15 m (mid canopy)', minM: 10, maxM: 15, count: 15, fraction: 0.15 },
        { label: '15–20 m (mature canopy)', minM: 15, maxM: 20, count: 15, fraction: 0.15 },
        { label: '20–25 m (tall canopy)', minM: 20, maxM: 25, count: 5, fraction: 0.05 },
        { label: '25+ m (emergent)', minM: 25, maxM: null, count: 0, fraction: 0 },
      ],
    };

    const svg = renderCanopyHistogramSvg('North edge', summary);
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('#009E73');
    expect(svg).toContain('#0072B2');
    expect(svg).toContain('url(#woodyHatch)');
    expect(svg).toContain('url(#lowDots)');
    expect(svg).toContain('North edge');
    expect(svg).not.toContain('44.0084');
    expect(svg).not.toContain('-77.1406');
  });

  it('renders horizon mask SVG overlaying terrain-only vs combined DSM with sun paths', () => {
    const spot: Spot = {
      id: 'middle',
      lat: 44.0084,
      lon: -77.1406,
      elevM: 80,
      tz: 'America/Toronto',
      heightAboveGroundM: 0,
    };

    const bins: AzimuthHorizonBin[] = Array.from({ length: 360 }, (_, az) => {
      const isForest = az <= 30 || az >= 330 || (az >= 150 && az <= 210);
      const comb = isForest ? 32 : 3;
      return {
        azDeg: az,
        dsmLocalElDeg: isForest ? 32 : 0,
        combinedElDeg: comb,
        terrainElDeg: 2.5,
        terrainRawElDeg: 2.5,
        loDeg: Math.max(0, comb - 3),
        hiDeg: Math.min(90, comb + 3),
        terrainLoDeg: 2.3,
        terrainHiDeg: 2.7,
        dominantZone: isForest ? 'dsm-100m' : 'dsm-2km',
        obstacleDistM: isForest ? 25 : 1500,
        obstacleHeightAboveSpotM: isForest ? 15 : 65,
      };
    });

    const sunPaths = buildSunPathSeries(spot, [
      { label: 'Jun 21', date: '2026-06-21' },
      { label: 'Dec 21', date: '2026-12-21' },
    ]);
    const svg = renderHorizonMaskSvg('Middle strip', bins, { sunPaths });

    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('#0072B2');
    expect(svg).toContain('#D55E00');
    expect(svg).toContain('#E69F00');
    expect(svg).toContain('stroke-dasharray');
    expect(svg).toContain('Terrain only (DTM ≤2 km, solid)');
    expect(svg).toContain('Combined DSM (100 m 1m + 2 km 2m, dashed)');
    expect(svg).not.toContain('44.0084');
    expect(svg).not.toContain('-77.1406');
  });
});
