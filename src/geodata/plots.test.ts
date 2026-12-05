import { describe, expect, it } from 'vitest';
import type { Spot } from '../../contracts/types.ts';
import { enuToLatLon } from './crs.ts';
import {
  buildSunPathSeries,
  renderCanopyHistogramSvg,
  renderCanopyMapSvg,
  renderCanopyOverviewSvg,
  renderHorizonMaskSvg,
} from './plots.ts';
import type {
  AzimuthHorizonBin,
  BareAllYearZone,
  BuildingFootprint,
  CanopyHeightSummary,
  SurfaceGrid,
} from './types.ts';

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
        occluder: isForest ? 'vegetation' : 'terrain',
        dsmRoughnessM: isForest ? 1.1 : null,
        diagnosticRoughnessOccluder: isForest ? 'vegetation' : 'terrain',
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

    // Highlight 'bare_all_year' (standing dead trees) spans distinctly on horizon plot
    const deadBins = bins.map((b) =>
      b.azDeg >= 150 && b.azDeg <= 210
        ? { ...b, occluder: 'bare_all_year' as const }
        : b,
    );
    const deadHorizonSvg = renderHorizonMaskSvg('Middle strip', deadBins, { sunPaths });
    expect(deadHorizonSvg).toContain('bare all year');
    expect(deadHorizonSvg).toContain('Bare all year (dead trees)');
    expect(deadHorizonSvg).toContain('#E69F00');
    expect(deadHorizonSvg).not.toContain('44.0084');
    expect(deadHorizonSvg).not.toContain('-77.1406');
  });

  it('renders 40x40 m canopy-height map SVG with 5 m GPS rings, snap indicators, and zero leaked coordinates', () => {
    const anchorLat = 44.051234;
    const anchorLon = -77.081234;
    const size = 61; // -30..+30 m
    const dtmData = new Float32Array(size * size).fill(80);
    const dsmData = new Float32Array(size * size);

    for (let r = 0; r < size; r++) {
      const n = 30 - r;
      for (let c = 0; c < size; c++) {
        // E-W corridor |n| <= 2.5 has 0.4 m canopy; N/S forest has 16 m canopy
        dsmData[r * size + c] = Math.abs(n) <= 2.5 ? 80.4 : 96;
      }
    }

    const dsm: SurfaceGrid = {
      width: size,
      height: size,
      cellSizeM: 1,
      originXM: -30,
      originYM: 30,
      anchorLat,
      anchorLon,
      crs: 'local-enu',
      data: dsmData,
    };
    const dtm: SurfaceGrid = { ...dsm, data: dtmData };

    const llN = enuToLatLon(0, 2, anchorLat, anchorLon);
    const llS = enuToLatLon(0, -2, anchorLat, anchorLon);
    const llM = enuToLatLon(0, 4, anchorLat, anchorLon); // inside 16 m trees, 4 m north of corridor
    const spots = [
      { id: 'north-edge', label: 'North edge', lat: llN.latDeg, lon: llN.lonDeg, tz: 'America/Toronto', heightAboveGroundM: 0 },
      { id: 'south-edge', label: 'South edge', lat: llS.latDeg, lon: llS.lonDeg, tz: 'America/Toronto', heightAboveGroundM: 0 },
      { id: 'middle', label: 'Middle', lat: llM.latDeg, lon: llM.lonDeg, tz: 'America/Toronto', heightAboveGroundM: 0 },
    ];

    const svg = renderCanopyMapSvg(dsm, dtm, spots);
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('#F7FBFD');
    expect(svg).toContain('#D55E00');
    expect(svg).toContain('N ↑');
    expect(svg).toContain('10 m');
    expect(svg).toContain('±5 m GPS uncertainty');
    expect(svg).toContain('marker-end="url(#snapArrow)"');
    expect(svg).toContain('north-edge');
    expect(svg).toContain('south-edge');
    expect(svg).toContain('middle');
    expect(svg).not.toContain('44.0512');
    expect(svg).not.toContain('-77.0812');

    // Verify optional buildingFootprints (+1 m buffer) render in relative ENU metres with zero raw lat/lon
    const bldgCorners: Array<[number, number]> = [
      [8, 6],
      [16, 6],
      [16, 14],
      [8, 14],
      [8, 6],
    ];
    const bldgRing = bldgCorners.map(([e, n]) => {
      const p = enuToLatLon(e, n, anchorLat, anchorLon);
      return { lat: p.latDeg, lon: p.lonDeg };
    });
    const bldg: BuildingFootprint = {
      id: 'bldg-test-1',
      source: 'synthetic',
      rings: [bldgRing],
    };
    const deadZoneCorners: Array<[number, number]> = [
      [-14, -14],
      [-6, -14],
      [-6, -6],
      [-14, -6],
      [-14, -14],
    ];
    const deadZone: BareAllYearZone = {
      id: 'dead-ash-sw',
      label: 'SW Dead Ash',
      ring: deadZoneCorners.map(([e, n]) => {
        const p = enuToLatLon(e, n, anchorLat, anchorLon);
        return { lat: p.latDeg, lon: p.lonDeg };
      }),
    };
    const svgWithBldgsAndDead = renderCanopyOverviewSvg(dsm, dtm, spots, {
      buildingFootprints: [bldg],
      buildingBufferM: 1.0,
      bareAllYearZones: [deadZone],
    });
    expect(svgWithBldgsAndDead.startsWith('<svg')).toBe(true);
    expect(svgWithBldgsAndDead.endsWith('</svg>')).toBe(true);
    expect(svgWithBldgsAndDead).toContain('clip-path="url(#canopyMapClip)"');
    expect(svgWithBldgsAndDead).toContain('Building (+1 m buf)');
    expect(svgWithBldgsAndDead).toContain('SW Dead Ash');
    expect(svgWithBldgsAndDead).toContain('Dead trees (bare all year)');
    expect(svgWithBldgsAndDead).toContain('stroke="#E69F00"');
    expect(svgWithBldgsAndDead).not.toContain('44.05');
    expect(svgWithBldgsAndDead).not.toContain('-77.08');
  });
});
