/**
 * Fetches building footprints within ±2100 m of the spots in `data/test-spots.json`
 * from NRCan Automatically Extracted Buildings (GeoParquet via HTTP Range + row-group
 * pruning with `hyparquet`), automatically falling back to OpenStreetMap Overpass API
 * if NRCan fails or returns 0 footprints inside the bounding box.
 *
 * Writes `data/geodata/clips/buildings.json` and prints ONLY anonymized telemetry
 * (source, fallbackReason, footprint count, nearest distance per spot — ZERO lat/lon).
 *
 * Usage: node tools/geo/fetchBuildings.ts [--force] [--radius=2100]
 */
import './_register.ts';
import fs from 'node:fs';
import {
  asyncBufferFromUrl,
  cachedAsyncBuffer,
  parquetMetadataAsync,
  parquetRead,
  type FileMetaData,
  type ParquetType,
  type RowGroup,
} from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import type {
  BuildingFootprint,
  BuildingFootprintCollection,
} from '../../src/geodata/types.ts';
import {
  BUILDINGS_PATH,
  loadTestSpots,
  writeBuildingFootprints,
  type LoadedSpot,
} from './io.ts';

const NRCAN_AEB_URL =
  'https://ftp.maps.canada.ca/pub/nrcan_rncan/extraction/auto_building/auto_building_opti_2/auto_building_opti_2.parquet';
const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
const REQUEST_TIMEOUT_MS = 35_000;

type BboxWgs84 = [number, number, number, number]; // [minLon, minLat, maxLon, maxLat]
type LatLonPt = { lat: number; lon: number };

function parseArgValue(prefix: string, fallback: number): number {
  const match = process.argv.find((a) => a.startsWith(prefix));
  if (!match) return fallback;
  const val = Number(match.slice(prefix.length));
  return Number.isFinite(val) && val > 0 ? val : fallback;
}

function bboxesOverlap(
  aMinX: number,
  aMinY: number,
  aMaxX: number,
  aMaxY: number,
  b: BboxWgs84,
): boolean {
  return !(aMaxX < b[0] || aMinX > b[2] || aMaxY < b[1] || aMinY > b[3]);
}

function ringsOverlapBbox(
  rings: ReadonlyArray<ReadonlyArray<LatLonPt>>,
  bbox: BboxWgs84,
): boolean {
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const outer = rings[0];
  if (!outer || outer.length < 3) return false;
  for (const pt of outer) {
    if (pt.lon < minLon) minLon = pt.lon;
    if (pt.lon > maxLon) maxLon = pt.lon;
    if (pt.lat < minLat) minLat = pt.lat;
    if (pt.lat > maxLat) maxLat = pt.lat;
  }
  return bboxesOverlap(minLon, minLat, maxLon, maxLat, bbox);
}

function decodeStatNumber(val: unknown, parquetType?: ParquetType): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'bigint') return Number(val);
  if (val instanceof Uint8Array) {
    const view = new DataView(val.buffer, val.byteOffset, val.byteLength);
    if (parquetType === 'DOUBLE' && val.byteLength >= 8) {
      const v = view.getFloat64(0, true);
      return Number.isFinite(v) ? v : null;
    }
    if ((parquetType === 'FLOAT' || val.byteLength === 4) && val.byteLength >= 4) {
      const v = view.getFloat32(0, true);
      return Number.isFinite(v) ? v : null;
    }
    if (val.byteLength >= 8) {
      const v = view.getFloat64(0, true);
      return Number.isFinite(v) ? v : null;
    }
  }
  return null;
}

function extractRowGroupBbox(rg: RowGroup): [number, number, number, number] | null {
  let xmin: number | null = null;
  let xmax: number | null = null;
  let ymin: number | null = null;
  let ymax: number | null = null;

  for (const col of rg.columns) {
    const meta = col.meta_data;
    if (!meta) continue;
    const path = meta.path_in_schema;
    const leaf = path[path.length - 1]?.toLowerCase() ?? '';
    const parent = path.length >= 2 ? path[path.length - 2]?.toLowerCase() ?? '' : '';

    if (leaf === 'geometry' && meta.geospatial_statistics?.bbox) {
      const gb = meta.geospatial_statistics.bbox;
      if (
        Number.isFinite(gb.xmin) &&
        Number.isFinite(gb.ymin) &&
        Number.isFinite(gb.xmax) &&
        Number.isFinite(gb.ymax)
      ) {
        xmin = xmin === null ? gb.xmin : Math.max(xmin, gb.xmin);
        ymin = ymin === null ? gb.ymin : Math.max(ymin, gb.ymin);
        xmax = xmax === null ? gb.xmax : Math.min(xmax, gb.xmax);
        ymax = ymax === null ? gb.ymax : Math.min(ymax, gb.ymax);
      }
    }

    if (
      (parent.includes('bbox') || leaf === 'xmin' || leaf === 'xmax' || leaf === 'ymin' || leaf === 'ymax') &&
      meta.statistics
    ) {
      const minVal = decodeStatNumber(
        meta.statistics.min_value !== undefined ? meta.statistics.min_value : meta.statistics.min,
        meta.type,
      );
      const maxVal = decodeStatNumber(
        meta.statistics.max_value !== undefined ? meta.statistics.max_value : meta.statistics.max,
        meta.type,
      );
      if (leaf === 'xmin' && minVal !== null) {
        xmin = xmin === null ? minVal : Math.min(xmin, minVal);
      } else if (leaf === 'xmax' && maxVal !== null) {
        xmax = xmax === null ? maxVal : Math.max(xmax, maxVal);
      } else if (leaf === 'ymin' && minVal !== null) {
        ymin = ymin === null ? minVal : Math.min(ymin, minVal);
      } else if (leaf === 'ymax' && maxVal !== null) {
        ymax = ymax === null ? maxVal : Math.max(ymax, maxVal);
      }
    }
  }

  if (xmin === null || xmax === null || ymin === null || ymax === null) {
    return null;
  }
  return [xmin, ymin, xmax, ymax];
}

type WkbCursor = {
  view: DataView;
  offset: number;
};

function parseWkbHeader(cursor: WkbCursor): {
  littleEndian: boolean;
  geomType: number;
  dim: number;
} {
  const byteOrder = cursor.view.getUint8(cursor.offset++);
  const littleEndian = byteOrder === 1;
  const rawType = cursor.view.getUint32(cursor.offset, littleEndian);
  cursor.offset += 4;

  // Handle both EWKB flags (0x80000000 Z, 0x40000000 M, 0x20000000 SRID) and ISO WKB (1000/2000/3000)
  const isEwkb = (rawType & 0xe0000000) !== 0;
  let geomType: number;
  let dim = 2;
  if (isEwkb) {
    const hasZ = (rawType & 0x80000000) !== 0;
    const hasM = (rawType & 0x40000000) !== 0;
    const hasSrid = (rawType & 0x20000000) !== 0;
    geomType = rawType & 0x1fffffff;
    if (hasZ) dim++;
    if (hasM) dim++;
    if (hasSrid) cursor.offset += 4;
  } else {
    geomType = rawType % 1000;
    const isoFlag = Math.floor(rawType / 1000);
    if (isoFlag === 1 || isoFlag === 2) dim = 3;
    else if (isoFlag === 3) dim = 4;
  }

  return { littleEndian, geomType, dim };
}

function readWkbPolygonRings(
  cursor: WkbCursor,
  littleEndian: boolean,
  dim: number,
): Array<Array<LatLonPt>> {
  const ringCount = cursor.view.getUint32(cursor.offset, littleEndian);
  cursor.offset += 4;
  const rings: Array<Array<LatLonPt>> = [];
  for (let r = 0; r < ringCount; r++) {
    const ptCount = cursor.view.getUint32(cursor.offset, littleEndian);
    cursor.offset += 4;
    const pts: LatLonPt[] = [];
    for (let i = 0; i < ptCount; i++) {
      const lon = cursor.view.getFloat64(cursor.offset, littleEndian);
      const lat = cursor.view.getFloat64(cursor.offset + 8, littleEndian);
      cursor.offset += dim * 8;
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        pts.push({ lat, lon });
      }
    }
    if (pts.length >= 3) rings.push(pts);
  }
  return rings;
}

/**
 * Parses WKB/EWKB (Polygon type 3, MultiPolygon type 6, little- or big-endian, 2D/Z/M/ZM/SRID)
 * or GeoJSON Polygon/MultiPolygon into an array of polygon ring sets.
 */
function parseGeometryPolygons(rawGeom: unknown): Array<Array<Array<LatLonPt>>> {
  if (!rawGeom) return [];

  if (rawGeom instanceof Uint8Array || rawGeom instanceof ArrayBuffer) {
    const bytes = rawGeom instanceof Uint8Array ? rawGeom : new Uint8Array(rawGeom);
    if (bytes.byteLength < 9) return [];
    const cursor: WkbCursor = {
      view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      offset: 0,
    };
    const { littleEndian, geomType, dim } = parseWkbHeader(cursor);
    if (geomType === 3) {
      const rings = readWkbPolygonRings(cursor, littleEndian, dim);
      return rings.length > 0 ? [rings] : [];
    }
    if (geomType === 6) {
      const polyCount = cursor.view.getUint32(cursor.offset, littleEndian);
      cursor.offset += 4;
      const polys: Array<Array<Array<LatLonPt>>> = [];
      for (let p = 0; p < polyCount; p++) {
        const sub = parseWkbHeader(cursor);
        if (sub.geomType === 3) {
          const rings = readWkbPolygonRings(cursor, sub.littleEndian, sub.dim);
          if (rings.length > 0) polys.push(rings);
        }
      }
      return polys;
    }
    return [];
  }

  if (typeof rawGeom === 'object' && rawGeom !== null && 'type' in rawGeom && 'coordinates' in rawGeom) {
    const gj = rawGeom as { type: string; coordinates: unknown };
    const toRings = (coords: number[][][]): Array<Array<LatLonPt>> =>
      coords
        .map((ring) =>
          ring
            .filter((pt) => pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
            .map((pt) => ({ lat: pt[1]!, lon: pt[0]! })),
        )
        .filter((ring) => ring.length >= 3);

    if (gj.type === 'Polygon' && Array.isArray(gj.coordinates)) {
      const rings = toRings(gj.coordinates as number[][][]);
      return rings.length > 0 ? [rings] : [];
    }
    if (gj.type === 'MultiPolygon' && Array.isArray(gj.coordinates)) {
      return (gj.coordinates as number[][][][])
        .map(toRings)
        .filter((rings) => rings.length > 0);
    }
  }

  return [];
}

function collectTopLevelColumns(metadata: FileMetaData): Set<string> {
  const names = new Set<string>();
  const root = metadata.schema[0];
  if (!root || !root.num_children) {
    for (const el of metadata.schema) {
      if (el.name) names.add(el.name);
    }
    return names;
  }
  let idx = 1;
  for (let c = 0; c < root.num_children && idx < metadata.schema.length; c++) {
    const el = metadata.schema[idx]!;
    names.add(el.name);
    idx += 1 + (el.num_children ?? 0);
  }
  return names;
}

function toPropValue(v: unknown): string | number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') return v;
  return String(v);
}

async function fetchFromNrcanAeb(bbox: BboxWgs84): Promise<{
  footprints: BuildingFootprint[];
  rowGroupsTotal: number;
  rowGroupsScanned: number;
}> {
  const timedFetch: typeof globalThis.fetch = (input, init) => {
    const signal = init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return globalThis.fetch(input, { ...init, signal });
  };

  const remoteFile = await asyncBufferFromUrl({
    url: NRCAN_AEB_URL,
    fetch: timedFetch,
  });
  const file = cachedAsyncBuffer(remoteFile);
  const metadata = await parquetMetadataAsync(file);

  const availableCols = collectTopLevelColumns(metadata);
  const wantedCols = [
    'geometry',
    'geometry_bbox',
    'feature_id',
    'heightmin',
    'heightmax',
    'bldgarea',
    'acqtech_en',
    'datemin',
    'datemax',
  ].filter((c) => availableCols.has(c));

  if (!wantedCols.includes('geometry')) {
    throw new Error('NRCan AEB Parquet schema missing "geometry" column.');
  }

  const candidateGroups: Array<{ index: number; rowStart: number; rowEnd: number }> = [];
  let rowOffset = 0;
  for (let i = 0; i < metadata.row_groups.length; i++) {
    const rg = metadata.row_groups[i]!;
    const nRows = Number(rg.num_rows);
    const rgStart = rowOffset;
    const rgEnd = rgStart + nRows;
    rowOffset = rgEnd;

    const rgBox = extractRowGroupBbox(rg);
    if (!rgBox || bboxesOverlap(rgBox[0], rgBox[1], rgBox[2], rgBox[3], bbox)) {
      candidateGroups.push({ index: i, rowStart: rgStart, rowEnd: rgEnd });
    }
  }

  console.log(
    `[nrcan-aeb] Metadata loaded (${metadata.row_groups.length} row groups); ${candidateGroups.length} intersect bounding box.`,
  );

  const footprints: BuildingFootprint[] = [];
  for (const grp of candidateGroups) {
    let rows: Array<Record<string, unknown>> = [];
    await parquetRead({
      file,
      metadata,
      columns: wantedCols,
      rowStart: grp.rowStart,
      rowEnd: grp.rowEnd,
      compressors,
      rowFormat: 'object',
      parsers: {
        geometryFromBytes: (bytes: Uint8Array) => bytes,
      },
      onComplete: (result) => {
        rows = result;
      },
    });

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx]!;
      const rBox = row.geometry_bbox as
        | { xmin?: number; ymin?: number; xmax?: number; ymax?: number }
        | undefined;
      if (
        rBox &&
        typeof rBox.xmin === 'number' &&
        typeof rBox.ymin === 'number' &&
        typeof rBox.xmax === 'number' &&
        typeof rBox.ymax === 'number' &&
        !bboxesOverlap(rBox.xmin, rBox.ymin, rBox.xmax, rBox.ymax, bbox)
      ) {
        continue;
      }

      const polys = parseGeometryPolygons(row.geometry);
      const baseId = toPropValue(row.feature_id) ?? `nrcan-${grp.index}-${rIdx}`;
      const props: Record<string, string | number | null> = {};
      for (const key of ['feature_id', 'heightmin', 'heightmax', 'bldgarea', 'acqtech_en', 'datemin', 'datemax']) {
        if (key in row) props[key] = toPropValue(row[key]);
      }

      polys.forEach((rings, pIdx) => {
        if (!ringsOverlapBbox(rings, bbox)) return;
        footprints.push({
          id: polys.length > 1 ? `${String(baseId)}-${pIdx}` : String(baseId),
          source: 'nrcan-aeb',
          rings,
          properties: props,
        });
      });
    }
  }

  return {
    footprints,
    rowGroupsTotal: metadata.row_groups.length,
    rowGroupsScanned: candidateGroups.length,
  };
}

type OverpassElement =
  | { type: 'node'; id: number; lat: number; lon: number }
  | { type: 'way'; id: number; nodes?: number[]; tags?: Record<string, string> }
  | {
      type: 'relation';
      id: number;
      members?: Array<{ type: string; ref: number; role: string }>;
      tags?: Record<string, string>;
    };

function stitchWaysIntoRings(
  wayNodeLists: ReadonlyArray<ReadonlyArray<number>>,
  nodesById: ReadonlyMap<number, LatLonPt>,
): Array<Array<LatLonPt>> {
  const closedRings: Array<Array<LatLonPt>> = [];
  const openChains: Array<number[]> = [];

  for (const rawNodes of wayNodeLists) {
    if (rawNodes.length < 2) continue;
    if (rawNodes.length >= 4 && rawNodes[0] === rawNodes[rawNodes.length - 1]) {
      const pts = rawNodes.map((id) => nodesById.get(id)).filter((p): p is LatLonPt => Boolean(p));
      if (pts.length >= 3) closedRings.push(pts);
    } else {
      openChains.push([...rawNodes]);
    }
  }

  while (openChains.length > 0) {
    const current = openChains.shift()!;
    let stitched = true;
    while (stitched && current[0] !== current[current.length - 1]) {
      stitched = false;
      const tail = current[current.length - 1]!;
      for (let i = 0; i < openChains.length; i++) {
        const cand = openChains[i]!;
        if (cand[0] === tail) {
          current.push(...cand.slice(1));
          openChains.splice(i, 1);
          stitched = true;
          break;
        }
        if (cand[cand.length - 1] === tail) {
          current.push(...cand.slice(0, -1).reverse());
          openChains.splice(i, 1);
          stitched = true;
          break;
        }
      }
    }
    if (current.length >= 3) {
      const pts = current.map((id) => nodesById.get(id)).filter((p): p is LatLonPt => Boolean(p));
      if (pts.length >= 3) closedRings.push(pts);
    }
  }

  return closedRings;
}

async function fetchFromOsmOverpass(bbox: BboxWgs84): Promise<BuildingFootprint[]> {
  const [w, s, e, n] = bbox;
  const query = `[out:json][timeout:25];(way["building"](${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)});relation["building"](${s.toFixed(6)},${w.toFixed(6)},${n.toFixed(6)},${e.toFixed(6)}););out body;>;out skel qt;`;

  const res = await globalThis.fetch(OVERPASS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'User-Agent': 'SunSpot-Geodata/0.1 (local offline tool)',
    },
    body: new URLSearchParams({ data: query }).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`OSM Overpass HTTP ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as { elements?: OverpassElement[] };
  const elements = json.elements ?? [];

  const nodesById = new Map<number, LatLonPt>();
  const waysById = new Map<number, Extract<OverpassElement, { type: 'way' }>>();
  const relMemberWays = new Set<number>();

  for (const el of elements) {
    if (el.type === 'node') {
      nodesById.set(el.id, { lat: el.lat, lon: el.lon });
    } else if (el.type === 'way') {
      waysById.set(el.id, el);
    } else if (el.type === 'relation' && el.members) {
      for (const m of el.members) {
        if (m.type === 'way') relMemberWays.add(m.ref);
      }
    }
  }

  const footprints: BuildingFootprint[] = [];

  for (const el of elements) {
    if (el.type === 'way' && el.tags?.building && !relMemberWays.has(el.id)) {
      const rings = stitchWaysIntoRings([el.nodes ?? []], nodesById);
      if (rings.length > 0 && ringsOverlapBbox(rings, bbox)) {
        const props: Record<string, string | number | null> = {
          osm_id: el.id,
          building: el.tags.building,
        };
        if (el.tags.height) props.height = el.tags.height;
        if (el.tags['building:levels']) props.levels = el.tags['building:levels'];
        footprints.push({
          id: `osm-way-${el.id}`,
          source: 'osm',
          rings,
          properties: props,
        });
      }
    } else if (el.type === 'relation' && el.tags?.building && el.members) {
      const outerWayNodes: number[][] = [];
      const innerWayNodes: number[][] = [];
      for (const m of el.members) {
        if (m.type !== 'way') continue;
        const wEl = waysById.get(m.ref);
        if (!wEl?.nodes) continue;
        if (m.role === 'inner') innerWayNodes.push(wEl.nodes);
        else outerWayNodes.push(wEl.nodes);
      }
      const outerRings = stitchWaysIntoRings(outerWayNodes, nodesById);
      const innerRings = stitchWaysIntoRings(innerWayNodes, nodesById);
      for (let i = 0; i < outerRings.length; i++) {
        const rings = i === 0 ? [outerRings[i]!, ...innerRings] : [outerRings[i]!];
        if (!ringsOverlapBbox(rings, bbox)) continue;
        footprints.push({
          id: outerRings.length > 1 ? `osm-rel-${el.id}-${i}` : `osm-rel-${el.id}`,
          source: 'osm',
          rings,
          properties: {
            osm_id: el.id,
            building: el.tags.building,
          },
        });
      }
    }
  }

  return footprints;
}

function minDistanceToFootprintsM(
  spot: LoadedSpot,
  footprints: readonly BuildingFootprint[],
  latLonToEnuFn: (lat: number, lon: number, aLat: number, aLon: number) => { eastM: number; northM: number },
): number | null {
  if (footprints.length === 0) return null;
  let bestDistSq = Infinity;
  for (const fp of footprints) {
    const outer = fp.rings[0];
    if (!outer || outer.length < 3) continue;
    const pts = outer.map((pt) => latLonToEnuFn(pt.lat, pt.lon, spot.lat, spot.lon));
    // Check inside polygon quickly
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[j]!;
      const b = pts[i]!;
      if ((b.northM > 0 !== a.northM > 0) && 0 < ((a.eastM - b.eastM) * (0 - b.northM)) / (a.northM - b.northM) + b.eastM) {
        inside = !inside;
      }
      const dx = a.eastM - b.eastM;
      const dy = a.northM - b.northM;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq > 1e-12 ? Math.max(0, Math.min(1, (-b.eastM * dx - b.northM * dy) / lenSq)) : 0;
      const px = b.eastM + t * dx;
      const py = b.northM + t * dy;
      const dSq = px * px + py * py;
      if (dSq < bestDistSq) bestDistSq = dSq;
    }
    if (inside) return 0;
  }
  return Number.isFinite(bestDistSq) ? Math.sqrt(bestDistSq) : null;
}

async function main(): Promise<void> {
  const force = process.argv.includes('--force');
  const radiusM = parseArgValue('--radius=', 2100);

  if (!force && fs.existsSync(BUILDINGS_PATH)) {
    console.log(
      `[skip] ${BUILDINGS_PATH} already cached (use --force to re-fetch).`,
    );
    return;
  }

  const spots = loadTestSpots();
  const { enuToLatLon, latLonToEnu } = await import('../../src/geodata/crs.ts');
  const anchorLat = spots.reduce((s, p) => s + p.lat, 0) / spots.length;
  const anchorLon = spots.reduce((s, p) => s + p.lon, 0) / spots.length;

  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (const sp of spots) {
    const enu = latLonToEnu(sp.lat, sp.lon, anchorLat, anchorLon);
    if (enu.eastM < minE) minE = enu.eastM;
    if (enu.eastM > maxE) maxE = enu.eastM;
    if (enu.northM < minN) minN = enu.northM;
    if (enu.northM > maxN) maxN = enu.northM;
  }

  const eMin = minE - radiusM;
  const eMax = maxE + radiusM;
  const nMin = minN - radiusM;
  const nMax = maxN + radiusM;

  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  const sampleSteps = 8;
  for (let i = 0; i <= sampleSteps; i++) {
    const frac = i / sampleSteps;
    const e = eMin + frac * (eMax - eMin);
    const n = nMin + frac * (nMax - nMin);
    for (const [pe, pn] of [
      [e, nMin],
      [e, nMax],
      [eMin, n],
      [eMax, n],
    ] as const) {
      const ll = enuToLatLon(pe, pn, anchorLat, anchorLon);
      if (ll.lonDeg < minLon) minLon = ll.lonDeg;
      if (ll.lonDeg > maxLon) maxLon = ll.lonDeg;
      if (ll.latDeg < minLat) minLat = ll.latDeg;
      if (ll.latDeg > maxLat) maxLat = ll.latDeg;
    }
  }
  const bbox: BboxWgs84 = [
    Number(minLon.toFixed(6)),
    Number(minLat.toFixed(6)),
    Number(maxLon.toFixed(6)),
    Number(maxLat.toFixed(6)),
  ];

  console.log(
    `Fetching building footprints within ±${radiusM} m for ${spots.length} anonymized test spots (${spots.map((s) => s.id).join(', ')})...`,
  );

  let collection: BuildingFootprintCollection;
  let fallbackReason: string | undefined;

  try {
    const nrcan = await fetchFromNrcanAeb(bbox);
    if (nrcan.footprints.length > 0) {
      collection = {
        source: 'nrcan-aeb',
        datasetUrl: NRCAN_AEB_URL,
        fetchedAtUtc: new Date().toISOString(),
        bboxWgs84: bbox,
        footprints: nrcan.footprints,
      };
    } else {
      fallbackReason = `0 footprints in NRCan AEB for spot bounding box (scanned ${nrcan.rowGroupsScanned}/${nrcan.rowGroupsTotal} row groups)`;
    }
  } catch (err) {
    fallbackReason = `NRCan AEB fetch failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  if (fallbackReason) {
    console.log(`[fallback] ${fallbackReason}; querying OSM Overpass...`);
    const osmFootprints = await fetchFromOsmOverpass(bbox);
    collection = {
      source: 'osm',
      fallbackReason,
      datasetUrl: OVERPASS_URL,
      fetchedAtUtc: new Date().toISOString(),
      bboxWgs84: bbox,
      footprints: osmFootprints,
    };
  }

  const savedPath = writeBuildingFootprints(collection!);
  console.log(
    `[done] Saved ${collection!.footprints.length} footprints (source: ${collection!.source}${collection!.fallbackReason ? `, fallback: ${collection!.fallbackReason}` : ''}) -> ${savedPath}`,
  );
  for (const sp of spots) {
    const dM = minDistanceToFootprintsM(sp, collection!.footprints, latLonToEnu);
    console.log(
      `  spot ${sp.id}: nearest building = ${dM !== null ? `${dM.toFixed(2)} m` : 'none within bbox'}`,
    );
  }
}

main().catch((err: unknown) => {
  console.error('fetchBuildings failed:', err);
  process.exitCode = 1;
});
