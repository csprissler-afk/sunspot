import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OccluderKind } from '@contracts/types';
import {
  describeHeadingPlain,
  extractCameraOrientationFromEvent,
  requestCompassPermissionIfNeeded,
} from '../orientation';
import {
  computeSunLockOffsetDeg,
  DEFAULT_PEC_MAGNETIC_DECLINATION_DEG,
  GROWING_SEASON_SUN_ARC_DEG,
  processSkyScan,
  wrap360,
  type SkyScanPoint,
  type SkyScanResult,
  type SkyScanSample,
  type SkyScanSpanTag,
  type SunLockCalibration,
} from '../skyScan';
import type { CameraOrientationSnapshot } from '../types';

export type SkyScanCaptureProps = {
  spotId: string;
  lat: number;
  lon: number;
  tz?: string;
  initialDeclinationDeg?: number;
  onComplete: (result: SkyScanResult) => void;
  onCancel: () => void;
};

type OccluderChoice = {
  kind: OccluderKind;
  icon: string;
  label: string;
  badgeClass: string;
  strokeColor: string;
};

const OCCLUDER_CHOICES: readonly OccluderChoice[] = [
  {
    kind: 'vegetation',
    icon: '🌳',
    label: 'Live trees',
    badgeClass: 'skyscan-tag-vegetation',
    strokeColor: '#009E73',
  },
  {
    kind: 'bare_all_year',
    icon: '🪵',
    label: 'Dead trees — bare all year',
    badgeClass: 'skyscan-tag-bare',
    strokeColor: '#E69F00',
  },
  {
    kind: 'structure',
    icon: '🏠',
    label: 'House / wall',
    badgeClass: 'skyscan-tag-structure',
    strokeColor: '#0072B2',
  },
  {
    kind: 'terrain',
    icon: '⛰',
    label: 'Open / ground',
    badgeClass: 'skyscan-tag-terrain',
    strokeColor: '#56B4E9',
  },
];

function occluderColor(kind: OccluderKind): string {
  const found = OCCLUDER_CHOICES.find((c) => c.kind === kind);
  return found ? found.strokeColor : '#000000';
}

function clampInt(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * Tier C Sky Scan capture & Skyline Review Strip UI.
 * Supports continuous compass+tilt sweeps, manual points fallback,
 * 1-tap Sun Lock, heading nudge slider, and 4-class skyline span tagging.
 * Never renders or transmits raw GPS coordinates.
 */
export function SkyScanCapture({
  spotId,
  lat,
  lon,
  tz = 'America/Toronto',
  initialDeclinationDeg = DEFAULT_PEC_MAGNETIC_DECLINATION_DEG,
  onComplete,
  onCancel,
}: SkyScanCaptureProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recordingRef = useRef(false);
  const orientationAttachedRef = useRef(false);
  const mountedRef = useRef(true);

  const [step, setStep] = useState<'capture' | 'review'>('capture');
  const [cameraError, setCameraError] = useState<string | undefined>(undefined);
  const [orientation, setOrientation] = useState<CameraOrientationSnapshot>({});
  const [isRecording, setIsRecording] = useState(false);

  const [samples, setSamples] = useState<SkyScanSample[]>([]);
  const [manualPoints, setManualPoints] = useState<SkyScanPoint[]>([]);
  const [sunLock, setSunLock] = useState<SunLockCalibration | undefined>(undefined);
  const [sunLockMessage, setSunLockMessage] = useState<string | undefined>(undefined);
  const [headingNudgeDeg, setHeadingNudgeDeg] = useState(0);
  const [spanTags, setSpanTags] = useState<SkyScanSpanTag[]>([]);

  // Manual point entry state (desktop / jitter fallback)
  const [manualAzDeg, setManualAzDeg] = useState(180);
  const [manualElDeg, setManualElDeg] = useState(20);

  // Review-strip span selection
  const [spanStartDeg, setSpanStartDeg] = useState(90);
  const [spanEndDeg, setSpanEndDeg] = useState(270);

  useEffect(() => {
    recordingRef.current = isRecording;
  }, [isRecording]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleOrientation = useCallback((event: Event) => {
    const screenAngle =
      typeof window !== 'undefined' && window.screen?.orientation
        ? window.screen.orientation.angle
        : 0;
    const snap = extractCameraOrientationFromEvent(
      event as unknown as DeviceOrientationEvent,
      screenAngle,
    );
    if (!mountedRef.current) return;
    setOrientation(snap);

    if (
      recordingRef.current &&
      snap.headingDeg !== undefined &&
      snap.devicePitchDeg !== undefined
    ) {
      const nextSample: SkyScanSample = {
        headingDeg: snap.headingDeg,
        pitchDeg: Math.max(0, Math.min(90, snap.devicePitchDeg)),
        timestampMs: Date.now(),
      };
      setSamples((prev) => [...prev, nextSample]);
    }
  }, []);

  const attachOrientationListeners = useCallback(() => {
    if (typeof window === 'undefined' || orientationAttachedRef.current) return;
    window.addEventListener('deviceorientationabsolute', handleOrientation);
    window.addEventListener('deviceorientation', handleOrientation);
    orientationAttachedRef.current = true;
  }, [handleOrientation]);

  const detachOrientationListeners = useCallback(() => {
    if (typeof window === 'undefined' || !orientationAttachedRef.current) return;
    window.removeEventListener('deviceorientationabsolute', handleOrientation);
    window.removeEventListener('deviceorientation', handleOrientation);
    orientationAttachedRef.current = false;
  }, [handleOrientation]);

  const requestAndAttachCompassFromGesture = useCallback(() => {
    void requestCompassPermissionIfNeeded().then((granted) => {
      if (granted && mountedRef.current) {
        attachOrientationListeners();
      }
    });
  }, [attachOrientationListeners]);

  useEffect(() => {
    if (step !== 'capture') return;
    let active = true;

    async function startCamera() {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        if (active) {
          setCameraError(
            'Camera preview is unavailable here — you can still add skyline points manually below.',
          );
        }
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => undefined);
        }
      } catch {
        if (active) {
          setCameraError(
            'Camera permission was declined — use the manual point controls below to mark the skyline.',
          );
        }
      }
    }

    void startCamera();

    // Attach immediately when browser does not require an iOS 13+ user-gesture permission prompt.
    const orientationCtor =
      typeof window !== 'undefined'
        ? (
            window as unknown as {
              DeviceOrientationEvent?: { requestPermission?: () => Promise<string> };
            }
          ).DeviceOrientationEvent
        : undefined;
    if (orientationCtor && typeof orientationCtor.requestPermission !== 'function') {
      attachOrientationListeners();
    }

    return () => {
      active = false;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      detachOrientationListeners();
    };
  }, [step, attachOrientationListeners, detachOrientationListeners]);

  const captureUtc = useMemo(() => new Date().toISOString(), []);

  const result = useMemo(
    () =>
      processSkyScan({
        spotId,
        captureUtc,
        tz,
        samples,
        manualPoints,
        declinationDeg: initialDeclinationDeg,
        sunLock,
        headingNudgeDeg,
        spanTags,
      }),
    [
      spotId,
      captureUtc,
      tz,
      samples,
      manualPoints,
      initialDeclinationDeg,
      sunLock,
      headingNudgeDeg,
      spanTags,
    ],
  );

  const hasData = samples.length > 0 || manualPoints.length > 0;
  const sunArcPct = Math.round(result.sunArcCoverageRatio * 100);
  const liveHeading = orientation.headingDeg;
  const liveEl =
    orientation.devicePitchDeg !== undefined
      ? Math.max(0, Math.min(90, Math.round(orientation.devicePitchDeg)))
      : undefined;

  const displayHeading =
    liveHeading !== undefined
      ? Math.round(wrap360(liveHeading + (sunLock ? computeSunLockOffsetDeg(sunLock).offsetDeg : initialDeclinationDeg)))
      : undefined;
  const headingLabel = describeHeadingPlain(displayHeading);

  const handleToggleSweep = () => {
    requestAndAttachCompassFromGesture();
    setIsRecording((prev) => !prev);
  };

  const handleSunLock = () => {
    requestAndAttachCompassFromGesture();
    const observedHeading = liveHeading ?? manualAzDeg;
    const tapUtc = new Date().toISOString();
    const nextLock: SunLockCalibration = {
      observedSunHeadingDeg: observedHeading,
      tapUtc,
      lat,
      lon,
    };
    const info = computeSunLockOffsetDeg(nextLock);
    setSunLock(nextLock);
    setSunLockMessage(
      `Locked to the sun (${Math.round(info.trueSunAzDeg)}° true direction).`,
    );
  };

  const handleAddManualPoint = () => {
    if (liveHeading !== undefined) {
      const elDeg = liveEl ?? manualElDeg;
      setSamples((prev) => [
        ...prev,
        {
          headingDeg: wrap360(liveHeading),
          pitchDeg: Math.max(0, Math.min(90, elDeg)),
          timestampMs: Date.now(),
        },
      ]);
      return;
    }
    handleAddTypedPoint();
  };

  const handleAddTypedPoint = () => {
    setManualPoints((prev) => [
      ...prev,
      {
        azDeg: wrap360(manualAzDeg),
        elDeg: Math.max(0, Math.min(90, manualElDeg)),
        timestampMs: Date.now(),
      },
    ]);
  };

  const handleApplySpanTag = (occluder: OccluderKind) => {
    setSpanTags((prev) => [
      ...prev,
      {
        startAzDeg: wrap360(spanStartDeg),
        endAzDeg: wrap360(spanEndDeg),
        occluder,
      },
    ]);
  };

  const handleSelectWholeScan = () => {
    setSpanStartDeg(0);
    setSpanEndDeg(359);
  };

  const [sunStart, sunEnd] = GROWING_SEASON_SUN_ARC_DEG;

  if (step === 'review') {
    return (
      <section className="intake-card skyscan-root" aria-label="Review skyline">
        <h2 className="intake-heading">Tag your skyline</h2>
        <p className="intake-subcopy">
          Check the scanned horizon, shift left or right if needed, and tag trees or walls so
          winter sun passes through bare branches.
        </p>

        <div className="skyscan-strip-card">
          <div className="skyscan-strip-header">
            <span className="skyscan-label">360° Skyline ({result.totalMeasuredBins}° scanned)</span>
            <span className="intake-badge intake-badge-accent">
              Sun path: {sunArcPct}%
            </span>
          </div>

          <svg
            viewBox="0 0 360 116"
            className="skyscan-svg"
            role="img"
            aria-label="360 degree skyline profile showing sun path and scanned obstacles"
          >
            {/* Growing-season sun path highlight (55°–305°) */}
            <rect
              x={sunStart}
              y={4}
              width={sunEnd - sunStart}
              height={84}
              fill="#E69F00"
              fillOpacity={0.18}
            />
            {/* Selected tagging span highlight (1 or 2 SVG rects, wrap-safe) */}
            {spanStartDeg <= spanEndDeg ? (
              <rect
                x={spanStartDeg}
                y={4}
                width={Math.max(1, spanEndDeg - spanStartDeg + 1)}
                height={84}
                fill="#56B4E9"
                fillOpacity={0.22}
              />
            ) : (
              <>
                <rect
                  x={spanStartDeg}
                  y={4}
                  width={360 - spanStartDeg}
                  height={84}
                  fill="#56B4E9"
                  fillOpacity={0.22}
                />
                <rect
                  x={0}
                  y={4}
                  width={spanEndDeg + 1}
                  height={84}
                  fill="#56B4E9"
                  fillOpacity={0.22}
                />
              </>
            )}
            {/* Horizon baseline (0°) */}
            <line x1={0} y1={88} x2={360} y2={88} stroke="#000000" strokeWidth={1.5} />
            {/* Scanned elevation bars/trace (>= 2px stroke) */}
            {result.bins.map((b) => {
              if (b.elDeg === null) return null;
              const yTop = 88 - (b.elDeg / 90) * 80;
              return (
                <line
                  key={`bin-${b.azDeg}`}
                  x1={b.azDeg + 0.5}
                  y1={88}
                  x2={b.azDeg + 0.5}
                  y2={yTop}
                  stroke={occluderColor(b.occluder)}
                  strokeWidth={2}
                  strokeDasharray={b.occluder === 'bare_all_year' ? '3 2' : undefined}
                />
              );
            })}
            {/* Compass tick labels */}
            {[
              { x: 8, label: 'N' },
              { x: 90, label: 'E' },
              { x: 180, label: 'S' },
              { x: 270, label: 'W' },
              { x: 350, label: 'N' },
            ].map((tick, idx) => (
              <text
                key={idx}
                x={tick.x}
                y={109}
                textAnchor="middle"
                fontSize={15}
                fontWeight={700}
                fill="#000000"
              >
                {tick.label}
              </text>
            ))}
          </svg>
          <p className="skyscan-caption">
            Gold band = main growing-season sun path (East → South → West).
          </p>
        </div>

        <div className="skyscan-control-box">
          <label htmlFor="skyscan-nudge-slider" className="skyscan-label">
            Shift direction left or right: {headingNudgeDeg > 0 ? `+${headingNudgeDeg}°` : `${headingNudgeDeg}°`}
          </label>
          <input
            id="skyscan-nudge-slider"
            type="range"
            min={-30}
            max={30}
            step={1}
            value={headingNudgeDeg}
            onChange={(e) => setHeadingNudgeDeg(Number(e.target.value))}
            className="intake-slider skyscan-full-slider"
            aria-label="Heading nudge degrees"
          />
        </div>

        <div className="skyscan-control-box">
          <div className="skyscan-span-row">
            <label className="skyscan-field">
              <span className="skyscan-label">From (°)</span>
              <input
                type="number"
                min={0}
                max={359}
                value={spanStartDeg}
                onChange={(e) => setSpanStartDeg(clampInt(Number(e.target.value), 0, 359))}
                className="skyscan-input"
                aria-label="Tag span start direction"
              />
            </label>
            <label className="skyscan-field">
              <span className="skyscan-label">To (°)</span>
              <input
                type="number"
                min={0}
                max={359}
                value={spanEndDeg}
                onChange={(e) => setSpanEndDeg(clampInt(Number(e.target.value), 0, 359))}
                className="skyscan-input"
                aria-label="Tag span end direction"
              />
            </label>
            <button
              type="button"
              className="intake-btn intake-btn-secondary"
              onClick={handleSelectWholeScan}
            >
              Whole scan
            </button>
          </div>

          <p className="skyscan-label" style={{ marginTop: '0.5rem' }}>
            What blocks the sky from {spanStartDeg}° to {spanEndDeg}°?
          </p>
          <div className="skyscan-tag-grid">
            {OCCLUDER_CHOICES.map((choice) => (
              <button
                key={choice.kind}
                type="button"
                className={`intake-btn ${choice.badgeClass}`}
                onClick={() => handleApplySpanTag(choice.kind)}
              >
                <span aria-hidden="true">{choice.icon}</span>
                <span>{choice.label}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="intake-actions">
          <button
            type="button"
            className="intake-btn intake-btn-accent"
            disabled={!hasData || result.observations.length === 0}
            onClick={() => onComplete(result)}
          >
            ✓ Save sky scan
          </button>
          <button
            type="button"
            className="intake-btn intake-btn-secondary"
            onClick={() => setStep('capture')}
          >
            Back to scan
          </button>
          <button
            type="button"
            className="intake-btn intake-btn-secondary"
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="intake-card skyscan-root" aria-label="Sky scan">
      <h2 className="intake-heading">Sweep the skyline</h2>
      <p className="intake-subcopy">
        Line up the middle bar with the tops of trees and buildings, then sweep slowly from East
        through South to West.
      </p>

      <div className="intake-hud">
        <span className="intake-badge intake-badge-sky">
          <span aria-hidden="true">🧭</span>
          <span>
            {headingLabel && displayHeading !== undefined
              ? `${headingLabel} · ${displayHeading}°`
              : `Manual · ${manualAzDeg}°`}
          </span>
        </span>
        <span className="intake-badge intake-badge-accent">
          <span aria-hidden="true">📐</span>
          <span>Height: {liveEl ?? manualElDeg}°</span>
        </span>
      </div>

      {cameraError ? (
        <div className="intake-rejection-item" style={{ marginBottom: '0.75rem' }}>
          <span aria-hidden="true">⚠ </span>
          <span>{cameraError}</span>
        </div>
      ) : (
        <div className="intake-viewfinder skyscan-viewfinder">
          <video
            ref={videoRef}
            className="intake-video"
            playsInline
            muted
            autoPlay
            aria-label="Live skyline camera preview"
          />
          <div className="skyscan-reticle" aria-hidden="true">
            <div className="skyscan-reticle-line" />
            <div className="skyscan-reticle-tick" />
          </div>
        </div>
      )}

      {/* Live 360° coverage strip */}
      <div className="skyscan-strip-card">
        <div className="skyscan-strip-header">
          <span className="skyscan-label">Sun path covered: {sunArcPct}%</span>
          <span className="skyscan-label">{result.totalMeasuredBins}° total</span>
        </div>
        <svg
          viewBox="0 0 360 38"
          className="skyscan-coverage-svg"
          role="img"
          aria-label="360 degree scan coverage strip"
        >
          <rect x={0} y={4} width={360} height={14} fill="#EAEAEA" rx={3} />
          <rect
            x={sunStart}
            y={4}
            width={sunEnd - sunStart}
            height={14}
            fill="#E69F00"
            fillOpacity={0.35}
          />
          {result.bins.map((b) =>
            b.elDeg !== null ? (
              <rect
                key={`cov-${b.azDeg}`}
                x={b.azDeg}
                y={4}
                width={1.2}
                height={14}
                fill="#009E73"
              />
            ) : null,
          )}
          {[
            { x: 8, label: 'N' },
            { x: 90, label: 'E' },
            { x: 180, label: 'S' },
            { x: 270, label: 'W' },
            { x: 350, label: 'N' },
          ].map((tick, idx) => (
            <text
              key={idx}
              x={tick.x}
              y={34}
              textAnchor="middle"
              fontSize={15}
              fontWeight={700}
              fill="#000000"
            >
              {tick.label}
            </text>
          ))}
        </svg>
      </div>

      <div className="intake-actions">
        <button
          type="button"
          className={`intake-btn ${isRecording ? 'intake-btn-warn' : 'intake-btn-sun'}`}
          aria-pressed={isRecording}
          onClick={handleToggleSweep}
        >
          <span aria-hidden="true">{isRecording ? '⏹' : '⏺'}</span>
          <span>{isRecording ? 'Stop sweep' : 'Start sweep'}</span>
        </button>

        <button
          type="button"
          className="intake-btn intake-btn-secondary"
          onClick={handleSunLock}
        >
          <span aria-hidden="true">☀</span>
          <span>1-tap Sun Lock</span>
        </button>
      </div>

      {sunLockMessage && (
        <p className="skyscan-status-note">✓ {sunLockMessage}</p>
      )}

      <div className="skyscan-control-box">
        <span className="skyscan-label">Add individual points (desktop or steady aim)</span>
        <div className="skyscan-span-row">
          <label className="skyscan-field">
            <span className="skyscan-label">Direction (°)</span>
            <input
              type="number"
              min={0}
              max={359}
              value={manualAzDeg}
              onChange={(e) => setManualAzDeg(clampInt(Number(e.target.value), 0, 359))}
              className="skyscan-input"
              aria-label="Manual direction degrees"
            />
          </label>
          <label className="skyscan-field">
            <span className="skyscan-label">Height (°)</span>
            <input
              type="number"
              min={0}
              max={90}
              value={manualElDeg}
              onChange={(e) => setManualElDeg(clampInt(Number(e.target.value), 0, 90))}
              className="skyscan-input"
              aria-label="Manual skyline height degrees"
            />
          </label>
          <button
            type="button"
            className="intake-btn intake-btn-secondary"
            onClick={liveHeading !== undefined ? handleAddManualPoint : handleAddTypedPoint}
          >
            + Mark point
          </button>
        </div>
      </div>

      <div className="intake-actions">
        <button
          type="button"
          className="intake-btn intake-btn-primary"
          disabled={!hasData}
          onClick={() => {
            setIsRecording(false);
            setStep('review');
          }}
        >
          Review &amp; tag skyline →
        </button>
        {hasData && (
          <button
            type="button"
            className="intake-btn intake-btn-secondary"
            onClick={() => {
              setSamples([]);
              setManualPoints([]);
              setSpanTags([]);
              setSunLock(undefined);
              setSunLockMessage(undefined);
            }}
          >
            Clear
          </button>
        )}
        <button
          type="button"
          className="intake-btn intake-btn-secondary"
          onClick={onCancel}
        >
          Back
        </button>
      </div>
    </section>
  );
}
