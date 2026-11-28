import { useEffect, useMemo, useRef, useState } from 'react';
import type { PhotoRejection, Spot } from '@contracts/types';
import {
  CameraCapture,
  lookupTimezoneFromGps,
  PhotoPicker,
  processIntakeFiles,
  readCurrentPositionOnce,
  RejectionList,
  resolvePendingPhoto,
  TimezoneConfirmPrompt,
  type ActiveSpotLocation,
  type IntakePhotoItem,
  type PendingTimezoneConfirmation,
} from '@src/intake';
import '@src/intake/intake.css';
import '../analysis.css';
import { classifyPointClassical } from '../classicalClassifier';
import { classifyPointGemini } from '../geminiClassifier';
import { decodeImageSource } from '../imageDecode';
import { applyObservationsToMask } from '../maskUpdater';
import { reidentifySpotBatch } from '../reidentify';
import { buildSeasonViewModel } from '../seasonPresenter';
import type {
  AnalyzedPhotoInput,
  ClassificationResult,
  GeminiConsentRequest,
  LeafScheduleConfig,
  NormalizedPoint,
  RgbImageData,
  SpotProposal,
} from '../types';
import { SpotTapStep, type TapPhotoEntry } from './SpotTapStep';
import { SunResultCard } from './SunResultCard';

export type SunSpotFlowStep = 'add' | 'tap' | 'result';

export type SunSpotFlowProps = {
  initialSpot?: ActiveSpotLocation;
  /** Optional decoder hook for headless/jsdom tests where canvas 2D is unavailable. */
  decodePhoto?: (item: IntakePhotoItem, rawFile?: File) => Promise<RgbImageData>;
};

const DEFAULT_YEAR = new Date().getUTCFullYear();

function resolveFallbackSpot(
  activeSpot: ActiveSpotLocation | undefined,
  items: readonly IntakePhotoItem[],
  heightAboveGroundM: number,
): Spot {
  const firstWithCoords = items.find(
    (i) => i.record.lat !== undefined && i.record.lon !== undefined,
  );
  const lat = activeSpot?.lat ?? firstWithCoords?.record.lat ?? 44.0084;
  const lon = activeSpot?.lon ?? firstWithCoords?.record.lon ?? -77.1406;
  const tz =
    activeSpot?.tz ??
    firstWithCoords?.record.tz ??
    lookupTimezoneFromGps(lat, lon) ??
    Intl.DateTimeFormat().resolvedOptions().timeZone ??
    'UTC';

  return {
    id: activeSpot?.id ?? 'spot-1',
    lat,
    lon,
    tz,
    heightAboveGroundM,
  };
}

/**
 * End-to-end Phase 2 SunSpot user flow in <= 3 screens:
 * 1. Add photos (with Option 1 spot location)
 * 2. Tap spot on photo(s) (with < 0.7 confidence 1-tap check)
 * 3. Season-first Result Card (Clear vs Typical day + Okabe–Ito SVG chart)
 */
export function SunSpotFlow({ initialSpot, decodePhoto }: SunSpotFlowProps) {
  const [step, setStep] = useState<SunSpotFlowStep>('add');
  const [subMode, setSubMode] = useState<'none' | 'camera' | 'confirm-tz'>('none');
  const [activeSpot, setActiveSpot] = useState<ActiveSpotLocation | undefined>(initialSpot);
  const [isLocating, setIsLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | undefined>(undefined);
  const [showManualCoords, setShowManualCoords] = useState(false);
  const [manualLat, setManualLat] = useState(
    initialSpot ? String(initialSpot.lat) : '44.0084',
  );
  const [manualLon, setManualLon] = useState(
    initialSpot ? String(initialSpot.lon) : '-77.1406',
  );

  const [items, setItems] = useState<IntakePhotoItem[]>([]);
  const [rejections, setRejections] = useState<PhotoRejection[]>([]);
  const [pendingQueue, setPendingQueue] = useState<PendingTimezoneConfirmation[]>([]);
  const [pendingUnlocatedFiles, setPendingUnlocatedFiles] = useState<File[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [decodeError, setDecodeError] = useState<string | undefined>(undefined);

  const [decodedEntries, setDecodedEntries] = useState<TapPhotoEntry[]>([]);
  const [refPoint, setRefPoint] = useState<NormalizedPoint | undefined>(undefined);
  const [proposals, setProposals] = useState<Record<string, SpotProposal>>({});
  const [classifications, setClassifications] = useState<Record<string, ClassificationResult>>(
    {},
  );
  const [geminiResults, setGeminiResults] = useState<Record<string, ClassificationResult>>({});
  const [confirmedIds, setConfirmedIds] = useState<Record<string, boolean>>({});

  const [leafConfig, setLeafConfig] = useState<LeafScheduleConfig>({ mode: 'pec-default' });
  const [selectedDate, setSelectedDate] = useState<string>(`${DEFAULT_YEAR}-06-21`);
  const [heightAboveGroundM, setHeightAboveGroundM] = useState<number>(0);
  const [geminiBusy, setGeminiBusy] = useState(false);
  const [geminiError, setGeminiError] = useState<string | undefined>(undefined);

  const rawFilesByNameRef = useRef<Map<string, File>>(new Map());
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

  const currentSpot = useMemo(
    () => resolveFallbackSpot(activeSpot, items, heightAboveGroundM),
    [activeSpot, items, heightAboveGroundM],
  );

  const decodeSingleItem = async (item: IntakePhotoItem): Promise<RgbImageData> => {
    const rawFile = rawFilesByNameRef.current.get(item.record.fileName);
    if (decodePhoto) {
      return decodePhoto(item, rawFile);
    }
    if (rawFile) {
      return decodeImageSource(rawFile, 1024);
    }
    if (item.previewUrl) {
      return decodeImageSource(item.previewUrl, 1024);
    }
    throw new Error(`Could not load pixels for ${item.record.fileName}.`);
  };

  const prepareTapStep = async (
    allItems: readonly IntakePhotoItem[],
    fallbackItems: readonly IntakePhotoItem[] = items,
  ) => {
    if (allItems.length === 0) return;
    setIsBusy(true);
    setDecodeError(undefined);
    try {
      const nextEntries: TapPhotoEntry[] = [];
      const validItems: IntakePhotoItem[] = [];
      const existingById = new Map(
        decodedEntries.map((e) => [e.photo.photoId, e]),
      );
      let hadDecodeFailure = false;

      for (const item of allItems) {
        const cached = existingById.get(item.record.photoId);
        if (cached) {
          nextEntries.push(cached);
          validItems.push(item);
        } else {
          try {
            const image = await decodeSingleItem(item);
            nextEntries.push({
              photo: item.record,
              previewUrl: item.previewUrl,
              image,
            });
            validItems.push(item);
          } catch {
            hadDecodeFailure = true;
          }
        }
      }

      if (hadDecodeFailure) {
        setDecodeError(
          "We couldn't open one of those photos. Try picking the original photo from your camera roll or taking a new photo right here.",
        );
      }

      if (nextEntries.length > 0 && (!hadDecodeFailure || nextEntries.length > decodedEntries.length)) {
        setItems(validItems);
        setDecodedEntries(nextEntries);
        setStep('tap');
      } else {
        setItems([...fallbackItems]);
      }
    } catch {
      setItems([...fallbackItems]);
      setDecodeError(
        "We couldn't open one of those photos. Try picking the original photo from your camera roll or taking a new photo right here.",
      );
    } finally {
      setIsBusy(false);
    }
  };

  const runAnalysisFromTap = (
    entries: readonly TapPhotoEntry[],
    tap: NormalizedPoint,
    spot: Spot,
    cfg: LeafScheduleConfig,
  ) => {
    const refEntry = entries[0];
    if (!refEntry) return;

    const nextProposals: Record<string, SpotProposal> = {
      [refEntry.photo.photoId]: {
        photoId: refEntry.photo.photoId,
        xNorm: tap.xNorm,
        yNorm: tap.yNorm,
        confidence: 1,
        needsConfirmation: false,
        method: 'reference',
        inlierCount: 0,
        znccScore: 1,
      },
    };

    const rest = entries.slice(1);
    if (rest.length > 0) {
      const batch = reidentifySpotBatch(
        refEntry.image,
        tap,
        rest.map((e) => ({ photoId: e.photo.photoId, image: e.image })),
      );
      for (const prop of batch) {
        nextProposals[prop.photoId] = prop;
      }
    }

    const nextClassifications: Record<string, ClassificationResult> = {};
    for (const entry of entries) {
      const prop = nextProposals[entry.photo.photoId]!;
      nextClassifications[entry.photo.photoId] = classifyPointClassical({
        image: entry.image,
        point: { xNorm: prop.xNorm, yNorm: prop.yNorm },
        spot,
        photo: entry.photo,
        leafConfig: cfg,
      });
    }

    setRefPoint(tap);
    setProposals(nextProposals);
    setClassifications(nextClassifications);
    setConfirmedIds({ [refEntry.photo.photoId]: true });
    setGeminiResults({});
    setGeminiError(undefined);
  };

  const handleUseMyLocation = async () => {
    setIsLocating(true);
    setLocationError(undefined);
    try {
      const pos = await readCurrentPositionOnce();
      if (!pos) {
        setLocationError(
          "Couldn't read your device location — enter coordinates below or take a new photo here.",
        );
        setShowManualCoords(true);
        return;
      }
      const tz = lookupTimezoneFromGps(pos.lat, pos.lon);
      setActiveSpot({
        lat: pos.lat,
        lon: pos.lon,
        tz,
        label: `${pos.lat.toFixed(3)}°, ${pos.lon.toFixed(3)}°`,
      });
    } finally {
      setIsLocating(false);
    }
  };

  const handleSaveManualLocation = () => {
    const lat = Number(manualLat);
    const lon = Number(manualLon);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      lat < -90 ||
      lat > 90 ||
      lon < -180 ||
      lon > 180
    ) {
      setLocationError('Please enter valid numbers (latitude -90..90, longitude -180..180).');
      return;
    }
    const tz = lookupTimezoneFromGps(lat, lon);
    setLocationError(undefined);
    setActiveSpot({
      lat,
      lon,
      tz,
      label: `${lat.toFixed(3)}°, ${lon.toFixed(3)}°`,
    });
    setShowManualCoords(false);
  };

  const handleFilesSelected = async (
    files: File[],
    spotOverride?: ActiveSpotLocation,
  ) => {
    setIsBusy(true);
    setDecodeError(undefined);
    for (const f of files) {
      rawFilesByNameRef.current.set(f.name, f);
    }
    try {
      const effectiveSpot = spotOverride ?? activeSpot;
      const batch = await processIntakeFiles(files, {
        createPreviewUrls: true,
        activeSpot: effectiveSpot,
      });

      const mergedItems = [...items, ...batch.accepted];
      setItems(mergedItems);
      setRejections(batch.rejected);

      const hasMissingLoc = batch.rejected.some(
        (r) => r.reasonCode === 'missing_location',
      );
      if (hasMissingLoc && !effectiveSpot) {
        setPendingUnlocatedFiles((prev) => [...prev, ...files]);
      } else {
        setPendingUnlocatedFiles([]);
      }

      if (batch.pending.length > 0) {
        setPendingQueue((prev) => [...prev, ...batch.pending]);
        setSubMode('confirm-tz');
      } else if (batch.accepted.length > 0) {
        await prepareTapStep(mergedItems, items);
      }
    } finally {
      setIsBusy(false);
    }
  };

  const handleCameraCapture = async (captured: IntakePhotoItem) => {
    const fallbackSpot = activeSpot;
    const enriched: IntakePhotoItem =
      captured.record.lat === undefined && fallbackSpot
        ? {
            ...captured,
            record: {
              ...captured.record,
              lat: fallbackSpot.lat,
              lon: fallbackSpot.lon,
              tz:
                captured.record.tz ??
                fallbackSpot.tz ??
                lookupTimezoneFromGps(fallbackSpot.lat, fallbackSpot.lon),
            },
          }
        : captured;

    const mergedItems = [...items, enriched];
    setItems(mergedItems);
    setSubMode('none');
    await prepareTapStep(mergedItems, items);
  };

  const handlePendingConfirm = async (confirmation: { offset?: string; tz?: string }) => {
    const current = pendingQueue[0];
    let updatedItems = items;
    if (current) {
      const resolved = resolvePendingPhoto(current, confirmation);
      if (resolved) {
        updatedItems = [...items, resolved];
        setItems(updatedItems);
      }
    }
    const rest = pendingQueue.slice(1);
    setPendingQueue(rest);
    if (rest.length === 0) {
      setSubMode('none');
      if (updatedItems.length > 0) {
        await prepareTapStep(updatedItems);
      }
    }
  };

  const handlePendingSkip = async () => {
    const rest = pendingQueue.slice(1);
    setPendingQueue(rest);
    if (rest.length === 0) {
      setSubMode('none');
      if (items.length > 0) {
        await prepareTapStep(items);
      }
    }
  };

  const handleChangeLeafConfig = (nextCfg: LeafScheduleConfig) => {
    setLeafConfig(nextCfg);
    if (decodedEntries.length > 0 && refPoint) {
      const nextCls: Record<string, ClassificationResult> = {};
      for (const entry of decodedEntries) {
        const prop = proposals[entry.photo.photoId] ?? {
          xNorm: refPoint.xNorm,
          yNorm: refPoint.yNorm,
        };
        nextCls[entry.photo.photoId] = classifyPointClassical({
          image: entry.image,
          point: { xNorm: prop.xNorm, yNorm: prop.yNorm },
          spot: currentSpot,
          photo: entry.photo,
          leafConfig: nextCfg,
        });
      }
      setClassifications(nextCls);
    }
  };

  const handleRunGemini = async (consent: GeminiConsentRequest) => {
    setGeminiBusy(true);
    setGeminiError(undefined);
    try {
      const nextGem: Record<string, ClassificationResult> = {};
      for (const entry of decodedEntries) {
        const prop = proposals[entry.photo.photoId];
        if (!prop) continue;
        nextGem[entry.photo.photoId] = await classifyPointGemini({
          image: entry.image,
          point: { xNorm: prop.xNorm, yNorm: prop.yNorm },
          spot: currentSpot,
          photo: entry.photo,
          consent,
          leafConfig,
        });
      }
      setGeminiResults(nextGem);
    } catch {
      setGeminiError(
        'The optional AI check did not go through. Check your API key and connection, or keep using the on-device result above.',
      );
    } finally {
      setGeminiBusy(false);
    }
  };

  const handleReset = () => {
    setStep('add');
    setSubMode('none');
    setItems([]);
    setRejections([]);
    setPendingQueue([]);
    setPendingUnlocatedFiles([]);
    setDecodeError(undefined);
    setDecodedEntries([]);
    setRefPoint(undefined);
    setProposals({});
    setClassifications({});
    setGeminiResults({});
    setConfirmedIds({});
    setGeminiError(undefined);
    rawFilesByNameRef.current.clear();
  };

  // Build ViewModel when on Result Card
  const analyzedPhotos: AnalyzedPhotoInput[] = useMemo(() => {
    if (step !== 'result') return [];
    const out: AnalyzedPhotoInput[] = [];
    for (const entry of decodedEntries) {
      const prop = proposals[entry.photo.photoId];
      const cls = classifications[entry.photo.photoId];
      if (!prop || !cls) continue;
      out.push({
        photo: entry.photo,
        image: entry.image,
        proposal: prop,
        classical: cls,
        gemini: geminiResults[entry.photo.photoId],
      });
    }
    return out;
  }, [step, decodedEntries, proposals, classifications, geminiResults]);

  const resultViewModel = useMemo(() => {
    if (step !== 'result' || analyzedPhotos.length === 0) return undefined;
    const observations = analyzedPhotos.map(
      (a) => (a.gemini ?? a.classical).observation,
    );
    const applied = applyObservationsToMask(currentSpot.id, observations);
    return buildSeasonViewModel(
      currentSpot,
      applied.leafOnMask,
      applied.leafOffMask,
      {
        year: Number(selectedDate.slice(0, 4)) || DEFAULT_YEAR,
        representativeDate: selectedDate,
        forceLeaf:
          leafConfig.mode === 'always-on'
            ? 'on'
            : leafConfig.mode === 'always-off'
              ? 'off'
              : undefined,
      },
    );
  }, [step, analyzedPhotos, currentSpot, selectedDate, leafConfig.mode]);

  // Screen 3: Season-first Result Card
  if (step === 'result' && resultViewModel) {
    return (
      <div className="analysis-root">
        <SunResultCard
          viewModel={resultViewModel}
          analyzedPhotos={analyzedPhotos}
          leafConfig={leafConfig}
          selectedDate={selectedDate}
          heightAboveGroundM={heightAboveGroundM}
          onChangeDate={setSelectedDate}
          onChangeLeafConfig={handleChangeLeafConfig}
          onChangeHeightM={setHeightAboveGroundM}
          onRunGemini={handleRunGemini}
          geminiBusy={geminiBusy}
          geminiError={geminiError}
          onAddMorePhotos={() => {
            setSubMode('none');
            setStep('add');
          }}
          onAdjustSpotTap={() => setStep('tap')}
          onStartOver={handleReset}
        />
      </div>
    );
  }

  // Screen 2: Tap spot
  if (step === 'tap' && decodedEntries.length > 0) {
    return (
      <div className="analysis-root">
        {decodeError && (
          <p className="analysis-consent-box" style={{ margin: 0, fontWeight: 600 }} role="status">
            ⚠ {decodeError}
          </p>
        )}
        {rejections.length > 0 && <RejectionList rejections={rejections} />}
        <SpotTapStep
          photos={decodedEntries}
          refPoint={refPoint}
          proposals={proposals}
          classifications={classifications}
          confirmedIds={confirmedIds}
          isProcessing={isBusy}
          onTapReference={(pt) =>
            runAnalysisFromTap(decodedEntries, pt, currentSpot, leafConfig)
          }
          onAdjustOrConfirmPhoto={(photoId, pt, confirm) => {
            const entry = decodedEntries.find((e) => e.photo.photoId === photoId);
            if (!entry) return;
            const prev = proposals[photoId];
            const nextProp: SpotProposal = {
              photoId,
              xNorm: pt.xNorm,
              yNorm: pt.yNorm,
              confidence: 1,
              needsConfirmation: false,
              method: prev?.method ?? 'reference',
              inlierCount: prev?.inlierCount ?? 0,
              znccScore: prev?.znccScore ?? 1,
            };
            const nextCls = classifyPointClassical({
              image: entry.image,
              point: pt,
              spot: currentSpot,
              photo: entry.photo,
              leafConfig,
            });
            setProposals((p) => ({ ...p, [photoId]: nextProp }));
            setClassifications((c) => ({ ...c, [photoId]: nextCls }));
            if (confirm) {
              setConfirmedIds((k) => ({ ...k, [photoId]: true }));
            }
          }}
          onBack={() => setStep('add')}
          onContinue={() => setStep('result')}
        />
      </div>
    );
  }

  // Inline camera overlay inside Step 1
  if (subMode === 'camera') {
    const latest = items[items.length - 1];
    return (
      <div className="analysis-root">
        <CameraCapture
          ghostPhotoUrl={latest?.previewUrl}
          ghostLabel={latest ? `Previous shot ${latest.record.fileName}` : undefined}
          onCapture={(captured) => void handleCameraCapture(captured)}
          onCancel={() => setSubMode('none')}
        />
      </div>
    );
  }

  // Inline DST timezone confirmation inside Step 1
  if (subMode === 'confirm-tz' && pendingQueue[0]) {
    return (
      <div className="analysis-root">
        <TimezoneConfirmPrompt
          pending={pendingQueue[0]}
          onConfirm={(conf) => void handlePendingConfirm(conf)}
          onSkip={() => void handlePendingSkip()}
        />
      </div>
    );
  }

  // Screen 1: Add photos + Option 1 spot location
  return (
    <div className="analysis-root">
      <section className="analysis-card" aria-label="Add photos">
        <div className="analysis-step-bar" aria-label="Progress">
          <span className="analysis-step-pill analysis-step-pill-active">1. Photos</span>
          <span className="analysis-step-pill">2. Tap spot</span>
          <span className="analysis-step-pill">3. Sun answer</span>
        </div>

        <h1 className="analysis-heading">☀ Add photos of your spot</h1>
        <p className="analysis-subcopy">
          Pick sunny or shady photos from your album, or take a new photo right here.
        </p>

        {/* Option 1: Spot location bar (handles Android picker GPS stripping) */}
        <div className="analysis-spot-box" aria-label="Spot location">
          {activeSpot ? (
            <div className="analysis-spot-row">
              <span className="analysis-badge analysis-badge-accent">
                <span aria-hidden="true">📍</span>
                <span>
                  {activeSpot.label
                    ? `Spot location saved (${activeSpot.label})`
                    : 'Spot location saved'}
                </span>
              </span>
              <div className="analysis-actions">
                {pendingUnlocatedFiles.length > 0 && (
                  <button
                    type="button"
                    className="analysis-btn analysis-btn-sun"
                    disabled={isBusy}
                    onClick={() => void handleFilesSelected(pendingUnlocatedFiles, activeSpot)}
                  >
                    Use location for {pendingUnlocatedFiles.length} photo
                    {pendingUnlocatedFiles.length === 1 ? '' : 's'}
                  </button>
                )}
                <button
                  type="button"
                  className="analysis-btn analysis-btn-secondary"
                  disabled={isBusy}
                  onClick={() => {
                    setActiveSpot(undefined);
                    setShowManualCoords(false);
                  }}
                >
                  Change
                </button>
              </div>
            </div>
          ) : (
            <div>
              <div className="analysis-spot-row">
                <p style={{ margin: 0, flex: '1 1 210px', fontSize: '0.94rem' }}>
                  Picking from your phone&apos;s album? Save where you&apos;re standing first so photos still work if your album removes location.
                </p>
                <div className="analysis-actions">
                  <button
                    type="button"
                    className="analysis-btn analysis-btn-secondary"
                    disabled={isBusy || isLocating}
                    onClick={() => void handleUseMyLocation()}
                  >
                    <span aria-hidden="true">📍</span>
                    <span>{isLocating ? 'Finding location…' : 'Use my location'}</span>
                  </button>
                  <button
                    type="button"
                    className="analysis-btn analysis-btn-secondary"
                    disabled={isBusy}
                    onClick={() => setShowManualCoords((s) => !s)}
                  >
                    {showManualCoords ? 'Hide pin entry' : 'Enter spot coordinates'}
                  </button>
                </div>
              </div>

              {showManualCoords && (
                <div style={{ marginTop: '0.75rem' }}>
                  <div className="analysis-manual-coords">
                    <label className="analysis-field">
                      <span>Latitude</span>
                      <input
                        type="text"
                        className="analysis-input"
                        value={manualLat}
                        onChange={(e) => setManualLat(e.target.value)}
                      />
                    </label>
                    <label className="analysis-field">
                      <span>Longitude</span>
                      <input
                        type="text"
                        className="analysis-input"
                        value={manualLon}
                        onChange={(e) => setManualLon(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="analysis-actions" style={{ marginTop: '0.6rem' }}>
                    <button
                      type="button"
                      className="analysis-btn analysis-btn-accent"
                      onClick={handleSaveManualLocation}
                    >
                      Save spot location
                    </button>
                    <button
                      type="button"
                      className="analysis-btn analysis-btn-secondary"
                      onClick={() => {
                        setManualLat('44.0084');
                        setManualLon('-77.1406');
                        setActiveSpot({
                          lat: 44.0084,
                          lon: -77.1406,
                          tz: 'America/Toronto',
                          label: 'Picton, ON',
                        });
                        setLocationError(undefined);
                        setShowManualCoords(false);
                      }}
                    >
                      Use Picton, ON example
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {locationError && (
            <p style={{ margin: '0.5rem 0 0', fontWeight: 600 }} role="status">
              ⚠ {locationError}
            </p>
          )}
        </div>

        <div className="analysis-actions">
          <PhotoPicker
            onFilesSelected={(files) => void handleFilesSelected(files)}
            disabled={isBusy}
            label={items.length > 0 ? 'Add more photos' : 'Pick photos from your album'}
          />
          <button
            type="button"
            className="analysis-btn analysis-btn-sun"
            disabled={isBusy}
            onClick={() => setSubMode('camera')}
          >
            <span aria-hidden="true">📷</span>
            <span>Take a photo</span>
          </button>
          {items.length > 0 && (
            <button
              type="button"
              className="analysis-btn analysis-btn-primary"
              disabled={isBusy}
              onClick={() => void prepareTapStep(items)}
            >
              Next: tap your spot ({items.length}) →
            </button>
          )}
        </div>

        <p style={{ margin: '0.65rem 0 0', fontSize: '0.9rem' }}>
          {isBusy
            ? 'Checking your photos on this device…'
            : 'Your photos stay on this device and are never uploaded.'}
        </p>

        {decodeError && (
          <p style={{ margin: '0.65rem 0 0', fontWeight: 600 }} role="status">
            ⚠ {decodeError}
          </p>
        )}

        {rejections.length > 0 && (
          <div style={{ marginTop: '0.85rem' }}>
            <RejectionList rejections={rejections} />
          </div>
        )}
      </section>
    </div>
  );
}
