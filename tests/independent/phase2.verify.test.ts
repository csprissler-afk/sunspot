import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import jpeg from 'jpeg-js';
import { describe, expect, it, vi } from 'vitest';
import {
  HORIZON_MASK_BINS,
  type HorizonMask,
  type Observation,
  type Spot,
} from '../../contracts/types';
import {
  applyObservationsToMask,
  buildGeminiCropPayload,
  buildSeasonViewModel,
  classifyPatchPixels,
  classifyPointClassical,
  classifyPointGemini,
  evaluateSeasonMaskCoverage,
  extractExifFreeCrop,
  reidentifySpot,
  resolveLeafState,
  type RgbImageData,
} from '../../src/analysis';
import { azToBin, evaluateDay, seasonSummary, sunPosition } from '../../src/engine';
import { processIntakeFiles, resolvePendingPhoto } from '../../src/intake';
import { buildIndependentJpeg } from './independentExif';
import {
  createXorshift32,
  independentDecodePng,
  independentSampleSbuPoints,
  independentTallyConfusion,
  inspectPngChunks,
  type IndependentSamplePoint,
} from './independentPng';

const PICTON_SPOT: Spot = {
  id: 'picton-phase2-verify',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

function makeTexturedYardRgb(
  width = 320,
  height = 240,
  opts: {
    shiftX?: number;
    shiftY?: number;
    brightnessScale?: number;
    seedOffset?: number;
    occludeCenter?: boolean;
  } = {},
): RgbImageData {
  const sx = opts.shiftX ?? 0;
  const sy = opts.shiftY ?? 0;
  const scale = opts.brightnessScale ?? 1.0;
  const off = opts.seedOffset ?? 0;
  const data = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const ux = x - sx + off * 37;
      const uy = y - sy + off * 53;

      const w1 = Math.sin(ux * 0.13 + Math.cos(uy * 0.09) * 1.7);
      const w2 = Math.cos(uy * 0.17 - Math.sin(ux * 0.11) * 1.4);
      const w3 = Math.sin((ux * 0.29 + uy * 0.23) * 0.7) * Math.cos((ux - uy) * 0.19);
      const stone =
        ((Math.floor(ux / 23) * 73 + Math.floor(uy / 19) * 131) & 7) > 4 ? 22 : -18;
      const edgeRing =
        Math.hypot(ux - 140, uy - 110) < 28 && Math.hypot(ux - 140, uy - 110) > 16 ? 35 : 0;

      const base = 115 + 36 * w1 + 28 * w2 + 20 * w3 + stone + edgeRing;
      let r = Math.max(0, Math.min(255, Math.round((base + 12) * scale)));
      let g = Math.max(0, Math.min(255, Math.round((base + 22) * scale)));
      let b = Math.max(0, Math.min(255, Math.round((base - 14) * scale)));

      if (opts.occludeCenter && x >= 60 && x <= 260 && y >= 40 && y <= 200) {
        r = 28;
        g = 31;
        b = 35;
      }

      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }

  return { width, height, data };
}

function makeDappledRgb(width = 240, height = 180): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cell = ((Math.floor(x / 10) + Math.floor(y / 10)) & 1) === 0;
      const idx = (y * width + x) * 4;
      data[idx] = cell ? 215 : 28;
      data[idx + 1] = cell ? 235 : 42;
      data[idx + 2] = cell ? 130 : 58;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

function assertValidMaskInvariants(mask: HorizonMask, expectedLeaf: 'on' | 'off'): void {
  expect(mask.leaf).toBe(expectedLeaf);
  expect(mask.binDeg).toBe(1);
  expect(mask.lo).toHaveLength(HORIZON_MASK_BINS);
  expect(mask.hi).toHaveLength(HORIZON_MASK_BINS);
  for (let i = 0; i < HORIZON_MASK_BINS; i++) {
    const lo = mask.lo[i]!;
    const hi = mask.hi[i]!;
    expect(Number.isFinite(lo)).toBe(true);
    expect(Number.isFinite(hi)).toBe(true);
    expect(lo).toBeGreaterThanOrEqual(0);
    expect(hi).toBeLessThanOrEqual(90);
    expect(lo).toBeLessThanOrEqual(hi);
  }
}

function bytesToLatin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += String.fromCharCode(bytes[i]!);
  }
  return s;
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFilesRecursive(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

describe('Independent Verification — Phase 2 (Tier A Shadow Analyst & Contracts)', () => {
  it('2.1 Independent SBU-Test benchmark (seed 998877, xorshift32, >=120 images, >=400 interior, >=100 edge) >= 90% & zero git data/', () => {
    const trackedData = execSync('git ls-files data/', { encoding: 'utf8' }).trim();
    expect(trackedData).toBe('');

    const splitDir = resolve(process.cwd(), 'data/shadow-benchmark/SBU-shadow/SBU-Test');
    const imgDir = join(splitDir, 'ShadowImages');
    const maskDir = join(splitDir, 'ShadowMasks');

    const imgFiles = readdirSync(imgDir);
    const maskFiles = readdirSync(maskDir);
    expect(imgFiles.length).toBeGreaterThan(0);
    expect(maskFiles.length).toBeGreaterThan(0);

    const maskSet = new Set(maskFiles.filter((f) => f.toLowerCase().endsWith('.png')));
    const allStems = imgFiles
      .filter((f) => /\.jpe?g$/i.test(f))
      .sort((a, b) => a.localeCompare(b))
      .map((imgFile) => ({
        stem: imgFile.replace(/\.jpe?g$/i, ''),
        imgPath: join(imgDir, imgFile),
        maskPath: join(maskDir, `${imgFile.replace(/\.jpe?g$/i, '')}.png`),
      }))
      .filter((p) => maskSet.has(`${p.stem}.png`));

    expect(allStems.length).toBeGreaterThanOrEqual(600);

    // Shuffle deterministically with independent xorshift32 (seed 998877 — NOT builder's 20261128)
    const IND_SEED = 998877;
    const shuffleRng = createXorshift32(IND_SEED);
    const shuffled = allStems.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(shuffleRng() * (i + 1));
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }

    const TARGET_IMAGES = 130;
    const interiorPoints: IndependentSamplePoint[] = [];
    const edgePoints: IndependentSamplePoint[] = [];
    const imagesById = new Map<string, RgbImageData>();

    for (let i = 0; i < shuffled.length && imagesById.size < TARGET_IMAGES; i++) {
      const pair = shuffled[i]!;
      const maskBytes = readFileSync(pair.maskPath);
      const maskRgba = independentDecodePng(maskBytes);

      const sampled = independentSampleSbuPoints(pair.stem, maskRgba, {
        erosionPx: 3,
        borderMarginPx: 10,
        interiorPerClass: 2,
        edgeCount: 1,
        seed: IND_SEED + i * 7 + 13,
      });

      if (sampled.interior.length !== 4) continue;

      const jpgBytes = readFileSync(pair.imgPath);
      const decoded = jpeg.decode(jpgBytes, { useTArray: true, formatAsRGBA: true });
      if (decoded.width !== maskRgba.width || decoded.height !== maskRgba.height) continue;

      // Double-verify erosion >= 3 px directly on decoded mask pixels
      for (const pt of sampled.interior) {
        const expectedShadow = pt.groundTruth === 'shaded' ? 1 : 0;
        for (let dy = -3; dy <= 3; dy++) {
          for (let dx = -3; dx <= 3; dx++) {
            const p = ((pt.yPx + dy) * maskRgba.width + (pt.xPx + dx)) * 4;
            const lum = (maskRgba.data[p]! + maskRgba.data[p + 1]! + maskRgba.data[p + 2]!) / 3;
            const s = lum >= 128 ? 1 : 0;
            expect(s).toBe(expectedShadow);
          }
        }
      }

      imagesById.set(pair.stem, {
        width: decoded.width,
        height: decoded.height,
        data: new Uint8ClampedArray(decoded.data),
      });
      interiorPoints.push(...sampled.interior);
      edgePoints.push(...sampled.edge);
    }

    expect(imagesById.size).toBeGreaterThanOrEqual(120);
    expect(interiorPoints.length).toBeGreaterThanOrEqual(400);
    expect(edgePoints.length).toBeGreaterThanOrEqual(100);

    const litCount = interiorPoints.filter((p) => p.groundTruth === 'lit').length;
    const shadedCount = interiorPoints.filter((p) => p.groundTruth === 'shaded').length;
    expect(litCount).toBe(shadedCount);

    const interiorResults = interiorPoints.map((pt) => {
      const img = imagesById.get(pt.imageId)!;
      const pred = classifyPatchPixels(img, { xNorm: pt.xNorm, yNorm: pt.yNorm });
      return {
        groundTruth: pt.groundTruth,
        predicted: pred.kind,
        confidence: pred.confidence,
      };
    });

    const metrics = independentTallyConfusion(interiorResults, 0.5);

    let edgeAbstained = 0;
    for (const pt of edgePoints) {
      const img = imagesById.get(pt.imageId)!;
      const pred = classifyPatchPixels(img, { xNorm: pt.xNorm, yNorm: pt.yNorm });
      if (pred.confidence < 0.5) edgeAbstained++;
    }
    const edgeAbstRate = edgeAbstained / edgePoints.length;

    const dappledRes = classifyPatchPixels(makeDappledRgb(), { xNorm: 0.5, yNorm: 0.5 });
    expect(dappledRes.isDappled).toBe(true);
    expect(dappledRes.confidence).toBeLessThan(0.5);

    console.info(
      `[verify 2.1 SBU seed=998877] images=${imagesById.size} interior=${metrics.total} (TP=${metrics.tp} FN=${metrics.fn} FP=${metrics.fp} TN=${metrics.tn}) accAll=${(metrics.accuracyAll * 100).toFixed(2)}% accNonAbst=${(metrics.accuracyNonAbstained * 100).toFixed(2)}% balAcc=${(metrics.balancedAccuracy * 100).toFixed(2)}% litP=${(metrics.precisionLit * 100).toFixed(2)}% litR=${(metrics.recallLit * 100).toFixed(2)}% litF1=${(metrics.f1Lit * 100).toFixed(2)}% shdP=${(metrics.precisionShaded * 100).toFixed(2)}% shdR=${(metrics.recallShaded * 100).toFixed(2)}% shdF1=${(metrics.f1Shaded * 100).toFixed(2)}% abstained=${metrics.abstained}/${metrics.total} edgeAbst=${edgeAbstained}/${edgePoints.length} (${(edgeAbstRate * 100).toFixed(2)}%)`,
    );

    expect(metrics.accuracyAll).toBeGreaterThanOrEqual(0.9);
    expect(metrics.accuracyNonAbstained).toBeGreaterThanOrEqual(0.9);
    expect(metrics.balancedAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(edgeAbstRate).toBeGreaterThan(0.5);
  }, 60_000);

  it('2.2 Mask fusion, contradictory bins, dappled/night ignore, 0/360 wrap, leaf schedule, DST/low-sun/el===mask + engine integration', () => {
    // 1. PEC default leaf schedule + timezone awareness + custom override
    expect(resolveLeafState('2026-05-19T16:00:00Z', 'America/Toronto')).toBe('off');
    expect(resolveLeafState('2026-05-20T03:30:00Z', 'America/Toronto')).toBe('off'); // May 19 23:30 EDT
    expect(resolveLeafState('2026-05-20T12:00:00Z', 'America/Toronto')).toBe('on');
    expect(resolveLeafState('2026-10-21T03:30:00Z', 'America/Toronto')).toBe('on'); // Oct 20 23:30 EDT
    expect(resolveLeafState('2026-10-21T12:00:00Z', 'America/Toronto')).toBe('off');
    expect(resolveLeafState('2026-03-08T17:00:00Z', 'America/Toronto')).toBe('off');
    expect(resolveLeafState('2026-11-01T17:00:00Z', 'America/Toronto')).toBe('off');
    expect(resolveLeafState('2026-12-21T20:30:00Z', 'America/Toronto')).toBe('off');
    expect(
      resolveLeafState('2026-04-15T12:00:00Z', 'America/Toronto', {
        mode: 'custom',
        leafOnStartMmDd: '04-15',
        leafOnEndMmDd: '11-10',
      }),
    ).toBe('on');
    expect(
      resolveLeafState('2026-01-15T12:00:00Z', 'Australia/Sydney', {
        mode: 'custom',
        leafOnStartMmDd: '11-01',
        leafOnEndMmDd: '04-01',
      }),
    ).toBe('on');
    expect(
      resolveLeafState('2026-07-15T12:00:00Z', 'Australia/Sydney', {
        mode: 'custom',
        leafOnStartMmDd: '11-01',
        leafOnEndMmDd: '04-01',
      }),
    ).toBe('off');

    // 2. Mask fusion rules: lit -> hi = min(hi, E), shaded -> lo = max(lo, E), contradictory bins never violate lo <= hi
    const obs: Observation[] = [
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T17:00:00Z',
        sunAzDeg: 180,
        sunElDeg: 48,
        kind: 'lit',
        confidence: 0.85,
        leaf: 'on',
        source: { photoId: 'p1' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-12-21T17:00:00Z',
        sunAzDeg: 180,
        sunElDeg: 25,
        kind: 'shaded',
        confidence: 0.85,
        leaf: 'on',
        source: { photoId: 'p2' },
      },
      // Contradictory shaded above lit (55 > 48) with close confidence -> widened, lo <= hi
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T17:00:00Z',
        sunAzDeg: 180,
        sunElDeg: 55,
        kind: 'shaded',
        confidence: 0.86,
        leaf: 'on',
        source: { photoId: 'p3' },
      },
      // Contradictory lit below lo at bin 200 (higher confidence overrides cleanly)
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T19:00:00Z',
        sunAzDeg: 200,
        sunElDeg: 42,
        kind: 'shaded',
        confidence: 0.72,
        leaf: 'on',
        source: { photoId: 'p4' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T19:05:00Z',
        sunAzDeg: 200,
        sunElDeg: 30,
        kind: 'lit',
        confidence: 0.94,
        leaf: 'on',
        source: { photoId: 'p5' },
      },
      // Dappled observation (confidence < 0.5) at bin 120 -> MUST NOT alter [0, 90]
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T14:00:00Z',
        sunAzDeg: 120,
        sunElDeg: 35,
        kind: 'shaded',
        confidence: 0.49,
        leaf: 'on',
        source: { photoId: 'p-dapple' },
      },
      // Night & horizon observations (sunElDeg <= 0) at bins 90 & 91 -> MUST NOT alter [0, 90]
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-12-21T22:00:00Z',
        sunAzDeg: 90,
        sunElDeg: 0,
        kind: 'lit',
        confidence: 0.99,
        leaf: 'on',
        source: { photoId: 'p-horizon' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-12-21T23:00:00Z',
        sunAzDeg: 91,
        sunElDeg: -10,
        kind: 'shaded',
        confidence: 0.99,
        leaf: 'on',
        source: { photoId: 'p-night' },
      },
      // Azimuth wrap at 0°/360°: 359.7° -> bin 0; azRangeDeg [358, 2] -> bins 358,359,0,1,2
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T04:00:00Z',
        sunAzDeg: 359.7,
        sunElDeg: 18,
        kind: 'lit',
        confidence: 0.9,
        leaf: 'off',
        source: { photoId: 'p-wrap1' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-03-20T17:00:00Z',
        sunAzDeg: 0,
        azRangeDeg: [358, 2],
        sunElDeg: 12,
        kind: 'shaded',
        confidence: 0.9,
        leaf: 'off',
        source: { photoId: 'p-wrap2' },
      },
    ];

    const fused = applyObservationsToMask(PICTON_SPOT.id, obs);
    assertValidMaskInvariants(fused.leafOnMask, 'on');
    assertValidMaskInvariants(fused.leafOffMask, 'off');

    expect(fused.ignoredLowConfidenceCount).toBe(1);
    expect(fused.ignoredNightCount).toBe(2);
    expect(fused.conflicts.length).toBeGreaterThanOrEqual(2);

    expect(fused.leafOnMask.lo[120]).toBe(0);
    expect(fused.leafOnMask.hi[120]).toBe(90);
    expect(fused.leafOnMask.lo[90]).toBe(0);
    expect(fused.leafOnMask.hi[90]).toBe(90);
    expect(fused.leafOnMask.lo[91]).toBe(0);
    expect(fused.leafOnMask.hi[91]).toBe(90);

    expect(fused.leafOffMask.hi[180]).toBe(90);
    expect(fused.leafOnMask.hi[0]).toBe(90);

    expect(fused.leafOffMask.lo[358]).toBe(12);
    expect(fused.leafOffMask.lo[359]).toBe(12);
    expect(fused.leafOffMask.lo[0]).toBe(12);
    expect(fused.leafOffMask.hi[0]).toBe(18);
    expect(fused.leafOffMask.lo[1]).toBe(12);
    expect(fused.leafOffMask.lo[2]).toBe(12);
    expect(fused.leafOffMask.lo[3]).toBe(0);
    expect(fused.leafOffMask.lo[357]).toBe(0);

    // 3. Exact equality boundary: mask bin === sun elevation at 2026-06-21 13:00 EDT (17:00Z)
    const knotPos = sunPosition(
      '2026-06-21T17:00:00Z',
      PICTON_SPOT.lat,
      PICTON_SPOT.lon,
      PICTON_SPOT.elevM ?? 0,
    );
    const knotBin = azToBin(knotPos.azDeg);
    const exactRes = applyObservationsToMask(PICTON_SPOT.id, [
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T17:00:00Z',
        sunAzDeg: knotPos.azDeg,
        sunElDeg: knotPos.elDegApparent,
        kind: 'lit',
        confidence: 0.95,
        leaf: 'on',
        source: { photoId: 'eq1' },
      },
      {
        spotId: PICTON_SPOT.id,
        utc: '2026-06-21T17:00:00Z',
        sunAzDeg: knotPos.azDeg,
        sunElDeg: knotPos.elDegApparent,
        kind: 'shaded',
        confidence: 0.95,
        leaf: 'on',
        source: { photoId: 'eq2' },
      },
    ]);
    expect(exactRes.leafOnMask.lo[knotBin]).toBeCloseTo(knotPos.elDegApparent, 10);
    expect(exactRes.leafOnMask.hi[knotBin]).toBeCloseTo(knotPos.elDegApparent, 10);
    const exactDay = evaluateDay('2026-06-21', PICTON_SPOT, exactRes.leafOnMask);
    expect(exactDay.series.find((s) => s.t === '13:00')?.lit).toBe(false);

    // 4. Feed fused masks into /src/engine evaluateDay, seasonSummary, and buildSeasonViewModel across DST & Dec 21 15:30
    const dstSpringDay = evaluateDay('2026-03-08', PICTON_SPOT, fused.leafOffMask);
    const dstFallDay = evaluateDay('2026-11-01', PICTON_SPOT, fused.leafOffMask);
    const winterDay = evaluateDay('2026-12-21', PICTON_SPOT, fused.leafOffMask);
    const season = seasonSummary(PICTON_SPOT, fused.leafOnMask, '2026-05-01', '2026-09-30');
    const vm = buildSeasonViewModel(PICTON_SPOT, fused.leafOnMask, fused.leafOffMask, {
      year: 2026,
      representativeDate: '2026-06-21',
    });
    const cov = evaluateSeasonMaskCoverage(PICTON_SPOT, fused.leafOnMask, {
      fromDate: '2026-05-01',
      toDate: '2026-09-30',
    });

    expect(dstSpringDay.series).toHaveLength(276);
    expect(dstSpringDay.series.some((s) => s.t.startsWith('02:'))).toBe(false);
    expect(dstFallDay.series).toHaveLength(300);
    expect(dstFallDay.series.filter((s) => s.t === '01:30')).toHaveLength(2);
    expect(winterDay.directSunH[0]).toBeLessThanOrEqual(winterDay.directSunH[1]);
    expect(season.weeks).toHaveLength(22);
    expect(season.directSunH[0]).toBeLessThanOrEqual(season.directSunH[1]);
    expect(vm.day.energyKWhM2.clear).toBeGreaterThan(0);
    expect(vm.dayMaxTypicalEnergyKWhM2).toBeLessThan(vm.dayMax.energyKWhM2.clear);
    expect(vm.dayMinTypicalEnergyKWhM2).toBeLessThanOrEqual(vm.dayMin.energyKWhM2.clear);
    expect(cov.crossedBinsCount).toBeGreaterThan(100);

    const decObs = classifyPointClassical({
      image: makeTexturedYardRgb(),
      point: { xNorm: 0.5, yNorm: 0.5 },
      spot: PICTON_SPOT,
      photo: { photoId: 'dec-1530', utc: '2026-12-21T20:30:00Z' },
    });
    expect(decObs.observation.leaf).toBe('off');
    expect(decObs.observation.sunElDeg).toBeGreaterThan(7.5);
    expect(decObs.observation.sunElDeg).toBeLessThan(9.0);

    console.info(
      `[verify 2.2 mask+schedule] conflicts=${fused.conflicts.length} ignoredLow=${fused.ignoredLowConfidenceCount} ignoredNight=${fused.ignoredNightCount} dstSpringPts=${dstSpringDay.series.length} dstFallPts=${dstFallDay.series.length} dec1530El=${decObs.observation.sunElDeg.toFixed(2)}° seasonWeeks=${season.weeks.length}`,
    );
  });

  it('2.3 Spot re-identification (reidentifySpot): identical/small-shift accurate & high conf; unrelated/heavy-occlusion < 0.7 needsConfirmation', () => {
    const refImg = makeTexturedYardRgb(320, 240);
    const refPt = { xNorm: 0.44, yNorm: 0.46 };

    const sameRes = reidentifySpot(refImg, refPt, refImg, { targetPhotoId: 'same' });
    expect(Math.hypot(sameRes.xNorm - refPt.xNorm, sameRes.yNorm - refPt.yNorm)).toBeLessThan(0.01);
    expect(sameRes.confidence).toBeGreaterThanOrEqual(0.7);
    expect(sameRes.needsConfirmation).toBe(false);

    const shiftX = 12;
    const shiftY = -9;
    const shiftedImg = makeTexturedYardRgb(320, 240, {
      shiftX,
      shiftY,
      brightnessScale: 1.12,
    });
    const expXNorm = (refPt.xNorm * 319 + shiftX) / 319;
    const expYNorm = (refPt.yNorm * 239 + shiftY) / 239;
    const shiftRes = reidentifySpot(refImg, refPt, shiftedImg, { targetPhotoId: 'shifted' });
    const shiftErr = Math.hypot(shiftRes.xNorm - expXNorm, shiftRes.yNorm - expYNorm);
    expect(shiftErr).toBeLessThan(0.025);
    expect(shiftRes.confidence).toBeGreaterThanOrEqual(0.7);
    expect(shiftRes.needsConfirmation).toBe(false);

    const unrelatedImg = makeTexturedYardRgb(320, 240, { seedOffset: 17 });
    const unrelRes = reidentifySpot(refImg, refPt, unrelatedImg, { targetPhotoId: 'unrelated' });
    expect(unrelRes.confidence).toBeLessThan(0.7);
    expect(unrelRes.needsConfirmation).toBe(true);

    const occludedImg = makeTexturedYardRgb(320, 240, { occludeCenter: true });
    const occlRes = reidentifySpot(refImg, refPt, occludedImg, { targetPhotoId: 'occluded' });
    expect(occlRes.confidence).toBeLessThan(0.7);
    expect(occlRes.needsConfirmation).toBe(true);

    console.info(
      `[verify 2.3 reid] sameConf=${sameRes.confidence} shiftErr=${shiftErr.toFixed(4)} shiftConf=${shiftRes.confidence} unrelConf=${unrelRes.confidence} occlConf=${occlRes.confidence}`,
    );
  });

  it('2.4 Opt-in Gemini privacy, consent gating, EXIF-free PNG chunks, and zero default network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const img = makeTexturedYardRgb(320, 240);
    const photo = { photoId: 'p-priv', utc: '2026-06-21T17:10:00.000Z' };

    classifyPointClassical({
      image: img,
      point: { xNorm: 0.5, yNorm: 0.5 },
      spot: PICTON_SPOT,
      photo,
    });
    reidentifySpot(img, { xNorm: 0.5, yNorm: 0.5 }, img);
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(
      classifyPointGemini({
        image: img,
        point: { xNorm: 0.5, yNorm: 0.5 },
        spot: PICTON_SPOT,
        photo,
        consent: { consentGranted: false, apiKey: 'AIzaFakeKey' },
      }),
    ).rejects.toThrow();
    await expect(
      classifyPointGemini({
        image: img,
        point: { xNorm: 0.5, yNorm: 0.5 },
        spot: PICTON_SPOT,
        photo,
        consent: { consentGranted: true, apiKey: '   ' },
      }),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    const cropPng = await extractExifFreeCrop(img, { xNorm: 0.5, yNorm: 0.5 }, 256, {
      markCenter: false,
      preferredMimeType: 'image/png',
    });
    expect(cropPng.mimeType).toBe('image/png');
    expect(cropPng.width).toBe(256);
    expect(cropPng.height).toBe(256);

    const chunks = inspectPngChunks(cropPng.bytes);
    const chunkTypes = chunks.map((c) => c.type);
    expect(chunkTypes[0]).toBe('IHDR');
    expect(chunkTypes[chunkTypes.length - 1]).toBe('IEND');
    for (const ch of chunks) {
      expect(ch.crcOk, `PNG chunk ${ch.type} CRC failed`).toBe(true);
      expect(['IHDR', 'IDAT', 'IEND']).toContain(ch.type);
    }
    for (const forbiddenChunk of ['eXIf', 'tEXt', 'iTXt', 'zTXt', 'pHYs']) {
      expect(chunkTypes).not.toContain(forbiddenChunk);
    }

    const decodedCrop = independentDecodePng(cropPng.bytes);
    expect(decodedCrop.width).toBe(256);
    expect(decodedCrop.height).toBe(256);

    const geminiCrop = await buildGeminiCropPayload(img, { xNorm: 0.5, yNorm: 0.5 }, 256);
    const geminiChunks = inspectPngChunks(geminiCrop.bytes);
    expect(geminiChunks.every((c) => c.crcOk && ['IHDR', 'IDAT', 'IEND'].includes(c.type))).toBe(
      true,
    );
    const asciiScan = bytesToLatin1(geminiCrop.bytes);
    expect(asciiScan).not.toMatch(/Exif|GPS|XMP|ns\.adobe\.com|DateTimeOriginal|44\.0084|-77\.1406/);

    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const bodyStr = String(init?.body ?? '');
      expect(bodyStr).not.toContain('44.0084');
      expect(bodyStr).not.toContain('-77.1406');
      expect(bodyStr).not.toContain('2026-06-21T17:10:00');
      expect(bodyStr).toContain(geminiCrop.base64.slice(0, 64));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '{"verdict":"lit","confidence":0.91,"reason":"Direct sun on ground"}',
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const gemOut = await classifyPointGemini({
      image: img,
      point: { xNorm: 0.5, yNorm: 0.5 },
      spot: PICTON_SPOT,
      photo,
      consent: { consentGranted: true, apiKey: 'AIzaTestOnly' },
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(gemOut.kind).toBe('lit');
    expect(gemOut.observation.source.dataset).toBe('gemini-vision-crop');
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockRestore();

    console.info(
      `[verify 2.4 privacy] chunks=[${chunkTypes.join(',')}] cropBytes=${geminiCrop.bytes.length} defaultFetch=0 optInFetch=1`,
    );
  });

  it('2.5 Architecture, client bundle isolation, zero new runtime deps, unmodified contracts, and Option 1 end-to-end', async () => {
    // Verify picton_reference.json is untouched vs main and core SPEC §7 contract fields remain intact
    const fixtureDiff = execSync('git diff main -- contracts/fixtures/picton_reference.json', {
      encoding: 'utf8',
    });
    expect(fixtureDiff.trim()).toBe('');

    const changedContractFiles = execSync('git diff --name-only main -- contracts/', {
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const file of changedContractFiles) {
      expect(file).toBe('contracts/types.ts');
    }

    const contractsSrc = readFileSync(resolve(process.cwd(), 'contracts/types.ts'), 'utf8');
    expect(HORIZON_MASK_BINS).toBe(360);
    for (const requiredToken of [
      'export type Spot',
      'export type Observation',
      'export type HorizonMask',
      'export type DayResult',
      'export type SeasonSummary',
      'heightAboveGroundM: number',
      'spotId: string',
      'sunAzDeg: number',
      'sunElDeg: number',
      'binDeg: 1',
      'directSunH: [number, number]',
      'energyKWhM2:',
      'peakWM2: number',
      'peakAt: string',
    ]) {
      expect(contractsSrc).toContain(requiredToken);
    }

    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const runtimeDeps = Object.keys(pkg.dependencies ?? {}).sort();
    expect(runtimeDeps).toEqual([
      '@photostructure/tz-lookup',
      'exifr',
      'react',
      'react-dom',
    ]);
    expect(pkg.devDependencies?.['jpeg-js']).toBeDefined();

    // Walk client import graph starting at src/analysis/index.ts -> zero node:* or jpeg-js imports
    const analysisDir = resolve(process.cwd(), 'src/analysis');
    const allAnalysisFiles = listFilesRecursive(analysisDir);
    const analysisFileSet = new Set(allAnalysisFiles);

    const visited = new Set<string>();
    const queue: string[] = [join(analysisDir, 'index.ts')];
    const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import node:*`).not.toMatch(/from\s+['"]node:/);
      expect(src, `${file} must not import jpeg-js`).not.toMatch(/from\s+['"]jpeg-js['"]/);

      for (const match of src.matchAll(importRe)) {
        const spec = match[1]!;
        if (spec.startsWith('.')) {
          const base = resolve(file, '..', spec);
          for (const cand of [
            base,
            `${base}.ts`,
            `${base}.tsx`,
            join(base, 'index.ts'),
          ]) {
            if (analysisFileSet.has(cand)) {
              queue.push(cand);
              break;
            }
          }
        }
      }
    }

    const analysisSrcFiles = allAnalysisFiles.filter(
      (f) => /\.(ts|tsx)$/.test(f) && !f.endsWith('.test.ts'),
    );
    for (const file of analysisSrcFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/computeGeocentricEphemeris|ineichenFromElevation|julianDay/);
    }
    const classicalSrc = readFileSync(join(analysisDir, 'classicalClassifier.ts'), 'utf8');
    const maskSrc = readFileSync(join(analysisDir, 'maskUpdater.ts'), 'utf8');
    const presenterSrc = readFileSync(join(analysisDir, 'seasonPresenter.ts'), 'utf8');
    expect(classicalSrc).toMatch(/from ['"]@src\/engine['"]/);
    expect(maskSrc).toMatch(/from ['"]@src\/engine['"]/);
    expect(presenterSrc).toMatch(/from ['"]@src\/engine['"]/);

    // Option 1 end-to-end: GPS-stripped JPEG with DateTimeOriginal (and NO OffsetTimeOriginal) + activeSpot
    const gpsStrippedJpeg = buildIndependentJpeg({
      make: 'Samsung',
      model: 'SM-S918W',
      dateTimeOriginal: '2026:06:21 13:10:00',
    });

    const noSpotBatch = await processIntakeFiles([
      { data: gpsStrippedJpeg, fileName: '1000039883.jpg', mimeType: 'image/jpeg' },
    ]);
    expect(noSpotBatch.accepted).toHaveLength(0);
    expect(noSpotBatch.rejected[0]?.reasonCode).toBe('missing_location');

    const opt1Batch = await processIntakeFiles(
      [{ data: gpsStrippedJpeg, fileName: '1000039883.jpg', mimeType: 'image/jpeg' }],
      { activeSpot: { lat: PICTON_SPOT.lat, lon: PICTON_SPOT.lon } },
    );
    expect(opt1Batch.rejected).toHaveLength(0);
    expect(opt1Batch.accepted).toHaveLength(1);
    const rec = opt1Batch.accepted[0]!.record;
    expect(rec.utc).toBe('2026-06-21T17:10:00.000Z');
    expect(rec.utcMethod).toBe('gpsTimezoneLookup');
    expect(rec.tz).toBe('America/Toronto');
    expect(rec.lat).toBe(PICTON_SPOT.lat);
    expect(rec.lon).toBe(PICTON_SPOT.lon);

    const decodedYard = makeTexturedYardRgb();
    const cls = classifyPointClassical({
      image: decodedYard,
      point: { xNorm: 0.5, yNorm: 0.5 },
      spot: {
        id: 'opt1-spot',
        lat: rec.lat!,
        lon: rec.lon!,
        tz: rec.tz!,
        heightAboveGroundM: 0,
      },
      photo: rec,
    });
    expect(cls.observation.sunElDeg).toBeGreaterThan(69);
    expect(cls.observation.leaf).toBe('on');

    const masks = applyObservationsToMask('opt1-spot', [cls.observation]);
    const dayRes = evaluateDay('2026-06-21', PICTON_SPOT, masks.leafOnMask);
    const seasonRes = seasonSummary(PICTON_SPOT, masks.leafOnMask, '2026-05-01', '2026-09-30');
    expect(dayRes.date).toBe('2026-06-21');
    expect(dayRes.energyKWhM2.clear).toBeGreaterThan(5);
    expect(seasonRes.weeks).toHaveLength(22);

    // Option 1 + DST fall-back photo without timezone (2026-11-01 01:30:00) -> pending -> resolved
    const dstAmbiguousStripped = buildIndependentJpeg({
      dateTimeOriginal: '2026:11:01 01:30:00',
    });
    const pendingBatch = await processIntakeFiles(
      [{ data: dstAmbiguousStripped, fileName: 'dst_stripped.jpg', mimeType: 'image/jpeg' }],
      { activeSpot: { lat: PICTON_SPOT.lat, lon: PICTON_SPOT.lon } },
    );
    expect(pendingBatch.pending).toHaveLength(1);
    const resolved = resolvePendingPhoto(pendingBatch.pending[0]!, {
      offset: '-05:00',
      tz: 'America/Toronto',
    });
    expect(resolved?.record.utc).toBe('2026-11-01T06:30:00.000Z');
    const dstCls = classifyPointClassical({
      image: decodedYard,
      point: { xNorm: 0.5, yNorm: 0.5 },
      spot: PICTON_SPOT,
      photo: resolved!.record,
    });
    expect(dstCls.observation.leaf).toBe('off');

    console.info(
      `[verify 2.5 arch+opt1] clientFiles=${visited.size} runtimeDeps=${runtimeDeps.length} changedContracts=${changedContractFiles.length} opt1Utc=${rec.utc} sunEl=${cls.observation.sunElDeg.toFixed(2)}°`,
    );
  });
});
