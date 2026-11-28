import { describe, expect, it, vi } from 'vitest';
import type { Spot } from '@contracts/types';
import { buildGeminiCropPayload, classifyPointGemini } from './geminiClassifier';
import { decodePngNode } from './pngDecode';
import type { RgbImageData } from './types';

function makeTestImage(width = 320, height = 240): RgbImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      data[idx] = 150;
      data[idx + 1] = 190;
      data[idx + 2] = 95;
      data[idx + 3] = 255;
    }
  }
  return { width, height, data };
}

const SPOT: Spot = {
  id: 'spot-1',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

describe('geminiClassifier (opt-in & EXIF/GPS-free crop)', () => {
  it('throws and makes zero network requests when user consent is not granted', async () => {
    const fetchSpy = vi.fn();
    await expect(
      classifyPointGemini({
        image: makeTestImage(),
        point: { xNorm: 0.5, yNorm: 0.5 },
        spot: SPOT,
        photo: { photoId: 'p1', utc: '2026-06-21T17:10:00Z' },
        consent: { consentGranted: false, apiKey: 'test-key' },
        fetchImpl: fetchSpy as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/consent/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('produces a valid pixel-only crop containing zero EXIF/GPS metadata bytes', async () => {
    const crop = await buildGeminiCropPayload(makeTestImage(400, 300), {
      xNorm: 0.4,
      yNorm: 0.6,
    });
    expect(crop.width).toBe(256);
    expect(crop.height).toBe(256);
    expect(crop.mimeType).toBe('image/png');

    // Verify zero EXIF / GPS / text chunks exist in encoded PNG payload
    const latin1 = new TextDecoder('latin1').decode(crop.bytes);
    expect(latin1).not.toContain('Exif');
    expect(latin1).not.toContain('GPS');
    expect(latin1).not.toContain('eXIf');
    expect(latin1).not.toContain('tEXt');

    // Verify encoded PNG round-trips cleanly
    const decoded = decodePngNode(crop.bytes);
    expect(decoded.width).toBe(256);
    expect(decoded.height).toBe(256);
  });

  it('parses mocked Gemini responses and maps dappled verdict to confidence < 0.5', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    verdict: 'dappled',
                    confidence: 0.8,
                    reason: 'Tree leaves cast speckled spots.',
                  }),
                },
              ],
            },
          },
        ],
      }),
    });

    const res = await classifyPointGemini({
      image: makeTestImage(),
      point: { xNorm: 0.5, yNorm: 0.5 },
      spot: SPOT,
      photo: { photoId: 'p1', utc: '2026-06-21T17:10:00Z' },
      consent: { consentGranted: true, apiKey: 'mock-key' },
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(res.isDappled).toBe(true);
    expect(res.confidence).toBeLessThan(0.5);
    expect(res.observation.source.dataset).toBe('gemini-vision-crop');
  });
});
