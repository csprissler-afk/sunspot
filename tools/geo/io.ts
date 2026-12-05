import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Spot } from '../../contracts/types.ts';
import type {
  BareAllYearZonesCollection,
  BuildingFootprintCollection,
  GroundTruthEntry,
  SurfaceGrid,
} from '../../src/geodata/types.ts';

export const WORKSPACE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

export const DATA_DIR = path.join(WORKSPACE_ROOT, 'data');
export const GEODATA_DIR = path.join(DATA_DIR, 'geodata');
export const CLIPS_DIR = path.join(GEODATA_DIR, 'clips');
export const REPORTS_DIR = path.join(GEODATA_DIR, 'reports');
export const BUILDINGS_PATH = path.join(CLIPS_DIR, 'buildings.json');
export const TEST_SPOTS_PATH = path.join(DATA_DIR, 'test-spots.json');
export const GROUND_TRUTH_PATH = path.join(DATA_DIR, 'ground-truth.json');
export const BARE_ALL_YEAR_ZONES_PATH = path.join(DATA_DIR, 'bare-all-year-zones.json');

export type SpotPlacementMetadata = {
  anchorLabel?: string;
  anchorLat: number;
  anchorLon: number;
  mode: 'cartesian' | 'polar' | 'trilateration';
  eastM: number;
  northM: number;
  distanceM?: number;
  bearingDeg?: number;
  anchorBLabel?: string;
  anchorBLat?: number;
  anchorBLon?: number;
  distAM?: number;
  distBM?: number;
  chosenSide?: 'left' | 'right';
};

export type RawTestSpotEntry = {
  id: string;
  label?: string;
  lat: number;
  lon: number;
  originalLat?: number;
  originalLon?: number;
  elevM?: number;
  tz?: string;
  heightAboveGroundM?: number;
  placement?: SpotPlacementMetadata;
};

export type RawTestSpotsFile = {
  notes?: string;
  tz?: string;
  spots: RawTestSpotEntry[];
};

export type LoadedSpot = Spot & {
  label: string;
  originalLat: number;
  originalLon: number;
  placement?: SpotPlacementMetadata;
};

/** Loads private test spots from gitignored `data/test-spots.json`. */
export function loadTestSpots(filePath = TEST_SPOTS_PATH): LoadedSpot[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Missing ${filePath}. Ensure gitignored data/test-spots.json is present.`,
    );
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RawTestSpotsFile;
  const defaultTz = raw.tz ?? 'America/Toronto';
  if (!Array.isArray(raw.spots) || raw.spots.length === 0) {
    throw new Error(`No spots found in ${filePath}.`);
  }
  return raw.spots.map((s) => ({
    id: s.id,
    label: s.label ?? s.id,
    lat: s.lat,
    lon: s.lon,
    originalLat: s.originalLat ?? s.lat,
    originalLon: s.originalLon ?? s.lon,
    elevM: s.elevM,
    tz: s.tz ?? defaultTz,
    heightAboveGroundM: s.heightAboveGroundM ?? 0,
    ...(s.placement ? { placement: s.placement } : {}),
  }));
}

/**
 * Updates an existing spot by `id` or appends a new spot in gitignored `data/test-spots.json`
 * along with its offset-from-known-point `placement` provenance.
 */
export function upsertSpotWithOffset(
  input: {
    id: string;
    label?: string;
    lat: number;
    lon: number;
    placement: SpotPlacementMetadata;
    tz?: string;
    heightAboveGroundM?: number;
  },
  filePath = TEST_SPOTS_PATH,
): LoadedSpot[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing ${filePath}.`);
  }
  const id = input.id.trim();
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(
      `Invalid spot id "${input.id}"; expected alphanumeric, dash, or underscore characters.`,
    );
  }
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lon)) {
    throw new Error('Spot lat and lon must be finite numbers.');
  }

  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RawTestSpotsFile;
  const latFixed = Number(input.lat.toFixed(7));
  const lonFixed = Number(input.lon.toFixed(7));
  const placementFixed: SpotPlacementMetadata = {
    ...input.placement,
    anchorLat: Number(input.placement.anchorLat.toFixed(7)),
    anchorLon: Number(input.placement.anchorLon.toFixed(7)),
    eastM: Number(input.placement.eastM.toFixed(3)),
    northM: Number(input.placement.northM.toFixed(3)),
    ...(input.placement.distanceM !== undefined
      ? { distanceM: Number(input.placement.distanceM.toFixed(3)) }
      : {}),
    ...(input.placement.bearingDeg !== undefined
      ? { bearingDeg: Number(input.placement.bearingDeg.toFixed(2)) }
      : {}),
    ...(input.placement.anchorBLat !== undefined
      ? { anchorBLat: Number(input.placement.anchorBLat.toFixed(7)) }
      : {}),
    ...(input.placement.anchorBLon !== undefined
      ? { anchorBLon: Number(input.placement.anchorBLon.toFixed(7)) }
      : {}),
    ...(input.placement.distAM !== undefined
      ? { distAM: Number(input.placement.distAM.toFixed(3)) }
      : {}),
    ...(input.placement.distBM !== undefined
      ? { distBM: Number(input.placement.distBM.toFixed(3)) }
      : {}),
  };

  const existingIdx = raw.spots.findIndex((s) => s.id === id);
  if (existingIdx >= 0) {
    const prev = raw.spots[existingIdx]!;
    raw.spots[existingIdx] = {
      ...prev,
      label: input.label?.trim() || prev.label || id,
      originalLat: Number((prev.originalLat ?? prev.lat).toFixed(7)),
      originalLon: Number((prev.originalLon ?? prev.lon).toFixed(7)),
      lat: latFixed,
      lon: lonFixed,
      placement: placementFixed,
    };
  } else {
    raw.spots.push({
      id,
      label: input.label?.trim() || id,
      lat: latFixed,
      lon: lonFixed,
      originalLat: latFixed,
      originalLon: lonFixed,
      tz: input.tz ?? raw.tz ?? 'America/Toronto',
      heightAboveGroundM: input.heightAboveGroundM ?? 0,
      placement: placementFixed,
    });
  }

  fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));
  return loadTestSpots(filePath);
}

/**
 * Updates coordinates in gitignored `data/test-spots.json` while preserving
 * each spot's original phone GPS position under `originalLat`/`originalLon`.
 */
export function saveUpdatedTestSpots(
  updates: ReadonlyArray<{ id: string; lat: number; lon: number }>,
  filePath = TEST_SPOTS_PATH,
): LoadedSpot[] {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing ${filePath}.`);
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RawTestSpotsFile;
  const byId = new Map(updates.map((u) => [u.id, u]));

  raw.spots = raw.spots.map((s) => {
    const upd = byId.get(s.id);
    if (!upd) return s;
    const origLat = s.originalLat ?? s.lat;
    const origLon = s.originalLon ?? s.lon;
    return {
      ...s,
      originalLat: Number(origLat.toFixed(7)),
      originalLon: Number(origLon.toFixed(7)),
      lat: Number(upd.lat.toFixed(7)),
      lon: Number(upd.lon.toFixed(7)),
    };
  });

  fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));
  return loadTestSpots(filePath);
}

export type ClipMeta = Omit<SurfaceGrid, 'data'> & {
  clipName: string;
  sourceUrl: string;
  fetchedAtUtc: string;
  epsgWindow: [number, number, number, number];
};

/** Writes a `SurfaceGrid` to `data/geodata/clips/<clipName>.meta.json` + `.f32`. */
export function writeSurfaceClip(
  clipName: string,
  grid: SurfaceGrid,
  extra: { sourceUrl: string; epsgWindow: [number, number, number, number] },
  dir = CLIPS_DIR,
): { metaPath: string; binPath: string } {
  fs.mkdirSync(dir, { recursive: true });
  const metaPath = path.join(dir, `${clipName}.meta.json`);
  const binPath = path.join(dir, `${clipName}.f32`);

  const f32 =
    grid.data instanceof Float32Array ? grid.data : Float32Array.from(grid.data);
  const buf = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);

  const meta: ClipMeta = {
    clipName,
    width: grid.width,
    height: grid.height,
    cellSizeM: grid.cellSizeM,
    originXM: grid.originXM,
    originYM: grid.originYM,
    anchorLat: grid.anchorLat,
    anchorLon: grid.anchorLon,
    crs: grid.crs,
    nodataValue: grid.nodataValue,
    datasetId: grid.datasetId,
    sourceUrl: extra.sourceUrl,
    fetchedAtUtc: new Date().toISOString(),
    epsgWindow: extra.epsgWindow,
  };

  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  fs.writeFileSync(binPath, buf);
  return { metaPath, binPath };
}

/** Reads a `SurfaceGrid` clip from `data/geodata/clips/<clipName>.{meta.json,f32}`. */
export function readSurfaceClip(clipName: string, dir = CLIPS_DIR): SurfaceGrid {
  const metaPath = path.join(dir, `${clipName}.meta.json`);
  const binPath = path.join(dir, `${clipName}.f32`);
  if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) {
    throw new Error(
      `Missing surface clip "${clipName}" in ${dir}. Run "node tools/geo/fetchClips.ts" first.`,
    );
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ClipMeta;
  const raw = fs.readFileSync(binPath);
  const expectedBytes = meta.width * meta.height * 4;
  if (raw.byteLength !== expectedBytes) {
    throw new Error(
      `Corrupt clip "${clipName}": expected ${expectedBytes} bytes, got ${raw.byteLength}.`,
    );
  }
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const data = new Float32Array(copy.buffer);
  return {
    width: meta.width,
    height: meta.height,
    cellSizeM: meta.cellSizeM,
    originXM: meta.originXM,
    originYM: meta.originYM,
    anchorLat: meta.anchorLat,
    anchorLon: meta.anchorLon,
    crs: meta.crs,
    nodataValue: meta.nodataValue,
    datasetId: meta.datasetId,
    data,
  };
}

export type GroundTruthFile = {
  notes?: string;
  entries: GroundTruthEntry[];
};

export function loadGroundTruthEntries(filePath = GROUND_TRUTH_PATH): GroundTruthEntry[] {
  if (!fs.existsSync(filePath)) return [];
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as
    | GroundTruthFile
    | GroundTruthEntry[];
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed.entries) ? parsed.entries : [];
}

export function saveGroundTruthEntries(
  entries: readonly GroundTruthEntry[],
  filePath = GROUND_TRUTH_PATH,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: GroundTruthFile = {
    notes: 'Private observed clear-day sun arrival/departure logs (gitignored).',
    entries: [...entries],
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
}

export function writeBuildingFootprints(
  collection: BuildingFootprintCollection,
  filePath = BUILDINGS_PATH,
): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(collection, null, 2));
  return filePath;
}

export function readBuildingFootprints(
  filePath = BUILDINGS_PATH,
): BuildingFootprintCollection | null {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as BuildingFootprintCollection;
}

export function readBareAllYearZones(
  filePath = BARE_ALL_YEAR_ZONES_PATH,
): BareAllYearZonesCollection {
  if (!fs.existsSync(filePath)) {
    return { zones: [], sectors: [] };
  }
  const parsed = JSON.parse(
    fs.readFileSync(filePath, 'utf8'),
  ) as Partial<BareAllYearZonesCollection>;
  return {
    zones: Array.isArray(parsed.zones) ? parsed.zones : [],
    sectors: Array.isArray(parsed.sectors) ? parsed.sectors : [],
    ...(parsed.updatedAtUtc ? { updatedAtUtc: parsed.updatedAtUtc } : {}),
  };
}

export function saveBareAllYearZones(
  collection: BareAllYearZonesCollection,
  filePath = BARE_ALL_YEAR_ZONES_PATH,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: BareAllYearZonesCollection = {
    zones: [...collection.zones],
    sectors: [...collection.sectors],
    updatedAtUtc: new Date().toISOString(),
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
}
