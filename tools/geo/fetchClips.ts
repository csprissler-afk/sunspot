/**
 * Fetches clipped 1 m HRDEM (Zone 1: <=100 m) and 2 m mosaic HRDEM (Zone 2: <=2 km)
 * DSM + DTM windows via HTTP Range COG requests (`geotiff`), reprojects from
 * EPSG:3979 into true-north local ENU metres, and saves compact binary clips in
 * gitignored `data/geodata/clips/`.
 *
 * Usage: node tools/geo/fetchClips.ts [--force] [--dsm-radius=125] [--far-radius=2150]
 */
import './_register.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fromUrl } from 'geotiff';
import type { SurfaceGrid } from '../../src/geodata/types.ts';
import {
  CLIPS_DIR,
  GEODATA_DIR,
  loadTestSpots,
  writeSurfaceClip,
} from './io.ts';

type ProbeConfig = {
  dsm1mUrl: string;
  dtm1mUrl: string;
  dsm2mUrl: string;
  dtm2mUrl: string;
  dsm1mDatasetId: string;
  mosaic2mDatasetId: string;
};

const DEFAULT_URLS: ProbeConfig = {
  dsm1mUrl:
    'https://canelevation-dem.s3.ca-central-1.amazonaws.com/hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-dsm.tif',
  dtm1mUrl:
    'https://canelevation-dem.s3.ca-central-1.amazonaws.com/hrdem-lidar/NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m-dtm.tif',
  dsm2mUrl:
    'https://canelevation-dem.s3.ca-central-1.amazonaws.com/hrdem-mosaic-2m/8_2-mosaic-2m-dsm.tif',
  dtm2mUrl:
    'https://canelevation-dem.s3.ca-central-1.amazonaws.com/hrdem-mosaic-2m/8_2-mosaic-2m-dtm.tif',
  dsm1mDatasetId: 'NRCAN-FHIMP_PICAI_Quinte_Belleville_UTM18_2022-1m',
  mosaic2mDatasetId: '8_2-mosaic-2m',
};

function resolveUrlsFromProbes(): ProbeConfig {
  const cfg = { ...DEFAULT_URLS };
  const extentPath = path.join(GEODATA_DIR, 'extent_check.json');
  if (fs.existsSync(extentPath)) {
    const entries = JSON.parse(fs.readFileSync(extentPath, 'utf8')) as Array<{
      id: string;
      dsmUrl?: string;
      dtmUrl?: string;
      spotMatches?: Record<string, { covered?: boolean }>;
    }>;
    const match1m = entries.find(
      (e) =>
        e.id.includes('Quinte_Belleville') ||
        (e.spotMatches && Object.values(e.spotMatches).every((m) => m.covered)),
    );
    if (match1m?.dsmUrl && match1m?.dtmUrl) {
      cfg.dsm1mUrl = match1m.dsmUrl;
      cfg.dtm1mUrl = match1m.dtmUrl;
      cfg.dsm1mDatasetId = match1m.id;
    }
  }

  const mosaicPath = path.join(GEODATA_DIR, 'mosaic_2m_probe.json');
  if (fs.existsSync(mosaicPath)) {
    const probe = JSON.parse(fs.readFileSync(mosaicPath, 'utf8')) as {
      features?: Array<{ id: string; dsm?: string; dtm?: string }>;
    };
    const feat = probe.features?.[0];
    if (feat?.dsm && feat?.dtm) {
      cfg.dsm2mUrl = feat.dsm;
      cfg.dtm2mUrl = feat.dtm;
      cfg.mosaic2mDatasetId = feat.id;
    }
  }
  return cfg;
}

function parseArgValue(prefix: string, fallback: number): number {
  const match = process.argv.find((a) => a.startsWith(prefix));
  if (!match) return fallback;
  const val = Number(match.slice(prefix.length));
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

async function fetchAndReprojectClip(params: {
  clipName: string;
  url: string;
  datasetId: string;
  anchorLat: number;
  anchorLon: number;
  minEastM: number;
  maxEastM: number;
  minNorthM: number;
  maxNorthM: number;
  targetCellM: number;
  force: boolean;
}): Promise<void> {
  const metaFile = path.join(CLIPS_DIR, `${params.clipName}.meta.json`);
  const binFile = path.join(CLIPS_DIR, `${params.clipName}.f32`);
  if (!params.force && fs.existsSync(metaFile) && fs.existsSync(binFile)) {
    console.log(`[skip] ${params.clipName} already cached (use --force to re-fetch).`);
    return;
  }

  const { enuToEpsg3979 } = await import('../../src/geodata/crs.ts');
  const t0 = performance.now();
  console.log(`[fetch] Opening COG header for ${params.clipName}...`);

  const tiff = await fromUrl(params.url, {
    maxRanges: 0,
    allowFullFile: false,
  });
  const image = await tiff.getImage();
  const origin = image.getOrigin();
  const resolution = image.getResolution();
  const originX = origin[0];
  const originY = origin[1];
  const resX = resolution[0];
  const resY = resolution[1];
  if (
    originX === undefined ||
    originY === undefined ||
    resX === undefined ||
    resY === undefined
  ) {
    throw new Error(`COG missing geotransform origin/resolution for ${params.clipName}.`);
  }
  const imgW = image.getWidth();
  const imgH = image.getHeight();
  const nodata = image.getGDALNoData() ?? -32767;
  const isArea = image.pixelIsArea();
  const centerShift = isArea ? 0.5 : 0;

  // Sample ENU box perimeter through exact EPSG:3979 projection (accounts for ~16.14° convergence + ~1.012 scale)
  let minEpsgX = Infinity;
  let maxEpsgX = -Infinity;
  let minEpsgY = Infinity;
  let maxEpsgY = -Infinity;

  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const frac = i / steps;
    const e = params.minEastM + frac * (params.maxEastM - params.minEastM);
    const n = params.minNorthM + frac * (params.maxNorthM - params.minNorthM);
    const perimeterPts: Array<[number, number]> = [
      [e, params.minNorthM],
      [e, params.maxNorthM],
      [params.minEastM, n],
      [params.maxEastM, n],
    ];
    for (const [pe, pn] of perimeterPts) {
      const p = enuToEpsg3979(pe, pn, params.anchorLat, params.anchorLon);
      if (p.xM < minEpsgX) minEpsgX = p.xM;
      if (p.xM > maxEpsgX) maxEpsgX = p.xM;
      if (p.yM < minEpsgY) minEpsgY = p.yM;
      if (p.yM > maxEpsgY) maxEpsgY = p.yM;
    }
  }

  const padPx = 4;
  const x0 = Math.max(0, Math.floor((minEpsgX - originX) / resX) - padPx);
  const x1 = Math.min(imgW, Math.ceil((maxEpsgX - originX) / resX) + padPx);
  // resY is negative for north-up rasters
  const y0 = Math.max(0, Math.floor((maxEpsgY - originY) / resY) - padPx);
  const y1 = Math.min(imgH, Math.ceil((minEpsgY - originY) / resY) + padPx);

  const srcW = x1 - x0;
  const srcH = y1 - y0;
  if (srcW <= 0 || srcH <= 0) {
    throw new Error(
      `Target window falls outside raster extent for ${params.clipName}.`,
    );
  }

  console.log(
    `[fetch] Reading ${srcW}x${srcH} px HTTP Range window for ${params.clipName}...`,
  );
  const raster = await image.readRasters({
    window: [x0, y0, x1, y1],
    samples: [0],
    interleave: true,
  });

  // Output true-north local ENU grid
  const outOriginEastM = Math.floor(params.minEastM / params.targetCellM) * params.targetCellM;
  const outOriginNorthM = Math.ceil(params.maxNorthM / params.targetCellM) * params.targetCellM;
  const outW = Math.ceil((params.maxEastM - outOriginEastM) / params.targetCellM) + 1;
  const outH = Math.ceil((outOriginNorthM - params.minNorthM) / params.targetCellM) + 1;

  const outData = new Float32Array(outW * outH);
  let validCount = 0;

  const isSrcValid = (v: number | undefined): v is number =>
    v !== undefined &&
    Number.isFinite(v) &&
    Math.abs(v - nodata) > 1e-3 &&
    v > -30_000;

  for (let row = 0; row < outH; row++) {
    const northM = outOriginNorthM - row * params.targetCellM;
    for (let col = 0; col < outW; col++) {
      const eastM = outOriginEastM + col * params.targetCellM;
      const { xM, yM } = enuToEpsg3979(eastM, northM, params.anchorLat, params.anchorLon);

      const srcColF = (xM - originX) / resX - centerShift - x0;
      const srcRowF = (yM - originY) / resY - centerShift - y0;

      if (
        srcColF < -0.5 ||
        srcColF > srcW - 0.5 ||
        srcRowF < -0.5 ||
        srcRowF > srcH - 0.5
      ) {
        outData[row * outW + col] = Number.NaN;
        continue;
      }

      const cc = Math.max(0, Math.min(srcW - 1, srcColF));
      const rc = Math.max(0, Math.min(srcH - 1, srcRowF));
      const c0 = Math.floor(cc);
      const r0 = Math.floor(rc);
      const c1 = Math.min(srcW - 1, c0 + 1);
      const r1 = Math.min(srcH - 1, r0 + 1);
      const tx = cc - c0;
      const ty = rc - r0;

      const v00 = raster[r0 * srcW + c0];
      const v10 = raster[r0 * srcW + c1];
      const v01 = raster[r1 * srcW + c0];
      const v11 = raster[r1 * srcW + c1];

      let sum = 0;
      let wSum = 0;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;

      if (w00 > 0 && isSrcValid(v00)) {
        sum += w00 * v00;
        wSum += w00;
      }
      if (w10 > 0 && isSrcValid(v10)) {
        sum += w10 * v10;
        wSum += w10;
      }
      if (w01 > 0 && isSrcValid(v01)) {
        sum += w01 * v01;
        wSum += w01;
      }
      if (w11 > 0 && isSrcValid(v11)) {
        sum += w11 * v11;
        wSum += w11;
      }

      if (wSum > 0) {
        outData[row * outW + col] = sum / wSum;
        validCount++;
      } else {
        outData[row * outW + col] = Number.NaN;
      }
    }
  }

  const grid: SurfaceGrid = {
    width: outW,
    height: outH,
    cellSizeM: params.targetCellM,
    originXM: outOriginEastM,
    originYM: outOriginNorthM,
    anchorLat: params.anchorLat,
    anchorLon: params.anchorLon,
    crs: 'local-enu',
    data: outData,
    datasetId: params.datasetId,
  };

  writeSurfaceClip(params.clipName, grid, {
    sourceUrl: params.url,
    epsgWindow: [x0, y0, x1, y1],
  });

  const elapsedS = ((performance.now() - t0) / 1000).toFixed(2);
  const validPct = ((100 * validCount) / (outW * outH)).toFixed(1);
  console.log(
    `[done] ${params.clipName}: ${outW}x${outH} ENU @ ${params.targetCellM} m (${validPct}% valid) in ${elapsedS}s`,
  );
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const dsmRadiusBufM = parseArgValue('--dsm-radius=', 125);
  const farRadiusBufM = parseArgValue('--far-radius=', 2150);

  const spots = loadTestSpots();
  const { latLonToEnu } = await import('../../src/geodata/crs.ts');
  const anchorLat = spots.reduce((s, p) => s + p.lat, 0) / spots.length;
  const anchorLon = spots.reduce((s, p) => s + p.lon, 0) / spots.length;

  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (const spot of spots) {
    const enu = latLonToEnu(spot.lat, spot.lon, anchorLat, anchorLon);
    if (enu.eastM < minE) minE = enu.eastM;
    if (enu.eastM > maxE) maxE = enu.eastM;
    if (enu.northM < minN) minN = enu.northM;
    if (enu.northM > maxN) maxN = enu.northM;
  }

  const urls = resolveUrlsFromProbes();
  console.log(
    `Fetching clips for ${spots.length} anonymized test spots (${spots.map((s) => s.id).join(', ')}).`,
  );

  await fetchAndReprojectClip({
    clipName: 'dsm_1m',
    url: urls.dsm1mUrl,
    datasetId: urls.dsm1mDatasetId,
    anchorLat,
    anchorLon,
    minEastM: minE - dsmRadiusBufM,
    maxEastM: maxE + dsmRadiusBufM,
    minNorthM: minN - dsmRadiusBufM,
    maxNorthM: maxN + dsmRadiusBufM,
    targetCellM: 1,
    force,
  });

  await fetchAndReprojectClip({
    clipName: 'dtm_1m',
    url: urls.dtm1mUrl,
    datasetId: urls.dsm1mDatasetId,
    anchorLat,
    anchorLon,
    minEastM: minE - dsmRadiusBufM,
    maxEastM: maxE + dsmRadiusBufM,
    minNorthM: minN - dsmRadiusBufM,
    maxNorthM: maxN + dsmRadiusBufM,
    targetCellM: 1,
    force,
  });

  await fetchAndReprojectClip({
    clipName: 'dsm_2m',
    url: urls.dsm2mUrl,
    datasetId: urls.mosaic2mDatasetId,
    anchorLat,
    anchorLon,
    minEastM: minE - farRadiusBufM,
    maxEastM: maxE + farRadiusBufM,
    minNorthM: minN - farRadiusBufM,
    maxNorthM: maxN + farRadiusBufM,
    targetCellM: 2,
    force,
  });

  await fetchAndReprojectClip({
    clipName: 'dtm_2m',
    url: urls.dtm2mUrl,
    datasetId: urls.mosaic2mDatasetId,
    anchorLat,
    anchorLon,
    minEastM: minE - farRadiusBufM,
    maxEastM: maxE + farRadiusBufM,
    minNorthM: minN - farRadiusBufM,
    maxNorthM: maxN + farRadiusBufM,
    targetCellM: 2,
    force,
  });
}

main().catch((err: unknown) => {
  console.error('fetchClips failed:', err);
  process.exitCode = 1;
});
