/**
 * SunSpot Phase 3 Geodata module (browser-safe, zero runtime dependencies).
 *
 * Google Solar API `hourlyShade` (`bit (day - 1)` of band `hour` in raster `month - 1`)
 * is noted as a future optional benchmark once an API key is provisioned.
 */
export * from './types.ts';
export * from './crs.ts';
export * from './raymarch.ts';
export * from './groundTruth.ts';
export * from './plots.ts';
