import { describe, expect, it } from 'vitest';
import {
  EPSG3979_CONE_N,
  enuToEpsg3979,
  enuToLatLon,
  epsg3979ConvergenceDeg,
  epsg3979ScaleFactor,
  epsg3979ToEnu,
  epsg3979ToLatLon,
  latLonToEnu,
  latLonToEpsg3979,
} from './crs.ts';

describe('crs (EPSG:3979 & local true-north ENU)', () => {
  it('round-trips EPSG:3979 forward and inverse within < 1e-4 m across Eastern Ontario', () => {
    const sites = [
      { name: 'Picton', lat: 44.0084, lon: -77.1406 },
      { name: 'PEC East', lat: 44.05, lon: -77.08 },
      { name: 'Belleville', lat: 44.1628, lon: -77.3832 },
      { name: 'Ottawa', lat: 45.4215, lon: -75.6972 },
    ];

    for (const s of sites) {
      const proj = latLonToEpsg3979(s.lat, s.lon);
      const back = epsg3979ToLatLon(proj.xM, proj.yM);
      expect(back.latDeg).toBeCloseTo(s.lat, 8);
      expect(back.lonDeg).toBeCloseTo(s.lon, 8);

      const reproj = latLonToEpsg3979(back.latDeg, back.lonDeg);
      expect(Math.hypot(reproj.xM - proj.xM, reproj.yM - proj.yM)).toBeLessThan(1e-4);
    }
  });

  it('computes ~16.14° EPSG:3979 grid convergence and ~1.022 scale factor near PEC', () => {
    expect(EPSG3979_CONE_N).toBeCloseTo(0.90079, 4);
    const gamma = epsg3979ConvergenceDeg(-77.08);
    expect(gamma).toBeCloseTo(16.142, 2);

    const k = epsg3979ScaleFactor(44.05);
    expect(k).toBeCloseTo(1.022, 2);
  });

  it('round-trips ENU <-> EPSG:3979 within < 1 cm over ±2 km', () => {
    const anchorLat = 44.05;
    const anchorLon = -77.08;
    const offsets: Array<[number, number]> = [
      [0, 0],
      [0, 2000],
      [2000, 0],
      [-1500, -1500],
      [1234.5, -678.9],
    ];

    for (const [e, n] of offsets) {
      const epsg = enuToEpsg3979(e, n, anchorLat, anchorLon);
      const back = epsg3979ToEnu(epsg.xM, epsg.yM, anchorLat, anchorLon);
      expect(back.eastM).toBeCloseTo(e, 2);
      expect(back.northM).toBeCloseTo(n, 2);

      const ll = enuToLatLon(e, n, anchorLat, anchorLon);
      const enu2 = latLonToEnu(ll.latDeg, ll.lonDeg, anchorLat, anchorLon);
      expect(enu2.eastM).toBeCloseTo(e, 3);
      expect(enu2.northM).toBeCloseTo(n, 3);
    }
  });
});
