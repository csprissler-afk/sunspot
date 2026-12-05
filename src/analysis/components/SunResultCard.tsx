import { useState } from 'react';
import {
  formatHoursRange,
  formatMissingTimesPlain,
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
  onScanSkyline?: () => void;
  onStartOver: () => void;
  lidarPriorLabel?: string;
  lidarPriorError?: string;
  onSelectLidarPriorFile?: (file: File) => void;
  onClearLidarPrior?: () => void;
  workerBusy?: boolean;
};

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

function formatMonthsRangePlain(
  months: readonly number[],
  firstMonth: number | null,
): string {
  if (months.length === 0) return 'sunnier months';
  const unique = Array.from(new Set(months)).filter((m) => m >= 1 && m <= 12);
  if (unique.length === 1) return MONTH_NAMES[unique[0]! - 1]!;
  const anchor = firstMonth ?? unique[0]!;
  const ordered = [...unique].sort(
    (a, b) => ((a - anchor + 12) % 12) - ((b - anchor + 12) % 12),
  );
  const runs: number[][] = [];
  let cur: number[] = [ordered[0]!];
  for (let i = 1; i < ordered.length; i++) {
    if ((cur[cur.length - 1]! % 12) + 1 === ordered[i]!) {
      cur.push(ordered[i]!);
    } else {
      runs.push(cur);
      cur = [ordered[i]!];
    }
  }
  runs.push(cur);
  const labels = runs.map((r) =>
    r.length === 1
      ? MONTH_NAMES[r[0]! - 1]!
      : `${MONTH_NAMES[r[0]! - 1]!}–${MONTH_NAMES[r[r.length - 1]! - 1]!}`,
  );
  if (labels.length === 1) return labels[0]!;
  if (labels.length === 2) return `${labels[0]!} or ${labels[1]!}`;
  return labels.join(', ');
}

function parseClockLabelToMin(label: string): number | null {
  const m = label.trim().match(/^(\d{1,2})\s*(am|pm)$/i);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (m[2]!.toLowerCase() === 'pm') h += 12;
  return h * 60;
}

function parseHHMMToMin(hhmm: string): number {
  const [hh, mm] = hhmm.split(':').map(Number);
  return (Number.isFinite(hh) ? hh! : 0) * 60 + (Number.isFinite(mm) ? mm! : 0);
}

function circularMinDiff(aMin: number, bMin: number): number {
  const d = Math.abs((aMin - bMin + 1440) % 1440);
  return Math.min(d, 1440 - d);
}

function doTimesMatchUncertainSeries(
  times: readonly string[],
  series: ReadonlyArray<{ t: string; wM2: number; lit: boolean | null }>,
): boolean {
  if (times.length === 0) return false;
  const nullPts = series.filter((pt) => pt.lit === null);
  if (nullPts.length === 0) return false;
  return times.every((label) => {
    const min = parseClockLabelToMin(label);
    if (min === null) return false;
    return nullPts.some((pt) => circularMinDiff(parseHHMMToMin(pt.t), min) <= 30);
  });
}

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

function formatDayHeadline(viewModel: SeasonViewModel): string {
  const [minH, maxH] = viewModel.day.directSunH;
  if (maxH <= 0.01) {
    return '0.0 h direct sun';
  }
  if (viewModel.isDayTooUncertain) {
    return `Not enough photos yet: between ${minH.toFixed(1)} and ${maxH.toFixed(1)} h`;
  }
  if (viewModel.dayRangeWidthH > 0.01) {
    return `Between ${minH.toFixed(1)} and ${maxH.toFixed(1)} h of direct sun`;
  }
  return `${maxH.toFixed(1)} h direct sun`;
}

function formatTimeListSimple(times: readonly string[]): string {
  if (times.length === 0) return 'midday';
  if (times.length === 1) return times[0]!;
  if (times.length === 2) return `${times[0]!} or ${times[1]!}`;
  return `${times.slice(0, -1).join(', ')}, or ${times[times.length - 1]!}`;
}

function formatDayIntervalsPlain(
  viewModel: SeasonViewModel,
  tzLabel: string,
): string {
  const {
    day,
    dayRangeWidthH,
    isDayTooUncertain,
    missingPhotoTimes,
    daySeasonalAdvice,
    hasLeafOffVegetationRange,
  } = viewModel;
  const [, maxH] = day.directSunH;

  if (maxH <= 0.01) {
    return hasLeafOffVegetationRange
      ? 'Filtered sun through bare branches (no unobstructed direct sun on this date).'
      : 'No direct sun reaches the spot on this date.';
  }
  if (isDayTooUncertain) {
    const clusters = daySeasonalAdvice.clusters ?? [];
    if (!daySeasonalAdvice.canMeasureToday) {
      if (clusters.length > 0) {
        const matchingClusters = clusters.filter(
          (c) =>
            c.months.length > 0 &&
            c.firstMeasurableMonthName &&
            doTimesMatchUncertainSeries(c.times, day.series),
        );
        if (matchingClusters.length > 0) {
          const clauses = matchingClusters.slice(0, 2).map((c) => {
            const monthsStr = formatMonthsRangePlain(c.months, c.firstMeasurableMonth);
            const timesStr = formatTimeListSimple(c.times);
            return `around ${monthsStr}, about ${timesStr} (can be measured from ${c.firstMeasurableMonthName})`;
          });
          return clauses.length === 1
            ? `Add a photo taken from your album ${clauses[0]!}.`
            : `Add a photo taken from your album ${clauses[0]!}, or one taken ${clauses[1]!}.`;
        }
      }
      return `Add a photo taken from your album ${formatMissingTimesPlain(missingPhotoTimes)}.`;
    }

    if (doTimesMatchUncertainSeries(daySeasonalAdvice.todayTimes, day.series)) {
      const todayPart = `Add a photo taken ${formatMissingTimesPlain(daySeasonalAdvice.todayTimes)} today.`;
      if (daySeasonalAdvice.hasUnreachableTodayGaps && clusters.length > 0) {
        const parts = clusters
          .filter((c) => c.months.length > 0 && c.firstMeasurableMonthName)
          .slice(0, 2)
          .map((c) => {
            const monthsStr = formatMonthsRangePlain(c.months, c.firstMeasurableMonth);
            if (doTimesMatchUncertainSeries(c.times, day.series)) {
              return `${monthsStr}, about ${formatTimeListSimple(c.times)}, measurable from ${c.firstMeasurableMonthName}`;
            }
            return `${monthsStr}, measurable from ${c.firstMeasurableMonthName}`;
          });
        if (parts.length > 0) {
          return `${todayPart} Other seasonal directions can be added from your album (${parts.join('; or ')}).`;
        }
      }
      return todayPart;
    }

    return `Add a photo taken ${formatMissingTimesPlain(missingPhotoTimes)} from your album (some directions can also be checked today).`;
  }
  if (dayRangeWidthH > 0.01) {
    if (day.intervals.length === 0) {
      return 'Direct sun could arrive and leave within the uncertain bands shown below.';
    }
    if (day.intervals.length === 1) {
      const only = day.intervals[0]!;
      return `Confirmed sun ${only.start}–${only.end} (${tzLabel}), with uncertain edges shown below.`;
    }
    const joined = day.intervals.map((i) => `${i.start}–${i.end}`).join(', ');
    return `Confirmed sun windows ${joined} (${tzLabel}), with uncertain edges shown below.`;
  }

  // Fully narrowed (dayRangeWidthH <= 0.01)
  if (day.intervals.length === 1) {
    const only = day.intervals[0]!;
    return hasLeafOffVegetationRange
      ? `Sun arrives ${only.start} · leaves ${only.end} (${tzLabel}), with filtered bare-branch light outside those hours`
      : `Sun arrives ${only.start} · leaves ${only.end} (${tzLabel})`;
  }
  const joined = day.intervals.map((i) => `${i.start}–${i.end}`).join(', ');
  return hasLeafOffVegetationRange
    ? `Direct sun windows: ${joined} (${tzLabel}), with filtered bare-branch light outside those hours`
    : `Direct sun windows: ${joined} (${tzLabel})`;
}

function formatRangeDecimal(lo: number, hi: number, decimals = 1): string {
  const a = Math.min(lo, hi).toFixed(decimals);
  const b = Math.max(lo, hi).toFixed(decimals);
  return a === b ? b : `${a}–${b}`;
}

function formatRangeInt(lo: number, hi: number): string {
  const a = Math.round(Math.min(lo, hi));
  const b = Math.round(Math.max(lo, hi));
  return a === b ? String(b) : `${a}–${b}`;
}

/**
 * Screen 3: Season-first Result Card answering "Can I plant a full-sun plant here?",
 * keeping every figure tied strictly to the current HorizonMask state.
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
  onScanSkyline,
  onStartOver,
  lidarPriorLabel,
  lidarPriorError,
  onSelectLidarPriorFile,
  onClearLidarPrior,
  workerBusy,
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
  const { season, day, dayMin, dayMax, coverage } = viewModel;
  const showSingleValueTiles =
    viewModel.dayRangeWidthH <= 0.01 && !viewModel.hasLeafOffVegetationRange;
  const showEffectiveSvf =
    viewModel.hasLeafOffVegetationRange ||
    Math.abs(viewModel.effectiveSvfValue - viewModel.svfValue) > 0.001;

  const provenance = viewModel.provenance;
  const usedSkyScanOnly = (provenance?.skyScanBins ?? 0) > 0 && analyzedPhotos.length === 0;
  const seasonalAdviceText =
    coverage.seasonalAdvice.adviceText ||
    `Add a photo taken ${
      viewModel.seasonMissingPhotoTimes.length > 0
        ? formatMissingTimesPlain(viewModel.seasonMissingPhotoTimes)
        : coverage.suggestedWindowsPlain.length > 0
          ? `in ${coverage.suggestedWindowsPlain.join(' or ')}`
          : 'at another time of day'
    }.`;

  return (
    <section className="analysis-card" aria-label="Sun results">
      <div className="analysis-step-bar" aria-label="Progress">
        <span className="analysis-step-pill analysis-step-pill-done">
          {usedSkyScanOnly ? '1. Skyline scan ✓' : '1. Photos ✓'}
        </span>
        <span className="analysis-step-pill analysis-step-pill-done">
          {usedSkyScanOnly ? '2. Tagged ✓' : '2. Spot ✓'}
        </span>
        <span className="analysis-step-pill analysis-step-pill-active">3. Sun answer</span>
        {workerBusy && (
          <span role="status" style={{ fontSize: '0.85rem', fontWeight: 600 }}>
            Updating…
          </span>
        )}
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
                ? '✓ Enough directions narrowed'
                : `${coverage.narrowedBinsCount}/${coverage.crossedBinsCount} sun directions narrowed`}
            </span>
          </div>
        </div>

        {viewModel.uses2022SurveyOnSunPath && viewModel.surveyNoticeText && (
          <div
            className="analysis-spot-box"
            role="note"
            style={{ marginTop: '0.6rem', marginBottom: 0, background: '#f7fbff' }}
          >
            <p style={{ margin: 0, fontWeight: 600 }}>
              🛰 {viewModel.surveyNoticeText}
            </p>
            {onScanSkyline && (
              <button
                type="button"
                className="analysis-btn analysis-btn-sun"
                style={{ marginTop: '0.5rem' }}
                onClick={onScanSkyline}
              >
                Scan skyline here
              </button>
            )}
          </div>
        )}

        {viewModel.structureAlignmentCheck?.needsAlignmentCheck && (
          <div
            className="analysis-consent-box"
            role="status"
            style={{ marginTop: '0.6rem' }}
          >
            <p style={{ margin: 0, fontWeight: 600 }}>
              🏠 Compass check: your skyline scan disagrees with the 2022 building outline by{' '}
              {viewModel.structureAlignmentCheck.maxAbsDiffDeg.toFixed(0)}°. Try nudging the heading or re-scanning with 1-tap Sun Lock.
            </p>
            {onScanSkyline && (
              <button
                type="button"
                className="analysis-btn analysis-btn-secondary"
                style={{ marginTop: '0.5rem' }}
                onClick={onScanSkyline}
              >
                Adjust skyline scan
              </button>
            )}
          </div>
        )}

        {!coverage.hasEnoughPhotos && (
          <div
            className="analysis-consent-box"
            style={{ marginTop: '0.6rem', background: '#fff8f3' }}
          >
            <p style={{ margin: '0 0 0.5rem', fontWeight: 600 }}>
              📷 Want a tighter answer? {seasonalAdviceText}
            </p>
            <div className="analysis-actions">
              {onScanSkyline && (
                <button
                  type="button"
                  className="analysis-btn analysis-btn-sun"
                  onClick={onScanSkyline}
                >
                  Scan skyline here
                </button>
              )}
              <button
                type="button"
                className="analysis-btn analysis-btn-sun"
                onClick={onAddMorePhotos}
              >
                + Add more photos
              </button>
            </div>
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
          <label
            className="analysis-field"
            style={{ flexDirection: 'row', alignItems: 'center', gap: '0.4rem' }}
          >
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
          {formatDayHeadline(viewModel)}
        </p>
        <p style={{ margin: '0.2rem 0 0.65rem', fontWeight: 600 }}>
          {formatDayIntervalsPlain(viewModel, tzLabel)}
        </p>

        {viewModel.isDayTooUncertain ? (
          <p
            className="analysis-consent-box"
            style={{ margin: '0.5rem 0 0', fontWeight: 600 }}
          >
            Daily energy and peak light will appear once more photos narrow today&apos;s sun range to 2 hours or less.
          </p>
        ) : showSingleValueTiles ? (
          <div className="analysis-metric-grid">
            <div className="analysis-metric-tile">
              <span className="analysis-metric-label">Clear day (max possible)</span>
              <span className="analysis-metric-value">
                {dayMax.energyKWhM2.clear.toFixed(1)} kWh/m²
              </span>
              <span style={{ fontSize: '0.85rem' }}>
                Peak {Math.round(dayMax.peakWM2)} W/m²
                {dayMax.peakWM2 > 0 ? ` at ${dayMax.peakAt}` : ''} · Clear-day plant light ≈{' '}
                {Math.round(dayMax.dliMol ?? 0)} mol/m²/day (DLI)
              </span>
            </div>
            <div className="analysis-metric-tile">
              <span className="analysis-metric-label">
                Typical day (est., monthly average)
              </span>
              <span className="analysis-metric-value">
                {viewModel.dayMaxTypicalEnergyKWhM2.toFixed(1)} kWh/m²
              </span>
              <span style={{ fontSize: '0.85rem' }}>
                Accounts for typical regional cloudiness · Plant light ≈{' '}
                {Math.round(viewModel.dayMaxTypicalDliMol)} mol/m²/day (DLI)
              </span>
            </div>
          </div>
        ) : (
          <div className="analysis-metric-grid">
            <div className="analysis-metric-tile">
              <span className="analysis-metric-label">Clear day (min–max range)</span>
              <span className="analysis-metric-value">
                {formatRangeDecimal(dayMin.energyKWhM2.clear, dayMax.energyKWhM2.clear)} kWh/m²
              </span>
              <span style={{ fontSize: '0.85rem' }}>
                Peak {formatRangeInt(dayMin.peakWM2, dayMax.peakWM2)} W/m² · Clear-day plant light ≈{' '}
                {formatRangeInt(dayMin.dliMol ?? 0, dayMax.dliMol ?? 0)} mol/m²/day (DLI)
              </span>
              {viewModel.hasLeafOffVegetationRange && (
                <span style={{ display: 'block', fontSize: '0.8rem', marginTop: '0.2rem', fontWeight: 600 }}>
                  {viewModel.dayLeaf === 'on'
                    ? 'Bare-branch range: evergreen to bare branches'
                    : 'Bare-branch range: evergreen to deciduous'}
                </span>
              )}
            </div>
            <div className="analysis-metric-tile">
              <span className="analysis-metric-label">
                Typical day (est., monthly average)
              </span>
              <span className="analysis-metric-value">
                {formatRangeDecimal(
                  viewModel.dayMinTypicalEnergyKWhM2,
                  viewModel.dayMaxTypicalEnergyKWhM2,
                )}{' '}
                kWh/m²
              </span>
              <span style={{ fontSize: '0.85rem' }}>
                Accounts for typical regional cloudiness · Plant light ≈{' '}
                {formatRangeInt(
                  viewModel.dayMinTypicalDliMol,
                  viewModel.dayMaxTypicalDliMol,
                )}{' '}
                mol/m²/day (DLI)
              </span>
              {viewModel.hasLeafOffVegetationRange && (
                <span style={{ display: 'block', fontSize: '0.8rem', marginTop: '0.2rem', fontWeight: 600 }}>
                  Includes bare-branch tree light
                </span>
              )}
            </div>
          </div>
        )}

        <SunIrradianceChart
          day={day}
          dayMin={dayMin}
          dayMax={dayMax}
          daySeriesFiltered={viewModel.daySeriesFiltered}
          tzLabel={tzLabel}
        />
      </div>

      {/* Main action row */}
      <div className="analysis-actions" style={{ marginTop: '0.9rem' }}>
        {onScanSkyline && (
          <button
            type="button"
            className="analysis-btn analysis-btn-sun"
            onClick={onScanSkyline}
          >
            {usedSkyScanOnly ? 'Re-scan skyline' : 'Scan skyline'}
          </button>
        )}
        <button
          type="button"
          className="analysis-btn analysis-btn-secondary"
          onClick={onAddMorePhotos}
        >
          + Add more photos
        </button>
        {!usedSkyScanOnly && (
          <button
            type="button"
            className="analysis-btn analysis-btn-secondary"
            onClick={onAdjustSpotTap}
          >
            Adjust tapped spot
          </button>
        )}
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
          Details (tree leaves, sky view, data sources, photo log &amp; AI check)
        </summary>

        <div className="analysis-details-section">
          <strong>Sky view &amp; spot setup</strong>
          <p style={{ margin: '0.35rem 0' }}>
            How much sky this spot can see: <strong>{viewModel.skyVisiblePct}%</strong>{' '}
            (opaque SVF {viewModel.svfValue.toFixed(3)}
            {showEffectiveSvf
              ? `; ${viewModel.dayLeaf === 'on' ? 'bare-branch' : 'leaf-off'} effective SVF ${viewModel.effectiveSvfValue.toFixed(3)} (${viewModel.effectiveSkyVisiblePct}% with bare branches, estimated using assumed 40% beam / 50% diffuse transmission)`
              : ''}
            )
          </p>
          <p style={{ margin: '0.25rem 0 0.4rem', fontSize: '0.9rem' }}>
            Location: {viewModel.spot.lat.toFixed(4)}°, {viewModel.spot.lon.toFixed(4)}° ·
            Time zone: {viewModel.spot.tz}
            {viewModel.spot.elevM !== undefined
              ? ` · Elevation ${viewModel.spot.elevM.toFixed(1)} m`
              : ''}
            {viewModel.spot.slopeDeg !== undefined &&
            viewModel.spot.aspectDeg !== undefined &&
            Number.isFinite(viewModel.spot.aspectDeg)
              ? ` · Ground tilt ${viewModel.spot.slopeDeg.toFixed(1)}° facing ${viewModel.spot.aspectDeg.toFixed(0)}°`
              : ''}
          </p>
          <p style={{ margin: '0.25rem 0 0.5rem', fontSize: '0.88rem' }}>
            Plant light (DLI — Daily Light Integral): total usable light a plant gets in a day, in mol/m²/day (shade plants ~4–8, leafy greens ~10–14, fruiting crops like tomatoes ~18+). Typical day and plant light (DLI) figures are estimated using regional monthly cloudiness and standard PAR conversion.
          </p>
          {viewModel.isDayTooUncertain && (
            <p style={{ margin: '0.25rem 0 0.5rem', fontSize: '0.88rem' }}>
              Extreme mask bounds for {selectedDate} (all unknown shaded vs. all unknown lit):{' '}
              Clear {dayMin.energyKWhM2.clear.toFixed(1)}–{dayMax.energyKWhM2.clear.toFixed(1)} kWh/m² ·{' '}
              Peak {Math.round(dayMin.peakWM2)}–{Math.round(dayMax.peakWM2)} W/m² ·{' '}
              Clear-day plant light {Math.round(dayMin.dliMol ?? 0)}–{Math.round(dayMax.dliMol ?? 0)} mol/m²/day (DLI).
            </p>
          )}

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
          <strong>Data sources</strong>
          {provenance ? (
            <div style={{ marginTop: '0.35rem', fontSize: '0.9rem' }}>
              <p style={{ margin: '0 0 0.35rem' }}>{provenance.summary}</p>
              <p style={{ margin: 0 }}>
                Skyline scan: {provenance.skyScanBins} · Lidar only: {provenance.lidarOnlyBins} · Confirmed by photo + lidar:{' '}
                {provenance.photoAndLidarBins} · Updated by photo override:{' '}
                {provenance.photoOverrideBins} · Photos only: {provenance.photoOnlyBins}
                {provenance.datasetLabel ? ` · Dataset: ${provenance.datasetLabel}` : ''}
              </p>
            </div>
          ) : (
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.9rem' }}>
              Based on your photo observations ({analyzedPhotos.length} photo
              {analyzedPhotos.length === 1 ? '' : 's'}).
            </p>
          )}

          {(lidarPriorLabel ||
            (provenance &&
              provenance.lidarOnlyBins + provenance.photoAndLidarBins + provenance.photoOverrideBins >
                0)) && (
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.86rem' }}>
              Lidar tree/structure tags and bare-branch light are estimated from Oct 2022 elevation data (0 m assumed growth/crown margin).
            </p>
          )}

          <div style={{ marginTop: '0.65rem' }}>
            <label className="analysis-field">
              <span>Load precomputed lidar prior (.json)</span>
              <input
                type="file"
                accept=".json,application/json"
                className="analysis-input"
                disabled={!onSelectLidarPriorFile}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file && onSelectLidarPriorFile) {
                    onSelectLidarPriorFile(file);
                  }
                  e.target.value = '';
                }}
              />
            </label>
            <p style={{ margin: '0.3rem 0 0', fontSize: '0.84rem' }}>
              Optional: load a precomputed snapped-spot lidar prior JSON (never auto-fetched from raw phone GPS).
            </p>
            {lidarPriorLabel && (
              <div className="analysis-actions" style={{ marginTop: '0.45rem', alignItems: 'center' }}>
                <span className="analysis-badge analysis-badge-accent">
                  Loaded: {lidarPriorLabel}
                </span>
                {onClearLidarPrior && (
                  <button
                    type="button"
                    className="analysis-btn analysis-btn-secondary"
                    onClick={onClearLidarPrior}
                  >
                    Clear lidar prior
                  </button>
                )}
              </div>
            )}
            {lidarPriorError && (
              <p style={{ margin: '0.45rem 0 0', fontWeight: 600 }} role="status">
                ⚠ {lidarPriorError}
              </p>
            )}
          </div>
        </div>

        <div className="analysis-details-section">
          <strong>Tree leaves schedule (PEC default: May 20 – Oct 20, estimated)</strong>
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
