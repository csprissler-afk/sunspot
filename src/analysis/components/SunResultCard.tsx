import { useState } from 'react';
import {
  formatHoursRange,
  getTimezoneShortLabel,
} from '../seasonPresenter';
import type {
  AnalyzedPhotoInput,
  GeminiConsentRequest,
  LeafScheduleConfig,
  SeasonViewModel,
} from '../types';
import { SunIrradianceChart } from './SunIrradianceChart';

export type SunResultCardProps = {
  viewModel: SeasonViewModel;
  analyzedPhotos: readonly AnalyzedPhotoInput[];
  leafConfig: LeafScheduleConfig;
  selectedDate: string;
  heightAboveGroundM: number;
  onChangeDate: (date: string) => void;
  onChangeLeafConfig: (config: LeafScheduleConfig) => void;
  onChangeHeightM: (heightM: number) => void;
  onRunGemini: (consent: GeminiConsentRequest) => Promise<void>;
  geminiBusy: boolean;
  geminiError?: string;
  onAddMorePhotos: () => void;
  onAdjustSpotTap: () => void;
  onStartOver: () => void;
};

function getCategoryBadge(category: SeasonViewModel['overallCategory']) {
  switch (category) {
    case 'full sun':
      return {
        className: 'analysis-badge analysis-badge-sun',
        icon: '☀',
        label: 'FULL SUN (≥ 6 h)',
      };
    case 'part sun':
      return {
        className: 'analysis-badge analysis-badge-part',
        icon: '⛅',
        label: 'PART SUN (3–6 h)',
      };
    case 'shade':
      return {
        className: 'analysis-badge analysis-badge-shade',
        icon: '☁',
        label: 'SHADE (< 3 h)',
      };
    default:
      return {
        className: 'analysis-badge analysis-badge-uncertain',
        icon: '◐',
        label: 'UNCERTAIN RANGE',
      };
  }
}

function formatDayIntervalsPlain(
  intervals: ReadonlyArray<{ start: string; end: string }>,
  directSunH: readonly [number, number],
  dayHasUncertainty: boolean,
  tzLabel: string,
): string {
  if (intervals.length === 0) {
    if (directSunH[1] <= 0) {
      return 'No direct sun reaches the spot on this date.';
    }
    return "Exact sun arrival and departure times aren't narrowed down yet — add a few more photos at different times of day to pin them down.";
  }
  if (intervals.length === 1) {
    const only = intervals[0]!;
    if (dayHasUncertainty) {
      return `Confirmed direct sun around ${only.start}–${only.end} (${tzLabel}) — add photos at other times to pin down arrival and departure.`;
    }
    return `Sun arrives ${only.start} · leaves ${only.end} (${tzLabel})`;
  }
  const joined = intervals.map((i) => `${i.start}–${i.end}`).join(', ');
  return dayHasUncertainty
    ? `Confirmed direct sun windows: ${joined} (${tzLabel}) — other hours still need photos`
    : `Direct sun windows: ${joined} (${tzLabel})`;
}

/**
 * Screen 3: Season-first Result Card answering "Can I plant a full-sun plant here?",
 * labeling both Clear day (max) and Typical day (est.), with Okabe–Ito greyscale-safe chart
 * and technical details tucked cleanly behind `Details`.
 */
export function SunResultCard({
  viewModel,
  analyzedPhotos,
  leafConfig,
  selectedDate,
  heightAboveGroundM,
  onChangeDate,
  onChangeLeafConfig,
  onChangeHeightM,
  onRunGemini,
  geminiBusy,
  geminiError,
  onAddMorePhotos,
  onAdjustSpotTap,
  onStartOver,
}: SunResultCardProps) {
  const [consentChecked, setConsentChecked] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [customStartMmDd, setCustomStartMmDd] = useState(
    leafConfig.leafOnStartMmDd ?? '05-20',
  );
  const [customEndMmDd, setCustomEndMmDd] = useState(
    leafConfig.leafOnEndMmDd ?? '10-20',
  );

  const year = Number(selectedDate.slice(0, 4)) || new Date().getUTCFullYear();
  const quickDates = [
    { date: `${year}-05-15`, label: 'May 15 (spring)' },
    { date: `${year}-06-21`, label: 'Jun 21 (longest)' },
    { date: `${year}-08-01`, label: 'Aug 1 (mid-summer)' },
    { date: `${year}-09-22`, label: 'Sep 22 (fall)' },
  ];

  const badge = getCategoryBadge(viewModel.overallCategory);
  const tzLabel = getTimezoneShortLabel(selectedDate, viewModel.spot.tz);
  const { season, day, coverage } = viewModel;

  return (
    <section className="analysis-card" aria-label="Sun results">
      <div className="analysis-step-bar" aria-label="Progress">
        <span className="analysis-step-pill analysis-step-pill-done">1. Photos ✓</span>
        <span className="analysis-step-pill analysis-step-pill-done">2. Spot ✓</span>
        <span className="analysis-step-pill analysis-step-pill-active">3. Sun answer</span>
      </div>

      {/* Above-the-fold season answer */}
      <div className="analysis-verdict-banner">
        <p className="analysis-verdict-question">Can I plant a full-sun plant here?</p>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.5rem',
            marginBottom: '0.45rem',
          }}
        >
          <h1 className="analysis-verdict-title" style={{ margin: 0 }}>
            {viewModel.plantAnswerTitle}
          </h1>
          <span className={badge.className}>
            <span aria-hidden="true">{badge.icon}</span>
            <span>{badge.label}</span>
          </span>
        </div>

        <p className="analysis-subcopy" style={{ marginBottom: '0.65rem' }}>
          {viewModel.plantAnswerDetail}
        </p>

        <div className="analysis-metric-grid">
          <div className="analysis-metric-tile">
            <span className="analysis-metric-label">Growing season (May–Sep)</span>
            <span className="analysis-metric-value">
              {formatHoursRange(season.directSunH, viewModel.seasonHasUncertainty)} / day
            </span>
          </div>
          <div className="analysis-metric-tile">
            <span className="analysis-metric-label">Photo coverage</span>
            <span className="analysis-metric-value" style={{ fontSize: '0.98rem' }}>
              {coverage.hasEnoughPhotos
                ? '✓ Enough photos on sun path'
                : `${coverage.narrowedBinsCount}/${coverage.crossedBinsCount} sun directions narrowed`}
            </span>
          </div>
        </div>

        {!coverage.hasEnoughPhotos && (
          <div
            className="analysis-consent-box"
            style={{ marginTop: '0.6rem', background: '#fff8f3' }}
          >
            <p style={{ margin: '0 0 0.5rem', fontWeight: 600 }}>
              📷 Want a tighter answer? Add photos taken in:{' '}
              {coverage.suggestedWindowsPlain.length > 0
                ? coverage.suggestedWindowsPlain.join(' · ')
                : 'other times of day'}
              .
            </p>
            <button
              type="button"
              className="analysis-btn analysis-btn-sun"
              onClick={onAddMorePhotos}
            >
              + Add more photos
            </button>
          </div>
        )}
      </div>

      {/* Representative / Selected Day Panel */}
      <div className="analysis-day-panel">
        <div className="analysis-spot-row">
          <h2 className="analysis-heading" style={{ fontSize: '1.12rem', margin: 0 }}>
            Single-day breakdown · {selectedDate}
          </h2>
          <span style={{ fontSize: '0.88rem', fontWeight: 700 }}>
            [Full sun ≥ 6 h · Part sun 3–6 h · Shade &lt; 3 h]
          </span>
        </div>

        <div className="analysis-date-tabs" role="group" aria-label="Choose a date">
          {quickDates.map((qd) => (
            <button
              key={qd.date}
              type="button"
              className={`analysis-btn ${
                selectedDate === qd.date ? 'analysis-btn-primary' : 'analysis-btn-secondary'
              }`}
              onClick={() => onChangeDate(qd.date)}
            >
              {qd.label}
            </button>
          ))}
          <label className="analysis-field" style={{ flexDirection: 'row', alignItems: 'center', gap: '0.4rem' }}>
            <span className="intake-visually-hidden">Custom date</span>
            <input
              type="date"
              aria-label="Pick any date"
              className="analysis-input"
              value={selectedDate}
              onChange={(e) => {
                if (e.target.value) onChangeDate(e.target.value);
              }}
            />
          </label>
        </div>

        <p style={{ margin: '0.35rem 0', fontWeight: 700, fontSize: '1.05rem' }}>
          <span aria-hidden="true">☀ </span>
          {formatHoursRange(day.directSunH, viewModel.dayHasUncertainty)} direct sun
        </p>
        <p style={{ margin: '0.2rem 0 0.65rem', fontWeight: 600 }}>
          {formatDayIntervalsPlain(
            day.intervals,
            day.directSunH,
            viewModel.dayHasUncertainty,
            tzLabel,
          )}
        </p>

        <div className="analysis-metric-grid">
          <div className="analysis-metric-tile">
            <span className="analysis-metric-label">Clear day (max possible)</span>
            <span className="analysis-metric-value">
              {day.energyKWhM2.clear.toFixed(1)} kWh/m²
            </span>
            <span style={{ fontSize: '0.85rem' }}>
              Peak {Math.round(day.peakWM2)} W/m² at {day.peakAt} · DLI ≈{' '}
              {Math.round(day.dliMol ?? 0)} mol/m²/day
            </span>
          </div>
          <div className="analysis-metric-tile">
            <span className="analysis-metric-label">
              Typical day (est., monthly average)
            </span>
            <span className="analysis-metric-value">
              {viewModel.dayTypicalEnergyKWhM2.toFixed(1)} kWh/m²
            </span>
            <span style={{ fontSize: '0.85rem' }}>
              Accounts for typical regional cloudiness · DLI ≈ {viewModel.dayTypicalDliMol}{' '}
              mol/m²/day
            </span>
          </div>
        </div>

        <SunIrradianceChart day={day} tzLabel={tzLabel} />
      </div>

      {/* Main action row */}
      <div className="analysis-actions" style={{ marginTop: '0.9rem' }}>
        <button
          type="button"
          className="analysis-btn analysis-btn-secondary"
          onClick={onAddMorePhotos}
        >
          + Add more photos
        </button>
        <button
          type="button"
          className="analysis-btn analysis-btn-secondary"
          onClick={onAdjustSpotTap}
        >
          Adjust tapped spot
        </button>
        <button
          type="button"
          className="analysis-btn analysis-btn-secondary"
          onClick={onStartOver}
        >
          Start over
        </button>
      </div>

      {/* Technical Details & Overrides (tucked away off the main path) */}
      <details className="analysis-details">
        <summary className="analysis-summary">
          Details (tree leaves, sky view, photo log &amp; AI check)
        </summary>

        <div className="analysis-details-section">
          <strong>Sky view &amp; spot setup</strong>
          <p style={{ margin: '0.35rem 0' }}>
            How much sky this spot can see: <strong>{viewModel.skyVisiblePct}%</strong>{' '}
            (SVF {viewModel.svfValue.toFixed(3)})
          </p>
          <p style={{ margin: '0.25rem 0 0.5rem', fontSize: '0.9rem' }}>
            Location: {viewModel.spot.lat.toFixed(4)}°, {viewModel.spot.lon.toFixed(4)}° ·
            Time zone: {viewModel.spot.tz}
          </p>

          <div className="analysis-actions">
            <label className="analysis-field">
              <span>Plant height above ground</span>
              <select
                className="analysis-select"
                value={String(heightAboveGroundM)}
                onChange={(e) => onChangeHeightM(Number(e.target.value))}
              >
                <option value="0">0 m (ground / seedlings)</option>
                <option value="0.5">0.5 m (low beds)</option>
                <option value="1.5">1.5 m (tall tomatoes / trellis)</option>
              </select>
            </label>
          </div>
        </div>

        <div className="analysis-details-section">
          <strong>Tree leaves schedule (PEC default: May 20 – Oct 20)</strong>
          <div className="analysis-actions" style={{ marginTop: '0.5rem' }}>
            {(
              [
                ['pec-default', 'Auto (May 20 – Oct 20)'],
                ['always-on', 'Always leaves on (evergreen)'],
                ['always-off', 'Always leaves off (dormant)'],
                ['custom', 'Custom dates'],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`analysis-btn ${
                  leafConfig.mode === mode ? 'analysis-btn-primary' : 'analysis-btn-secondary'
                }`}
                onClick={() =>
                  onChangeLeafConfig({
                    mode,
                    leafOnStartMmDd: customStartMmDd,
                    leafOnEndMmDd: customEndMmDd,
                  })
                }
              >
                {label}
              </button>
            ))}
          </div>

          {leafConfig.mode === 'custom' && (
            <div className="analysis-manual-coords">
              <label className="analysis-field">
                <span>Leaves on (MM-DD)</span>
                <input
                  type="text"
                  className="analysis-input"
                  value={customStartMmDd}
                  onChange={(e) => setCustomStartMmDd(e.target.value)}
                />
              </label>
              <label className="analysis-field">
                <span>Leaves off (MM-DD)</span>
                <input
                  type="text"
                  className="analysis-input"
                  value={customEndMmDd}
                  onChange={(e) => setCustomEndMmDd(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="analysis-btn analysis-btn-accent"
                style={{ alignSelf: 'end' }}
                onClick={() =>
                  onChangeLeafConfig({
                    mode: 'custom',
                    leafOnStartMmDd: customStartMmDd,
                    leafOnEndMmDd: customEndMmDd,
                  })
                }
              >
                Apply leaf dates
              </button>
            </div>
          )}
        </div>

        <div className="analysis-details-section">
          <strong>Photo observations ({analyzedPhotos.length})</strong>
          <div className="analysis-obs-cards">
            {analyzedPhotos.map((ap) => {
              const activeCls = ap.gemini ?? ap.classical;
              const obs = activeCls.observation;
              const skipped = obs.confidence < 0.5;
              return (
                <div key={ap.photo.photoId} className="analysis-obs-card">
                  <div>
                    <strong>{ap.photo.fileName}</strong> ·{' '}
                    {skipped
                      ? `Mixed/dappled light (skipped, conf ${obs.confidence.toFixed(2)})`
                      : `${obs.kind.toUpperCase()} (conf ${obs.confidence.toFixed(2)})`}
                  </div>
                  <div>
                    UTC: {obs.utc} · Sun az {obs.sunAzDeg.toFixed(1)}°, el{' '}
                    {obs.sunElDeg.toFixed(1)}° · Leaf: {obs.leaf}
                  </div>
                  {ap.gemini && (
                    <div>
                      Gemini crop check: {ap.gemini.kind} (conf{' '}
                      {ap.gemini.confidence.toFixed(2)})
                      {ap.gemini.reason ? ` — ${ap.gemini.reason}` : ''}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        <div className="analysis-details-section">
          <strong>Optional: Gemini AI second opinion (opt-in)</strong>
          <div className="analysis-consent-box">
            <p style={{ margin: '0 0 0.5rem', fontSize: '0.9rem' }}>
              All analysis above ran 100% on your device. If you want a second opinion,
              only a small 256×256 px crop around your tapped spot (with all GPS, EXIF,
              and filenames stripped) will be sent to Google Gemini using your key.
            </p>
            <label className="analysis-check-label">
              <input
                type="checkbox"
                checked={consentChecked}
                onChange={(e) => setConsentChecked(e.target.checked)}
                style={{ width: '22px', height: '22px' }}
              />
              <span>I consent to sending GPS-stripped spot crops to Gemini</span>
            </label>
            <div className="analysis-manual-coords" style={{ marginTop: '0.5rem' }}>
              <label className="analysis-field">
                <span>Gemini API key</span>
                <input
                  type="password"
                  className="analysis-input"
                  placeholder="AIza..."
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="analysis-btn analysis-btn-sun"
                style={{ alignSelf: 'end' }}
                disabled={!consentChecked || !apiKeyInput.trim() || geminiBusy}
                onClick={() =>
                  void onRunGemini({
                    consentGranted: consentChecked,
                    apiKey: apiKeyInput.trim(),
                  })
                }
              >
                {geminiBusy ? 'Checking with Gemini…' : 'Check crops with Gemini'}
              </button>
            </div>
            {geminiError && (
              <p style={{ margin: '0.5rem 0 0', fontWeight: 600 }} role="status">
                ⚠ {geminiError}
              </p>
            )}
          </div>
        </div>
      </details>
    </section>
  );
}
