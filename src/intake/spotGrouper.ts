import type { PhotoRecord, SpotCandidateGroup } from '@contracts/types';

export const DEFAULT_MAX_SPOT_DISTANCE_M = 15;
export const DEFAULT_MAX_HEADING_DIFF_DEG = 45;

const EARTH_RADIUS_M = 6_371_000;

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Great-circle haversine distance in metres between two WGS-84 coordinates. */
export function haversineDistanceM(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_M * c;
}

/** Shortest angular difference in degrees `[0, 180]` on a compass circle. */
export function angularDifferenceDeg(aDeg: number, bDeg: number): number {
  const diff = Math.abs((((aDeg - bDeg) % 360) + 540) % 360 - 180);
  return diff;
}

/** Circular mean of compass headings in degrees `[0, 360)`. */
export function circularMeanDeg(anglesDeg: readonly number[]): number | undefined {
  if (anglesDeg.length === 0) return undefined;
  let sinSum = 0;
  let cosSum = 0;
  for (const angle of anglesDeg) {
    const rad = toRad(angle);
    sinSum += Math.sin(rad);
    cosSum += Math.cos(rad);
  }
  if (Math.abs(sinSum) < 1e-12 && Math.abs(cosSum) < 1e-12) {
    return ((anglesDeg[0]! % 360) + 360) % 360;
  }
  const mean = (Math.atan2(sinSum, cosSum) * 180) / Math.PI;
  return ((mean % 360) + 360) % 360;
}

type MutableCluster = {
  records: PhotoRecord[];
  centerLat: number;
  centerLon: number;
  headings: number[];
  meanHeadingDeg?: number;
};

/**
 * Group accepted photos into candidate spots within `maxDistanceM` (default 15 m)
 * and compatible camera heading (`maxHeadingDiffDeg`, default 45 deg),
 * degrading cleanly to distance-only when heading is absent.
 */
export function groupPhotosIntoCandidateSpots(
  photos: readonly PhotoRecord[],
  options: { maxDistanceM?: number; maxHeadingDiffDeg?: number } = {},
): SpotCandidateGroup[] {
  const maxDistanceM = options.maxDistanceM ?? DEFAULT_MAX_SPOT_DISTANCE_M;
  const maxHeadingDiffDeg = options.maxHeadingDiffDeg ?? DEFAULT_MAX_HEADING_DIFF_DEG;

  const located = photos
    .filter(
      (p) =>
        p.lat !== undefined &&
        p.lon !== undefined &&
        Number.isFinite(p.lat) &&
        Number.isFinite(p.lon),
    )
    .slice()
    .sort((a, b) => a.utc.localeCompare(b.utc) || a.photoId.localeCompare(b.photoId));

  const clusters: MutableCluster[] = [];

  for (const photo of located) {
    const lat = photo.lat!;
    const lon = photo.lon!;
    let bestCluster: MutableCluster | undefined;
    let bestDistance = Infinity;

    for (const cluster of clusters) {
      const dist = haversineDistanceM(lat, lon, cluster.centerLat, cluster.centerLon);
      if (dist > maxDistanceM) continue;

      if (
        photo.headingDeg !== undefined &&
        cluster.meanHeadingDeg !== undefined &&
        angularDifferenceDeg(photo.headingDeg, cluster.meanHeadingDeg) > maxHeadingDiffDeg
      ) {
        continue;
      }

      if (dist < bestDistance) {
        bestDistance = dist;
        bestCluster = cluster;
      }
    }

    if (bestCluster) {
      bestCluster.records.push(photo);
      const n = bestCluster.records.length;
      bestCluster.centerLat =
        bestCluster.records.reduce((sum, r) => sum + r.lat!, 0) / n;
      bestCluster.centerLon =
        bestCluster.records.reduce((sum, r) => sum + r.lon!, 0) / n;
      if (photo.headingDeg !== undefined) {
        bestCluster.headings.push(photo.headingDeg);
        bestCluster.meanHeadingDeg = circularMeanDeg(bestCluster.headings);
      }
    } else {
      clusters.push({
        records: [photo],
        centerLat: lat,
        centerLon: lon,
        headings: photo.headingDeg !== undefined ? [photo.headingDeg] : [],
        meanHeadingDeg: photo.headingDeg,
      });
    }
  }

  return clusters.map((cluster, index) => ({
    groupId: `spot-${index + 1}`,
    photoIds: cluster.records.map((r) => r.photoId),
    centerLat: Number(cluster.centerLat.toFixed(6)),
    centerLon: Number(cluster.centerLon.toFixed(6)),
    meanHeadingDeg:
      cluster.meanHeadingDeg !== undefined
        ? Number(cluster.meanHeadingDeg.toFixed(1))
        : undefined,
  }));
}
