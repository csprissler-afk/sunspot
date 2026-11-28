import { useEffect, useRef, useState } from 'react';
import { createCameraCaptureItem } from '../intakePipeline';
import {
  describeHeadingPlain,
  extractCameraOrientationFromEvent,
  readCurrentPositionOnce,
  requestCompassPermissionIfNeeded,
} from '../orientation';
import type { CameraOrientationSnapshot, IntakePhotoItem } from '../types';

export type CameraCaptureProps = {
  ghostPhotoUrl?: string;
  ghostLabel?: string;
  onCapture: (item: IntakePhotoItem) => void;
  onCancel: () => void;
};

/**
 * Live rear-camera capture (`getUserMedia`) with an optional semi-transparent
 * ghost overlay of the previous photo of the same spot for easy alignment.
 */
export function CameraCapture({
  ghostPhotoUrl,
  ghostLabel = 'Previous photo overlay',
  onCapture,
  onCancel,
}: CameraCaptureProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const orientationRef = useRef<CameraOrientationSnapshot>({});
  const positionRef = useRef<{ lat: number; lon: number } | undefined>(undefined);

  const [cameraError, setCameraError] = useState<string | undefined>(undefined);
  const [isReady, setIsReady] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [ghostEnabled, setGhostEnabled] = useState(Boolean(ghostPhotoUrl));
  const [ghostOpacityPct, setGhostOpacityPct] = useState(35);
  const [orientationSnapshot, setOrientationSnapshot] =
    useState<CameraOrientationSnapshot>({});

  useEffect(() => {
    setGhostEnabled(Boolean(ghostPhotoUrl));
  }, [ghostPhotoUrl]);

  useEffect(() => {
    let active = true;

    async function startCamera() {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        if (active) {
          setCameraError(
            "Your browser can't open the camera here — please use Pick photos from your album instead.",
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
        setIsReady(true);
      } catch {
        if (active) {
          setCameraError(
            'Camera access was blocked or unavailable — allow camera permission or pick photos from your album instead.',
          );
        }
      }
    }

    void startCamera();
    void readCurrentPositionOnce().then((pos) => {
      if (active && pos) positionRef.current = pos;
    });

    const handleOrientation = (event: Event) => {
      const screenAngle =
        typeof window !== 'undefined' && window.screen?.orientation
          ? window.screen.orientation.angle
          : 0;
      const snap = extractCameraOrientationFromEvent(
        event as unknown as DeviceOrientationEvent,
        screenAngle,
      );
      orientationRef.current = snap;
      if (active) {
        setOrientationSnapshot(snap);
      }
    };

    void requestCompassPermissionIfNeeded().then((granted) => {
      if (!active || !granted || typeof window === 'undefined') return;
      window.addEventListener('deviceorientationabsolute', handleOrientation);
      window.addEventListener('deviceorientation', handleOrientation);
    });

    return () => {
      active = false;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('deviceorientationabsolute', handleOrientation);
        window.removeEventListener('deviceorientation', handleOrientation);
      }
    };
  }, []);

  const handleTakeShot = async () => {
    const video = videoRef.current;
    if (!video || isCapturing) return;
    setIsCapturing(true);

    try {
      const width = video.videoWidth || 1280;
      const height = video.videoHeight || 960;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, width, height);
      }

      const blob = await new Promise<Blob>((resolve) => {
        canvas.toBlob(
          (b) => resolve(b ?? new Blob([], { type: 'image/jpeg' })),
          'image/jpeg',
          0.92,
        );
      });

      const pos = positionRef.current ?? (await readCurrentPositionOnce(1500));
      const item = createCameraCaptureItem({
        blob,
        captureInstant: new Date(),
        lat: pos?.lat,
        lon: pos?.lon,
        orientation: orientationRef.current,
      });

      onCapture(item);
    } finally {
      setIsCapturing(false);
    }
  };

  const headingLabel = describeHeadingPlain(orientationSnapshot.headingDeg);
  const tiltLabel =
    orientationSnapshot.devicePitchDeg !== undefined
      ? Math.abs(orientationSnapshot.devicePitchDeg) <= 10
        ? 'Level'
        : orientationSnapshot.devicePitchDeg > 10
          ? 'Tilted up'
          : 'Tilted down'
      : undefined;

  return (
    <section className="intake-card" aria-label="Take a photo of your spot">
      <h2 className="intake-heading">
        {ghostPhotoUrl ? 'Line up with your previous photo' : 'Take a photo of your spot'}
      </h2>
      <p className="intake-subcopy">
        {ghostPhotoUrl
          ? 'Match the outline of the faded overlay so every shot looks at the same spot.'
          : 'Point your camera at the spot and tap Take photo.'}
      </p>

      {(headingLabel || tiltLabel) && (
        <div className="intake-hud">
          {headingLabel && (
            <span className="intake-badge intake-badge-sky">
              <span aria-hidden="true">🧭</span>
              <span>{headingLabel}</span>
            </span>
          )}
          {tiltLabel && (
            <span className="intake-badge intake-badge-accent">
              <span aria-hidden="true">📐</span>
              <span>{tiltLabel}</span>
            </span>
          )}
        </div>
      )}

      {cameraError ? (
        <div className="intake-rejection-item" style={{ marginBottom: '0.75rem' }}>
          <span aria-hidden="true">⚠ </span>
          <span>{cameraError}</span>
        </div>
      ) : (
        <div className="intake-viewfinder">
          <video
            ref={videoRef}
            className="intake-video"
            playsInline
            muted
            autoPlay
            aria-label="Live camera preview"
          />
          {ghostPhotoUrl && ghostEnabled && (
            <img
              src={ghostPhotoUrl}
              alt={ghostLabel}
              className="intake-ghost-img"
              style={{ opacity: ghostOpacityPct / 100 }}
            />
          )}
        </div>
      )}

      {ghostPhotoUrl && !cameraError && (
        <div className="intake-ghost-controls">
          <button
            type="button"
            className="intake-btn intake-btn-secondary"
            aria-pressed={ghostEnabled}
            onClick={() => setGhostEnabled((v) => !v)}
          >
            {ghostEnabled ? '✓ Overlay on' : 'Overlay off'}
          </button>
          <label className="intake-slider-label">
            <span>Fade</span>
            <input
              type="range"
              min={10}
              max={80}
              step={5}
              value={ghostOpacityPct}
              disabled={!ghostEnabled}
              onChange={(e) => setGhostOpacityPct(Number(e.target.value))}
              className="intake-slider"
              aria-label="Ghost overlay opacity"
            />
          </label>
        </div>
      )}

      <div className="intake-actions">
        {!cameraError && (
          <button
            type="button"
            className="intake-btn intake-btn-sun"
            disabled={!isReady || isCapturing}
            onClick={() => void handleTakeShot()}
          >
            <span aria-hidden="true">📷</span>
            <span>{isCapturing ? 'Saving…' : 'Take photo'}</span>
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
