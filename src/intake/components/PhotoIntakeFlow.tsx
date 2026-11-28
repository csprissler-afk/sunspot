import { useEffect, useRef, useState } from 'react';
import type { PhotoRejection, SpotCandidateGroup } from '@contracts/types';
import {
  processIntakeFiles,
  resolvePendingPhoto,
  summarizePickerSurvival,
} from '../intakePipeline';
import { readCurrentPositionOnce } from '../orientation';
import { groupPhotosIntoCandidateSpots } from '../spotGrouper';
import { lookupTimezoneFromGps } from '../timezone';
import type {
  ActiveSpotLocation,
  IntakePhotoItem,
  IntakeReportRow,
  PendingTimezoneConfirmation,
} from '../types';
import '../intake.css';
import { CameraCapture } from './CameraCapture';
import { PhotoPicker } from './PhotoPicker';
import { RejectionList } from './RejectionList';
import { SpotGroupList } from './SpotGroupList';
import { TimezoneConfirmPrompt } from './TimezoneConfirmPrompt';

export type IntakeScreenStep = 'add' | 'camera' | 'confirm-tz' | 'review';

export type PhotoIntakeFlowProps = {
  initialSpot?: ActiveSpotLocation;
  onComplete?: (items: IntakePhotoItem[], groups: SpotCandidateGroup[]) => void;
};

function formatPhotoCount(count: number): string {
  return count === 1 ? '1 photo' : `${count} photos`;
}

function SurvivalBadge({ survived, label }: { survived: boolean; label: string }) {
  return (
    <span
      className={survived ? 'intake-tag-ok' : 'intake-tag-miss'}
      aria-label={`${label}: ${survived ? 'survived' : 'missing'}`}
    >
      {survived ? '✓' : '✗'}
    </span>
  );
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand copy on restricted mobile contexts.
    }
  }
  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}

/**
 * Accessible <= 3-screen photo intake flow:
 * 1. Add photos (picker or camera)
 * 2. Camera viewfinder (with ghost overlay) OR plain time-zone confirmation
 * 3. Review grouped candidate spots, friendly rejections, and collapsible technical details
 */
export function PhotoIntakeFlow({ initialSpot, onComplete }: PhotoIntakeFlowProps) {
  const [step, setStep] = useState<IntakeScreenStep>('add');
  const [activeSpot, setActiveSpot] = useState<ActiveSpotLocation | undefined>(initialSpot);
  const [isLocating, setIsLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<IntakePhotoItem[]>([]);
  const [rejections, setRejections] = useState<PhotoRejection[]>([]);
  const [pendingQueue, setPendingQueue] = useState<PendingTimezoneConfirmation[]>([]);
  const [skippedPendingCount, setSkippedPendingCount] = useState(0);
  const [reportRows, setReportRows] = useState<IntakeReportRow[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [ghostItem, setGhostItem] = useState<IntakePhotoItem | undefined>(undefined);
  const [ghostCoords, setGhostCoords] = useState<{ lat: number; lon: number } | undefined>(
    undefined,
  );
  const [copyFeedback, setCopyFeedback] = useState<string | undefined>(undefined);
  const [showRawDiagnostic, setShowRawDiagnostic] = useState(false);

  const previewUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    for (const item of items) {
      if (item.previewUrl) previewUrlsRef.current.add(item.previewUrl);
    }
  }, [items]);

  useEffect(() => {
    return () => {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const url of previewUrlsRef.current) {
          URL.revokeObjectURL(url);
        }
      }
    };
  }, []);

  const groups = groupPhotosIntoCandidateSpots(items.map((i) => i.record));

  const handleUseMyLocation = async () => {
    setIsLocating(true);
    setLocationError(undefined);
    try {
      const pos = await readCurrentPositionOnce();
      if (!pos) {
        setLocationError(
          "Couldn't read your location right now — allow location access or take a new photo here.",
        );
        return;
      }
      const tz = lookupTimezoneFromGps(pos.lat, pos.lon);
      setActiveSpot({
        lat: pos.lat,
        lon: pos.lon,
        tz,
      });
    } finally {
      setIsLocating(false);
    }
  };

  const handleFilesSelected = async (files: File[]) => {
    setIsBusy(true);
    setCopyFeedback(undefined);
    setShowRawDiagnostic(false);
    try {
      const batch = await processIntakeFiles(files, {
        createPreviewUrls: true,
        activeSpot,
      });
      setItems((prev) => [...prev, ...batch.accepted]);
      setRejections((prev) => [...prev, ...batch.rejected]);
      setReportRows((prev) => [...prev, ...batch.report]);

      if (batch.pending.length > 0) {
        setPendingQueue((prev) => [...prev, ...batch.pending]);
        setStep('confirm-tz');
      } else {
        setStep('review');
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleCameraCapture = (captured: IntakePhotoItem) => {
    // Inherit spot coordinates if user took a matching shot for an existing spot and browser GPS was unavailable.
    const fallbackCoords =
      ghostCoords ?? (activeSpot ? { lat: activeSpot.lat, lon: activeSpot.lon } : undefined);
    const enriched: IntakePhotoItem =
      captured.record.lat === undefined && fallbackCoords
        ? {
            ...captured,
            record: {
              ...captured.record,
              lat: fallbackCoords.lat,
              lon: fallbackCoords.lon,
              tz:
                captured.record.tz ??
                activeSpot?.tz ??
                lookupTimezoneFromGps(fallbackCoords.lat, fallbackCoords.lon),
            },
          }
        : captured;

    setItems((prev) => [...prev, enriched]);
    setReportRows((prev) => [
      ...prev,
      {
        fileName: enriched.record.fileName,
        mimeType: enriched.record.mimeType,
        fileSizeBytes: enriched.fileSizeBytes ?? 0,
        source: 'camera',
        status: 'accepted',
        utc: enriched.record.utc,
        utcMethod: enriched.record.utcMethod,
        utcConfidence: enriched.record.utcConfidence,
        tz: enriched.record.tz,
        lat: enriched.record.lat,
        lon: enriched.record.lon,
        headingDeg: enriched.record.headingDeg,
        gpsSurvived: false,
        dateTimeOriginalSurvived: false,
        offsetTimeOriginalSurvived: false,
        gpsImgDirectionSurvived: false,
      },
    ]);
    setCopyFeedback(undefined);
    setShowRawDiagnostic(false);
    setGhostItem(undefined);
    setGhostCoords(undefined);
    setStep('review');
  };

  const handlePendingConfirm = (confirmation: { offset?: string; tz?: string }) => {
    const current = pendingQueue[0];
    if (!current) {
      setStep('review');
      return;
    }

    const resolved = resolvePendingPhoto(current, confirmation);
    if (resolved) {
      setItems((prev) => [...prev, resolved]);
      setReportRows((prev) =>
        prev.map((row) =>
          row.fileName === current.fileName && row.status === 'pending'
            ? {
                ...row,
                status: 'accepted',
                utc: resolved.record.utc,
                utcMethod: resolved.record.utcMethod,
                utcConfidence: resolved.record.utcConfidence,
                tz: resolved.record.tz,
                userMessage: undefined,
              }
            : row,
        ),
      );
    }

    const rest = pendingQueue.slice(1);
    setPendingQueue(rest);
    if (rest.length === 0) {
      setStep('review');
    }
  };

  const handlePendingSkip = () => {
    setSkippedPendingCount((prev) => prev + 1);
    const rest = pendingQueue.slice(1);
    setPendingQueue(rest);
    if (rest.length === 0) {
      setStep('review');
    }
  };

  const handleReset = () => {
    setItems([]);
    setRejections([]);
    setPendingQueue([]);
    setSkippedPendingCount(0);
    setReportRows([]);
    setGhostItem(undefined);
    setGhostCoords(undefined);
    setCopyFeedback(undefined);
    setShowRawDiagnostic(false);
    setLocationError(undefined);
    setActiveSpot(initialSpot);
    setStep('add');
  };

  if (step === 'camera') {
    return (
      <div className="intake-root">
        <CameraCapture
          ghostPhotoUrl={ghostItem?.previewUrl}
          ghostLabel={
            ghostItem ? `Previous shot ${ghostItem.record.fileName}` : undefined
          }
          onCapture={handleCameraCapture}
          onCancel={() => {
            setGhostItem(undefined);
            setGhostCoords(undefined);
            setStep(items.length > 0 || rejections.length > 0 ? 'review' : 'add');
          }}
        />
      </div>
    );
  }

  if (step === 'confirm-tz' && pendingQueue[0]) {
    return (
      <div className="intake-root">
        <TimezoneConfirmPrompt
          pending={pendingQueue[0]}
          onConfirm={handlePendingConfirm}
          onSkip={handlePendingSkip}
        />
      </div>
    );
  }

  if (step === 'review') {
    const hasUsablePhotos = items.length > 0;
    const checkedCount = items.length + rejections.length + skippedPendingCount;
    const skippedSummary =
      skippedPendingCount > 0 ? ` (${formatPhotoCount(skippedPendingCount)} skipped)` : '';

    return (
      <div className="intake-root">
        <section className="intake-card" aria-label="Photo review">
          <h1 className="intake-heading">
            {hasUsablePhotos ? '☀ Ready for your spot' : '⚠ No usable photos yet'}
          </h1>
          <p className="intake-subcopy">
            {hasUsablePhotos
              ? `Checked ${formatPhotoCount(checkedCount)} on this device${skippedSummary}.`
              : skippedPendingCount > 0
                ? `Checked ${formatPhotoCount(checkedCount)} on this device (${formatPhotoCount(skippedPendingCount)} skipped). Try picking an original photo with a date, or take a new photo right here.`
                : 'Try picking an original photo with a date, or take a new photo right here.'}
          </p>

          <div className="intake-actions" style={{ marginBottom: '1rem' }}>
            <PhotoPicker
              onFilesSelected={(files) => void handleFilesSelected(files)}
              disabled={isBusy}
              label={hasUsablePhotos ? 'Add more photos' : 'Pick photos from your album'}
            />
            <button
              type="button"
              className="intake-btn intake-btn-secondary"
              onClick={() => {
                setGhostItem(undefined);
                setGhostCoords(undefined);
                setStep('camera');
              }}
            >
              <span aria-hidden="true">📷</span>
              <span>Take a photo</span>
            </button>
            {onComplete && items.length > 0 && (
              <button
                type="button"
                className="intake-btn intake-btn-accent"
                onClick={() => onComplete(items, groups)}
              >
                ✓ Continue
              </button>
            )}
            <button
              type="button"
              className="intake-btn intake-btn-secondary"
              onClick={handleReset}
            >
              Start over
            </button>
          </div>

          <SpotGroupList
            groups={groups}
            items={items}
            onTakeMatchingShot={(group, latest) => {
              setGhostItem(latest);
              setGhostCoords(
                group.centerLat !== undefined && group.centerLon !== undefined
                  ? { lat: group.centerLat, lon: group.centerLon }
                  : undefined,
              );
              setStep('camera');
            }}
          />

          {rejections.length > 0 && (
            <div style={{ marginTop: '1rem' }}>
              <RejectionList rejections={rejections} />
            </div>
          )}

          {reportRows.length > 0 && (() => {
            const survivalSummary = summarizePickerSurvival(reportRows);
            const handleCopyDiagnostic = async () => {
              const copied = await copyTextToClipboard(survivalSummary.textReport);
              if (copied) {
                setCopyFeedback('Copied diagnostic report!');
                setShowRawDiagnostic(false);
              } else {
                setCopyFeedback('Clipboard unavailable — copy text below:');
                setShowRawDiagnostic(true);
              }
            };

            return (
              <details className="intake-details">
                <summary className="intake-summary">Details (timestamps &amp; locations)</summary>
                <div className="intake-diagnostic-bar">
                  <p className="intake-diagnostic-summary">
                    <strong>Tag survival:</strong>{' '}
                    {`GPS: ${survivalSummary.gpsSurvived}/${survivalSummary.total} · DateTimeOriginal: ${survivalSummary.dateTimeOriginalSurvived}/${survivalSummary.total} · OffsetTimeOriginal: ${survivalSummary.offsetTimeOriginalSurvived}/${survivalSummary.total} · GPSImgDirection: ${survivalSummary.gpsImgDirectionSurvived}/${survivalSummary.total}`}
                  </p>
                  <div className="intake-diagnostic-actions">
                    <button
                      type="button"
                      className="intake-btn intake-btn-secondary"
                      onClick={() => void handleCopyDiagnostic()}
                    >
                      Copy diagnostic report
                    </button>
                    {copyFeedback && (
                      <span
                        className="intake-diagnostic-feedback"
                        role="status"
                        aria-live="polite"
                      >
                        {copyFeedback}
                      </span>
                    )}
                  </div>
                  {showRawDiagnostic && (
                    <pre className="intake-diagnostic-pre">{survivalSummary.textReport}</pre>
                  )}
                </div>
                <div className="intake-table-wrap">
                  <table className="intake-table">
                    <thead>
                      <tr>
                        <th>File</th>
                        <th>Status</th>
                        <th>GPS</th>
                        <th>DTO</th>
                        <th>Offset</th>
                        <th>Heading</th>
                        <th>UTC</th>
                        <th>Method</th>
                        <th>Confidence</th>
                        <th>Time zone</th>
                      </tr>
                    </thead>
                    <tbody>
                      {reportRows.map((row, idx) => (
                        <tr key={`${row.fileName}-${idx}`}>
                          <td>{row.fileName}</td>
                          <td>{row.status}</td>
                          <td>
                            <SurvivalBadge survived={row.gpsSurvived} label="GPS" />
                          </td>
                          <td>
                            <SurvivalBadge
                              survived={row.dateTimeOriginalSurvived}
                              label="DateTimeOriginal"
                            />
                          </td>
                          <td>
                            <SurvivalBadge
                              survived={row.offsetTimeOriginalSurvived}
                              label="OffsetTimeOriginal"
                            />
                          </td>
                          <td>
                            <SurvivalBadge
                              survived={row.gpsImgDirectionSurvived}
                              label="GPSImgDirection"
                            />
                          </td>
                          <td>{row.utc ?? '-'}</td>
                          <td>{row.utcMethod ?? row.reasonCode ?? '-'}</td>
                          <td>
                            {row.utcConfidence !== undefined
                              ? row.utcConfidence.toFixed(2)
                              : '-'}
                          </td>
                          <td>{row.tz ?? '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            );
          })()}
        </section>
      </div>
    );
  }

  return (
    <div className="intake-root">
      <section className="intake-card" aria-label="Add photos">
        <h1 className="intake-heading">☀ Add photos of your spot</h1>
        <p className="intake-subcopy">
          Pick sunny or shady photos from your camera roll, or take a new photo right here.
        </p>

        <div className="intake-spot-bar" aria-label="Spot location">
          {activeSpot ? (
            <div className="intake-spot-status">
              <span className="intake-badge intake-badge-accent">
                <span aria-hidden="true">📍</span>
                <span>
                  {activeSpot.label
                    ? `Spot location set (${activeSpot.label})`
                    : 'Spot location set'}
                </span>
              </span>
              <button
                type="button"
                className="intake-btn intake-btn-secondary"
                disabled={isBusy}
                onClick={() => {
                  setActiveSpot(undefined);
                  setLocationError(undefined);
                }}
              >
                Clear
              </button>
            </div>
          ) : (
            <div className="intake-spot-prompt">
              <p className="intake-spot-copy">
                Picking from your phone&apos;s album? Save where you&apos;re standing first in case
                your album removes location.
              </p>
              <button
                type="button"
                className="intake-btn intake-btn-secondary"
                disabled={isBusy || isLocating}
                onClick={() => void handleUseMyLocation()}
              >
                <span aria-hidden="true">📍</span>
                <span>{isLocating ? 'Finding location…' : 'Use my location'}</span>
              </button>
            </div>
          )}
          {locationError && (
            <p className="intake-spot-error" role="status">
              <span aria-hidden="true">⚠ </span>
              {locationError}
            </p>
          )}
        </div>

        <div className="intake-actions">
          <PhotoPicker
            onFilesSelected={(files) => void handleFilesSelected(files)}
            disabled={isBusy}
          />
          <button
            type="button"
            className="intake-btn intake-btn-sun"
            disabled={isBusy}
            onClick={() => setStep('camera')}
          >
            <span aria-hidden="true">📷</span>
            <span>Take a photo</span>
          </button>
        </div>

        <p className="intake-privacy-note">
          {isBusy
            ? 'Checking your photos on this device…'
            : 'Your photos stay on this device and are never uploaded.'}
        </p>
      </section>
    </div>
  );
}
