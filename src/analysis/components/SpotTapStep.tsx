import type { KeyboardEvent, MouseEvent } from 'react';
import type { PhotoRecord } from '@contracts/types';
import type {
  ClassificationResult,
  NormalizedPoint,
  RgbImageData,
  SpotProposal,
} from '../types';

export type TapPhotoEntry = {
  photo: PhotoRecord;
  previewUrl?: string;
  image: RgbImageData;
};

export type SpotTapStepProps = {
  photos: readonly TapPhotoEntry[];
  refPoint?: NormalizedPoint;
  proposals: Readonly<Record<string, SpotProposal>>;
  classifications: Readonly<Record<string, ClassificationResult>>;
  confirmedIds: Readonly<Record<string, boolean>>;
  isProcessing?: boolean;
  onTapReference: (point: NormalizedPoint) => void;
  onAdjustOrConfirmPhoto: (
    photoId: string,
    point: NormalizedPoint,
    confirm: boolean,
  ) => void;
  onBack: () => void;
  onContinue: () => void;
};

function renderVerdictBadge(res?: ClassificationResult) {
  if (!res) return null;
  if (res.isDappled || res.confidence < 0.5) {
    return (
      <span className="analysis-badge analysis-badge-uncertain">
        <span aria-hidden="true">◐</span>
        <span>Mixed light (skipped)</span>
      </span>
    );
  }
  if (res.kind === 'lit') {
    return (
      <span className="analysis-badge analysis-badge-sun">
        <span aria-hidden="true">☀</span>
        <span>In sun</span>
      </span>
    );
  }
  return (
    <span className="analysis-badge analysis-badge-shade">
      <span aria-hidden="true">☁</span>
      <span>In shade</span>
    </span>
  );
}

function getNormalizedClickPoint(e: MouseEvent<HTMLElement>): NormalizedPoint {
  const rect = e.currentTarget.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { xNorm: 0.5, yNorm: 0.5 };
  }
  const xNorm = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const yNorm = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
  return { xNorm, yNorm };
}

/**
 * Screen 2: Tap the planting spot on the reference photo, auto-locate it on
 * matching photos, and request 1-tap confirmation whenever confidence < 0.7.
 */
export function SpotTapStep({
  photos,
  refPoint,
  proposals,
  classifications,
  confirmedIds,
  isProcessing = false,
  onTapReference,
  onAdjustOrConfirmPhoto,
  onBack,
  onContinue,
}: SpotTapStepProps) {
  const refPhoto = photos[0];
  if (!refPhoto) return null;

  const refClass = classifications[refPhoto.photo.photoId];
  const extraPhotos = photos.slice(1);
  const unconfirmedCount = extraPhotos.filter((entry) => {
    const prop = proposals[entry.photo.photoId];
    return prop?.needsConfirmation && !confirmedIds[entry.photo.photoId];
  }).length;

  const handleStageKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = refPoint ?? { xNorm: 0.5, yNorm: 0.5 };
    const step = 0.03;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onTapReference({ xNorm: Math.max(0, cur.xNorm - step), yNorm: cur.yNorm });
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onTapReference({ xNorm: Math.min(1, cur.xNorm + step), yNorm: cur.yNorm });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      onTapReference({ xNorm: cur.xNorm, yNorm: Math.max(0, cur.yNorm - step) });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      onTapReference({ xNorm: cur.xNorm, yNorm: Math.min(1, cur.yNorm + step) });
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onTapReference(cur);
    }
  };

  return (
    <section className="analysis-card" aria-label="Tap your spot">
      <div className="analysis-step-bar" aria-label="Progress">
        <span className="analysis-step-pill analysis-step-pill-done">1. Photos ✓</span>
        <span className="analysis-step-pill analysis-step-pill-active">2. Tap spot</span>
        <span className="analysis-step-pill">3. Sun answer</span>
      </div>

      <h1 className="analysis-heading">📍 Tap where you want to plant</h1>
      <p className="analysis-subcopy">
        {refPoint
          ? 'Tap again anywhere to move the pin, then check any flagged photos below.'
          : 'Tap the exact spot on the ground in this photo.'}
      </p>

      <div
        style={{
          display: 'flex',
          justifyContent: 'center',
          marginBottom: '0.85rem',
        }}
      >
        <div
          role="button"
          tabIndex={0}
          aria-label={`Reference photo ${refPhoto.photo.fileName}. Tap or use arrow keys and Enter to pick the planting spot.`}
          className="analysis-tap-stage"
          style={{
            width: '100%',
            maxWidth: '480px',
            aspectRatio: `${refPhoto.image.width} / ${refPhoto.image.height}`,
            marginBottom: 0,
          }}
          onClick={(e) => onTapReference(getNormalizedClickPoint(e))}
          onKeyDown={handleStageKeyDown}
        >
          {refPhoto.previewUrl ? (
            <img
              src={refPhoto.previewUrl}
              alt={refPhoto.photo.fileName}
              className="analysis-tap-img"
              style={{ width: '100%', height: '100%', objectFit: 'fill', maxHeight: 'none' }}
            />
          ) : (
            <div className="analysis-tap-placeholder">
              <span>Tap anywhere here to mark the spot ({refPhoto.photo.fileName})</span>
            </div>
          )}

          {refPoint && (
            <div
              className="analysis-pin"
              style={{
                left: `${(refPoint.xNorm * 100).toFixed(2)}%`,
                top: `${(refPoint.yNorm * 100).toFixed(2)}%`,
              }}
              aria-hidden="true"
            >
              <div className="analysis-pin-ring" />
            </div>
          )}
        </div>
      </div>

      {refPoint && (
        <div
          className="analysis-spot-row"
          style={{ marginBottom: '0.85rem' }}
          aria-live="polite"
        >
          <span>
            <strong>Photo 1:</strong> {refPhoto.photo.fileName}
          </span>
          {renderVerdictBadge(refClass)}
        </div>
      )}

      {refPoint && extraPhotos.length > 0 && (
        <div className="analysis-photo-strip" aria-label="Matched photos">
          {extraPhotos.map((entry, idx) => {
            const pid = entry.photo.photoId;
            const prop = proposals[pid];
            const cls = classifications[pid];
            const isConfirmed = Boolean(confirmedIds[pid]);
            const needsCheck = Boolean(prop?.needsConfirmation && !isConfirmed);

            return (
              <div
                key={pid}
                className={`analysis-photo-match-card ${
                  needsCheck ? 'analysis-photo-match-card-warn' : ''
                }`}
              >
                <div className="analysis-match-header">
                  <strong>
                    Photo {idx + 2}: {entry.photo.fileName}
                  </strong>
                  <div className="analysis-actions" style={{ gap: '0.4rem' }}>
                    {needsCheck ? (
                      <span className="analysis-badge analysis-badge-uncertain">
                        <span aria-hidden="true">⚠</span>
                        <span>Check this spot</span>
                      </span>
                    ) : (
                      <span className="analysis-badge analysis-badge-accent">
                        <span aria-hidden="true">✓</span>
                        <span>Spot matched</span>
                      </span>
                    )}
                    {renderVerdictBadge(cls)}
                  </div>
                </div>

                {(needsCheck || entry.previewUrl) && prop && (
                  <div
                    role="button"
                    tabIndex={0}
                    aria-label={`Adjust spot on ${entry.photo.fileName}`}
                    className="analysis-mini-stage"
                    style={{
                      aspectRatio: `${entry.image.width} / ${entry.image.height}`,
                      maxWidth: '320px',
                    }}
                    onClick={(e) =>
                      onAdjustOrConfirmPhoto(pid, getNormalizedClickPoint(e), true)
                    }
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onAdjustOrConfirmPhoto(
                          pid,
                          { xNorm: prop.xNorm, yNorm: prop.yNorm },
                          true,
                        );
                      }
                    }}
                  >
                    {entry.previewUrl ? (
                      <img
                        src={entry.previewUrl}
                        alt={entry.photo.fileName}
                        className="analysis-mini-img"
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'fill',
                          maxHeight: 'none',
                        }}
                      />
                    ) : (
                      <div className="analysis-tap-placeholder" style={{ minHeight: '120px' }}>
                        <span>Tap to move or confirm spot ({entry.photo.fileName})</span>
                      </div>
                    )}
                    <div
                      className="analysis-pin"
                      style={{
                        left: `${(prop.xNorm * 100).toFixed(2)}%`,
                        top: `${(prop.yNorm * 100).toFixed(2)}%`,
                      }}
                      aria-hidden="true"
                    >
                      <div
                        className={`analysis-pin-ring ${
                          needsCheck ? 'analysis-pin-ring-warn' : ''
                        }`}
                      />
                    </div>
                  </div>
                )}

                {needsCheck && prop && (
                  <div className="analysis-spot-row">
                    <span style={{ fontSize: '0.92rem' }}>
                      We weren&apos;t sure where the spot landed here — tap the photo to move the pin, or confirm if it&apos;s right.
                    </span>
                    <button
                      type="button"
                      className="analysis-btn analysis-btn-sun"
                      onClick={() =>
                        onAdjustOrConfirmPhoto(
                          pid,
                          { xNorm: prop.xNorm, yNorm: prop.yNorm },
                          true,
                        )
                      }
                    >
                      ✓ Spot looks right
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="analysis-actions" style={{ marginTop: '0.9rem' }}>
        <button
          type="button"
          className="analysis-btn analysis-btn-secondary"
          onClick={onBack}
          disabled={isProcessing}
        >
          ← Back
        </button>
        <button
          type="button"
          className="analysis-btn analysis-btn-primary"
          disabled={!refPoint || isProcessing}
          onClick={onContinue}
        >
          {unconfirmedCount > 0
            ? `See sun results (${unconfirmedCount} unconfirmed) →`
            : 'See sun results →'}
        </button>
      </div>
    </section>
  );
}
