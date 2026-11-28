import { useState } from 'react';
import type { SpotCandidateGroup } from '@contracts/types';
import { describeHeadingPlain } from '../orientation';
import type { IntakePhotoItem } from '../types';

export type SpotGroupListProps = {
  groups: readonly SpotCandidateGroup[];
  items: readonly IntakePhotoItem[];
  onTakeMatchingShot: (group: SpotCandidateGroup, ghostItem?: IntakePhotoItem) => void;
};

function PhotoThumbnail({ item }: { item: IntakePhotoItem }) {
  const [failed, setFailed] = useState(false);

  if (!item.previewUrl || failed) {
    return (
      <div className="intake-thumb-fallback" title={item.record.fileName}>
        <span>📷 {item.record.fileName.slice(0, 14)}</span>
      </div>
    );
  }

  return (
    <img
      src={item.previewUrl}
      alt={item.record.fileName}
      className="intake-thumb"
      onError={() => setFailed(true)}
    />
  );
}

/**
 * Displays candidate spot groups with thumbnails, plain-language orientation,
 * and a button to take a matching aligned shot using the ghost overlay.
 */
export function SpotGroupList({
  groups,
  items,
  onTakeMatchingShot,
}: SpotGroupListProps) {
  const itemById = new Map(items.map((item) => [item.record.photoId, item]));
  const ungrouped = items.filter(
    (item) => item.record.lat === undefined || item.record.lon === undefined,
  );

  if (items.length === 0) return null;

  return (
    <section aria-label="Grouped spots">
      <h2 className="intake-heading">
        <span aria-hidden="true">☀ </span>
        {groups.length === 1
          ? '1 spot found'
          : `${groups.length} candidate spots found`}
      </h2>

      <ul className="intake-group-list">
        {groups.map((group, idx) => {
          const groupItems = group.photoIds
            .map((id) => itemById.get(id))
            .filter((x): x is IntakePhotoItem => Boolean(x));
          const latestItem = groupItems[groupItems.length - 1];
          const headingLabel = describeHeadingPlain(group.meanHeadingDeg);

          return (
            <li key={group.groupId} className="intake-group-card">
              <div className="intake-group-header">
                <strong>
                  Spot {idx + 1} · {groupItems.length}{' '}
                  {groupItems.length === 1 ? 'photo' : 'photos'}
                </strong>
                {headingLabel && (
                  <span className="intake-badge intake-badge-sky">
                    <span aria-hidden="true">🧭</span>
                    <span>{headingLabel}</span>
                  </span>
                )}
              </div>

              <div className="intake-thumb-grid">
                {groupItems.map((item) => (
                  <PhotoThumbnail key={item.record.photoId} item={item} />
                ))}
              </div>

              {groupItems.some((item) => item.clockSkewWarning) && (
                <p className="intake-subcopy" style={{ fontSize: '0.9rem' }}>
                  <span aria-hidden="true">⚠ </span>
                  {groupItems.find((item) => item.clockSkewWarning)?.clockSkewWarning}
                </p>
              )}

              <button
                type="button"
                className="intake-btn intake-btn-sun"
                onClick={() => onTakeMatchingShot(group, latestItem)}
              >
                <span aria-hidden="true">📷</span>
                <span>Take matching photo for Spot {idx + 1}</span>
              </button>
            </li>
          );
        })}

        {ungrouped.length > 0 && (
          <li className="intake-group-card">
            <div className="intake-group-header">
              <strong>
                In-app photos without location · {ungrouped.length}{' '}
                {ungrouped.length === 1 ? 'photo' : 'photos'}
              </strong>
            </div>
            <div className="intake-thumb-grid">
              {ungrouped.map((item) => (
                <PhotoThumbnail key={item.record.photoId} item={item} />
              ))}
            </div>
          </li>
        )}
      </ul>
    </section>
  );
}
