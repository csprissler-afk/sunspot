import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseImageMetadata } from '../src/intake/exifParser';
import { processIntakeFiles } from '../src/intake/intakePipeline';

const CORPUS_DIR = path.resolve(process.cwd(), 'data/real-exif-corpus');

function listCorpusFiles(): string[] {
  try {
    return fs
      .readdirSync(CORPUS_DIR)
      .filter((name) => /\.(jpe?g|heic|heif)$/i.test(name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

const CORPUS_FILES = listCorpusFiles();

function guessMime(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.heic')) return 'image/heic';
  if (lower.endsWith('.heif')) return 'image/heif';
  return 'image/jpeg';
}

describe.skipIf(CORPUS_FILES.length === 0)(
  'Real phone camera EXIF corpus (drewnoakes/metadata-extractor-images)',
  () => {
    it('parses all downloaded phone camera photos without crashing or making network calls', async () => {
      expect(CORPUS_FILES.length).toBeGreaterThanOrEqual(20);

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('Unexpected network call during offline EXIF corpus test');
      });

      try {
        const inputs = CORPUS_FILES.map((fileName) => {
          const bytes = fs.readFileSync(path.join(CORPUS_DIR, fileName));
          return {
            data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            fileName,
            mimeType: guessMime(fileName),
          };
        });

        const parsedRaw = await Promise.all(
          inputs.map((f) => parseImageMetadata(f.data, { fileName: f.fileName, mimeType: f.mimeType })),
        );
        const batch = await processIntakeFiles(inputs);

        const rows: string[] = [
          '| File | Make / Model | Format | GPS | DTO | Offset | Heading | Status | Resolved UTC | Method / Reason |',
          '|---|---|---|---|---|---|---|---|---|---|',
        ];

        let withGps = 0;
        let withDto = 0;
        let withOffset = 0;
        let withHeading = 0;

        for (let i = 0; i < inputs.length; i++) {
          const file = inputs[i]!;
          const parsed = parsedRaw[i]!;
          const raw = parsed.raw;
          const surv = batch.survival.find((s) => s.fileName === file.fileName);
          const hasGps = surv?.gpsSurvived ?? false;
          const hasDto = surv?.dateTimeOriginalSurvived ?? false;
          const hasOffset = surv?.offsetTimeOriginalSurvived ?? false;
          const hasHeading = surv?.gpsImgDirectionSurvived ?? false;
          if (hasGps) withGps++;
          if (hasDto) withDto++;
          if (hasOffset) withOffset++;
          if (hasHeading) withHeading++;

          const accepted = batch.accepted.find((a) => a.record.fileName === file.fileName);
          const pending = batch.pending.find((p) => p.fileName === file.fileName);
          const rejected = batch.rejected.find((r) => r.fileName === file.fileName);

          const makeModel = [raw.make, raw.model].filter(Boolean).join(' ').replace(/\|/g, '/') || '—';
          const status = accepted ? 'accepted' : pending ? 'pending' : rejected ? 'rejected' : 'unknown';
          const utc = accepted ? accepted.record.utc : '—';
          const detail = accepted
            ? `${accepted.record.utcMethod} (${accepted.record.utcConfidence.toFixed(2)}, ${accepted.record.tz ?? 'no-tz'})`
            : pending
              ? `${pending.reason} (${pending.suggestedTz ?? 'no-tz'})`
              : rejected
                ? rejected.reasonCode
                : '—';

          rows.push(
            `| ${file.fileName} | ${makeModel} | ${parsed.format} | ${hasGps ? '✓' : '✗'} | ${hasDto ? '✓' : '✗'} | ${hasOffset ? '✓' : '✗'} | ${hasHeading ? '✓' : '✗'} | ${status} | ${utc} | ${detail} |`,
          );

          // Every file with valid GPS and timestamp should be accepted or pending (not corrupt/rejected)
          if (hasGps && (hasDto || (raw.gpsDateStamp && raw.gpsTimeStamp))) {
            expect(status === 'accepted' || status === 'pending').toBe(true);
          }
          if (accepted) {
            expect(accepted.record.utc).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
          }
        }

        console.log('\n=== Real Phone EXIF Corpus Report ===');
        console.log(rows.join('\n'));
        console.log(
          `\nTotals (${inputs.length} files): accepted=${batch.accepted.length}, pending=${batch.pending.length}, rejected=${batch.rejected.length} | GPS=${withGps}/${inputs.length}, DTO=${withDto}/${inputs.length}, Offset=${withOffset}/${inputs.length}, Heading=${withHeading}/${inputs.length}`,
        );

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(batch.accepted.length + batch.pending.length + batch.rejected.length).toBe(inputs.length);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  },
);
