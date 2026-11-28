import type { LeafState, PhotoRecord, Spot } from '@contracts/types';
import { sunPosition } from '@src/engine';
import { extractExifFreeCrop } from './imageDecode';
import { resolveLeafState } from './leafSchedule';
import type {
  ClassificationResult,
  ExifFreeCropPayload,
  GeminiConsentRequest,
  LeafScheduleConfig,
  NormalizedPoint,
  RawPixelClassification,
  RgbImageData,
} from './types';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
export const DEFAULT_GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models';

const GEMINI_PROMPT = [
  'You are analyzing a small crop from an outdoor garden photo.',
  'Look ONLY at the ground or surface inside the small open orange/black ring in the exact center of the image.',
  'Classify whether that exact center spot is:',
  '- "lit": receiving direct unfiltered sunlight,',
  '- "shaded": in cast shadow from a building, wall, fence, or dense tree,',
  '- "dappled": speckled/mottled tree-canopy light OR straddling a sharp shadow boundary where you cannot be confident.',
  'Reply ONLY with JSON matching: {"verdict":"lit"|"shaded"|"dappled","confidence":0.0-1.0,"reason":"short plain phrase"}.',
].join('\n');

export function assertGeminiConsent(consent: GeminiConsentRequest): void {
  if (!consent || consent.consentGranted !== true) {
    throw new Error(
      'Explicit user consent is required before sending an EXIF-stripped image crop to Gemini.',
    );
  }
  if (!consent.apiKey || consent.apiKey.trim().length === 0) {
    throw new Error('A Gemini API key is required for opt-in Gemini Vision classification.');
  }
}

/**
 * Builds the exact EXIF/GPS-stripped cropped payload that would be sent to Gemini.
 * Exported so callers & tests can verify zero GPS/EXIF bytes before/without network calls.
 */
export async function buildGeminiCropPayload(
  image: RgbImageData,
  point: NormalizedPoint,
  cropSizePx = 256,
): Promise<ExifFreeCropPayload> {
  return extractExifFreeCrop(image, point, cropSizePx, {
    markCenter: true,
    preferredMimeType: 'image/jpeg',
    jpegQuality: 0.88,
  });
}

type GeminiParsedVerdict = {
  verdict: 'lit' | 'shaded' | 'dappled';
  confidence: number;
  reason?: string;
};

function parseGeminiJsonResponse(rawText: string): GeminiParsedVerdict {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const parsed = JSON.parse(cleaned) as {
    verdict?: unknown;
    confidence?: unknown;
    reason?: unknown;
  };
  const v = typeof parsed.verdict === 'string' ? parsed.verdict.toLowerCase() : '';
  if (v !== 'lit' && v !== 'shaded' && v !== 'dappled') {
    throw new Error(`Unexpected Gemini verdict "${String(parsed.verdict)}".`);
  }
  const confRaw = Number(parsed.confidence);
  const confidence = Number.isFinite(confRaw)
    ? Math.max(0, Math.min(1, confRaw))
    : v === 'dappled'
      ? 0.35
      : 0.85;
  const reason = typeof parsed.reason === 'string' ? parsed.reason : undefined;
  return { verdict: v, confidence, reason };
}

/**
 * Opt-in image-only Gemini Vision classifier for a cropped patch.
 * Throws immediately if `consent.consentGranted !== true`.
 */
export async function classifyPatchGemini(
  image: RgbImageData,
  point: NormalizedPoint,
  consent: GeminiConsentRequest,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RawPixelClassification> {
  assertGeminiConsent(consent);
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API is unavailable in this environment.');
  }

  const crop = await buildGeminiCropPayload(image, point, consent.cropSizePx ?? 256);
  const model = consent.model ?? DEFAULT_GEMINI_MODEL;
  const base = (consent.endpointBase ?? DEFAULT_GEMINI_ENDPOINT).replace(/\/+$/, '');
  const url = `${base}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(consent.apiKey.trim())}`;

  const controller = new AbortController();
  const timeoutMs = consent.timeoutMs ?? 20_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: GEMINI_PROMPT },
              {
                inlineData: {
                  mimeType: crop.mimeType,
                  data: crop.base64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(
        `Gemini API request failed (${response.status}): ${errBody.slice(0, 200)}`,
      );
    }

    const json = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
      throw new Error('Gemini API returned an empty response.');
    }

    const parsed = parseGeminiJsonResponse(text);
    const isDappled = parsed.verdict === 'dappled';
    const kind: 'lit' | 'shaded' =
      parsed.verdict === 'shaded' ? 'shaded' : 'lit';
    const confidence = isDappled
      ? Math.min(0.45, parsed.confidence)
      : parsed.confidence;

    return {
      kind,
      isDappled,
      confidence: Number(confidence.toFixed(4)),
      ...(parsed.reason ? { reason: parsed.reason } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Full opt-in Gemini Vision classifier returning a contract-valid `Observation`
 * with solar position computed strictly by `/src/engine`.
 */
export async function classifyPointGemini(input: {
  image: RgbImageData;
  point: NormalizedPoint;
  spot: Spot;
  photo: Pick<PhotoRecord, 'photoId' | 'utc'>;
  consent: GeminiConsentRequest;
  leafConfig?: LeafScheduleConfig;
  leafOverride?: LeafState;
  fetchImpl?: typeof fetch;
}): Promise<ClassificationResult> {
  assertGeminiConsent(input.consent);

  const { azDeg, elDegApparent } = sunPosition(
    input.photo.utc,
    input.spot.lat,
    input.spot.lon,
    input.spot.elevM ?? 0,
  );
  const leaf: LeafState =
    input.leafOverride ??
    resolveLeafState(input.photo.utc, input.spot.tz, input.leafConfig);

  const raw = await classifyPatchGemini(
    input.image,
    input.point,
    input.consent,
    input.fetchImpl,
  );

  return {
    kind: raw.kind,
    isDappled: raw.isDappled,
    confidence: raw.confidence,
    reason: raw.reason,
    observation: {
      spotId: input.spot.id,
      utc: input.photo.utc,
      sunAzDeg: azDeg,
      sunElDeg: elDegApparent,
      kind: raw.kind,
      confidence: raw.confidence,
      leaf,
      source: { photoId: input.photo.photoId, dataset: 'gemini-vision-crop' },
    },
  };
}
