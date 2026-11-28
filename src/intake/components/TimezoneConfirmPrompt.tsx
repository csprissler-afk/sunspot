import { useState } from 'react';
import type { PendingTimezoneConfirmation } from '../types';

export type TimezoneConfirmPromptProps = {
  pending: PendingTimezoneConfirmation;
  onConfirm: (confirmation: { offset?: string; tz?: string }) => void;
  onSkip: () => void;
};

const COMMON_TIMEZONES = [
  'America/Toronto',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Vancouver',
  'America/Halifax',
  'America/St_Johns',
  'Europe/London',
  'Europe/Paris',
  'Australia/Sydney',
  'UTC',
];

function formatOffsetLabel(offset: string, index: number): string {
  if (index === 0) return `Earlier clock time (${offset}, Daylight Time)`;
  return `Later clock time (${offset}, Standard Time)`;
}

/**
 * Plain-language confirmation step when a photo's local time is ambiguous
 * (such as during a fall-back clock change).
 */
export function TimezoneConfirmPrompt({
  pending,
  onConfirm,
  onSkip,
}: TimezoneConfirmPromptProps) {
  const [selectedTz, setSelectedTz] = useState(
    pending.suggestedTz ?? 'America/Toronto',
  );

  return (
    <section className="intake-card" aria-label="Confirm photo time">
      <h2 className="intake-heading">Confirm when this photo was taken</h2>
      <p className="intake-subcopy">{pending.promptMessage}</p>

      {pending.previewUrl && (
        <img
          src={pending.previewUrl}
          alt={`Preview of ${pending.fileName}`}
          className="intake-thumb"
          style={{ maxWidth: '160px', marginBottom: '0.75rem' }}
        />
      )}

      {pending.candidateOffsets && pending.candidateOffsets.length > 1 ? (
        <div className="intake-actions">
          {pending.candidateOffsets.map((offset, idx) => (
            <button
              key={offset}
              type="button"
              className="intake-btn intake-btn-primary"
              onClick={() => onConfirm({ offset, tz: pending.suggestedTz })}
            >
              {formatOffsetLabel(offset, idx)}
            </button>
          ))}
          <button
            type="button"
            className="intake-btn intake-btn-secondary"
            onClick={onSkip}
          >
            Skip this photo
          </button>
        </div>
      ) : (
        <div className="intake-actions" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
          <label htmlFor="intake-tz-select" style={{ fontWeight: 600 }}>
            Closest time zone region
          </label>
          <select
            id="intake-tz-select"
            className="intake-select"
            value={selectedTz}
            onChange={(e) => setSelectedTz(e.target.value)}
          >
            {COMMON_TIMEZONES.map((tz) => (
              <option key={tz} value={tz}>
                {tz}
              </option>
            ))}
          </select>
          <div className="intake-actions">
            <button
              type="button"
              className="intake-btn intake-btn-primary"
              onClick={() => onConfirm({ tz: selectedTz })}
            >
              ✓ Use this time zone
            </button>
            <button
              type="button"
              className="intake-btn intake-btn-secondary"
              onClick={onSkip}
            >
              Skip this photo
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
