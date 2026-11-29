/**
 * CLI + lightweight localhost HTML validator backed by gitignored `data/ground-truth.json`.
 * Supports two observed times per transition:
 *  - Arrival: "first dappled light" and "clear sun (sharp shadow)"
 *  - Departure: "clear sun (sharp shadow)" ends and "last dappled light"
 * Reports minute errors against both times + implied horizon angle deltas, and flags
 * predictions falling between dappled and clear-sun times as
 * "consistent with bare-branch transmission".
 *
 * Usage:
 *   node tools/geo/validateGroundTruth.ts report
 *   node tools/geo/validateGroundTruth.ts log --spot=middle --date=2026-11-29 --arrive-dappled=09:15 --arrive-clear=09:35 --depart-clear=15:05 --depart-dappled=15:20 [--sky=clear] [--notes="..."]
 *   node tools/geo/validateGroundTruth.ts serve [--port=4175]
 */
import './_register.ts';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { HorizonMask, Spot } from '../../contracts/types.ts';
import type {
  GroundTruthComparison,
  GroundTruthEntry,
  GroundTruthSkyCondition,
} from '../../src/geodata/types.ts';
import {
  GROUND_TRUTH_PATH,
  REPORTS_DIR,
  loadGroundTruthEntries,
  loadTestSpots,
  readSurfaceClip,
  saveGroundTruthEntries,
} from './io.ts';
import type { StoredSpotMaskReport } from './generateSanityReport.ts';

function parseFlag(prefix: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

async function loadSpotsAndMasks(): Promise<{
  spotsById: Map<string, Spot>;
  masksBySpotId: Map<string, HorizonMask>;
  spotLabels: Map<string, string>;
}> {
  const geodata = await import('../../src/geodata/index.ts');
  const loaded = loadTestSpots();
  const spotsById = new Map<string, Spot>();
  const masksBySpotId = new Map<string, HorizonMask>();
  const spotLabels = new Map<string, string>();

  let clipGrids: {
    dsm1m: ReturnType<typeof readSurfaceClip>;
    dtm1m: ReturnType<typeof readSurfaceClip>;
    dsm2m: ReturnType<typeof readSurfaceClip>;
    dtm2m: ReturnType<typeof readSurfaceClip>;
  } | null = null;

  for (const s of loaded) {
    spotLabels.set(s.id, s.label);
    const cachedPath = path.join(REPORTS_DIR, `${s.id}.mask.json`);
    if (fs.existsSync(cachedPath)) {
      const cached = JSON.parse(
        fs.readFileSync(cachedPath, 'utf8'),
      ) as StoredSpotMaskReport;
      spotsById.set(s.id, { ...s, elevM: Math.round(cached.spotGroundElevM) });
      masksBySpotId.set(s.id, cached.combinedMask);
    } else {
      if (!clipGrids) {
        clipGrids = {
          dsm1m: readSurfaceClip('dsm_1m'),
          dtm1m: readSurfaceClip('dtm_1m'),
          dsm2m: readSurfaceClip('dsm_2m'),
          dtm2m: readSurfaceClip('dtm_2m'),
        };
      }
      const analysis = geodata.analyzeSurface(s, clipGrids.dsm1m, clipGrids.dtm1m, {
        farDsm: clipGrids.dsm2m,
        farDtm: clipGrids.dtm2m,
      });
      spotsById.set(s.id, { ...s, elevM: Math.round(analysis.spotGroundElevM) });
      masksBySpotId.set(s.id, analysis.combinedMask);
    }
  }

  return { spotsById, masksBySpotId, spotLabels };
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderStatusBadge(status: string, consistent: boolean): string {
  if (consistent) {
    return '<span class="badge badge-ok">✓ consistent with bare-branch transmission</span>';
  }
  return `<span class="badge badge-warn">• ${escapeHtml(status)}</span>`;
}

function fmtMin(v: number | null): string {
  if (v === null) return '—';
  return `${v > 0 ? '+' : ''}${v} min`;
}

function fmtDeg(v: number | null): string {
  if (v === null) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}°`;
}

function renderLocalHtmlPage(
  spotOptions: Array<{ id: string; label: string }>,
  comparisons: readonly GroundTruthComparison[],
  message?: string,
): string {
  const rowsHtml = comparisons
    .map((c) => {
      const e = c.entry;
      const renderRow = (label: string, t: GroundTruthComparison['arrival']) => `
        <tr>
          <td><strong>${escapeHtml(e.spotId)}</strong></td>
          <td>${escapeHtml(e.date)}</td>
          <td>${escapeHtml(label)}</td>
          <td>${escapeHtml(t.predictedTime ?? 'none')}<br><small>${escapeHtml(t.predictedEarliestTime ?? '—')} – ${escapeHtml(t.predictedLatestTime ?? '—')}</small></td>
          <td>${escapeHtml(t.dappledObservedTime ?? '—')}</td>
          <td>${escapeHtml(t.clearSunObservedTime ?? '—')}</td>
          <td>${escapeHtml(fmtMin(t.errVsDappledMin))}</td>
          <td>${escapeHtml(fmtMin(t.errVsClearSunMin))}</td>
          <td>${escapeHtml(fmtDeg(t.impliedElDeltaVsDappledDeg))} / ${escapeHtml(fmtDeg(t.impliedElDeltaVsClearSunDeg))}</td>
          <td>${renderStatusBadge(t.status, t.consistentWithBareBranchTransmission)}</td>
        </tr>`;
      return renderRow('Arrival', c.arrival) + renderRow('Departure', c.departure);
    })
    .join('\n');

  const optsHtml = spotOptions
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)} (${escapeHtml(s.id)})</option>`)
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SunSpot Geodata Ground-Truth Validator</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #000; background: #fff; margin: 1.5rem auto; max-width: 1120px; padding: 0 1rem; line-height: 1.45; }
    h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
    .note { border-left: 4px solid #0072B2; padding: 0.5rem 0.75rem; background: #f4f8fb; margin-bottom: 1rem; font-size: 0.92rem; }
    .msg { border: 2px solid #009E73; padding: 0.6rem 0.8rem; margin-bottom: 1rem; font-weight: 600; }
    form { border: 2px solid #000; padding: 1rem; margin-bottom: 1.5rem; display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 0.75rem; }
    label { display: flex; flex-direction: column; font-size: 0.88rem; font-weight: 600; gap: 0.25rem; }
    input, select { min-height: 44px; padding: 0.4rem 0.5rem; border: 1.5px solid #000; font-size: 1rem; background: #fff; color: #000; }
    button { min-height: 44px; padding: 0.5rem 1.2rem; background: #0072B2; color: #fff; border: 2px solid #000; font-size: 1rem; font-weight: 700; cursor: pointer; align-self: end; }
    table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
    th, td { border: 1px solid #000; padding: 0.45rem 0.5rem; text-align: left; vertical-align: top; }
    th { background: #f0f0f0; }
    .badge { display: inline-block; padding: 0.15rem 0.45rem; border: 1.5px solid #000; font-weight: 600; font-size: 0.82rem; }
    .badge-ok { background: #e8f6f0; border-color: #009E73; }
    .badge-warn { background: #fff7e6; border-color: #D55E00; }
  </style>
</head>
<body>
  <h1>SunSpot — Local Geodata Ground-Truth Validator</h1>
  <div class="note">
    Logs stay strictly local in gitignored <code>data/ground-truth.json</code> (no raw coordinates shown).
    Record both <strong>dappled light</strong> and <strong>clear sun (sharp shadow)</strong> times for arrival &amp; departure.
  </div>
  ${message ? `<div class="msg">${escapeHtml(message)}</div>` : ''}
  <form method="POST" action="/log">
    <label>Spot
      <select name="spotId" required>${optsHtml}</select>
    </label>
    <label>Date (local)
      <input type="date" name="date" required value="${new Date().toISOString().slice(0, 10)}" />
    </label>
    <label>Arrival — First dappled light
      <input type="time" name="arriveDappled" />
    </label>
    <label>Arrival — Clear sun (sharp shadow)
      <input type="time" name="arriveClear" />
    </label>
    <label>Departure — Clear sun ends
      <input type="time" name="departClear" />
    </label>
    <label>Departure — Last dappled light
      <input type="time" name="departDappled" />
    </label>
    <label>Sky condition
      <select name="skyCondition">
        <option value="clear">clear</option>
        <option value="mostly-clear">mostly-clear</option>
        <option value="hazy">hazy</option>
      </select>
    </label>
    <label>Notes
      <input type="text" name="notes" placeholder="e.g. bare deciduous edge" />
    </label>
    <button type="submit">Log &amp; Compare</button>
  </form>

  <table>
    <thead>
      <tr>
        <th>Spot</th><th>Date</th><th>Transition</th><th>Predicted (Band)</th>
        <th>Dappled Obs</th><th>Clear-Sun Obs</th>
        <th>Err vs Dappled</th><th>Err vs Clear</th>
        <th>Implied ΔEl (Dap / Clr)</th><th>Verdict</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml || '<tr><td colspan="10">No observations logged yet.</td></tr>'}
    </tbody>
  </table>
</body>
</html>`;
}

async function runReport(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');
  const entries = loadGroundTruthEntries();
  if (entries.length === 0) {
    console.log(
      `No ground-truth observations found at ${GROUND_TRUTH_PATH}. Use "log" or "serve" to add entries.`,
    );
    return;
  }
  const { spotsById, masksBySpotId } = await loadSpotsAndMasks();
  const comparisons = geodata.evaluateGroundTruthSuite(
    spotsById,
    masksBySpotId,
    entries,
    engine.evaluateDay,
    engine.sunPosition,
  );
  console.log(geodata.formatGroundTruthReport(comparisons));
}

async function runLog(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');

  const spotId = parseFlag('--spot=');
  const date = parseFlag('--date=');
  if (!spotId || !date) {
    throw new Error(
      'Usage: node tools/geo/validateGroundTruth.ts log --spot=<id> --date=YYYY-MM-DD [--arrive-dappled=HH:MM] [--arrive-clear=HH:MM] [--depart-clear=HH:MM] [--depart-dappled=HH:MM] [--sky=clear] [--notes=...]',
    );
  }

  const skyRaw = parseFlag('--sky=') ?? 'clear';
  const skyCondition: GroundTruthSkyCondition =
    skyRaw === 'mostly-clear' || skyRaw === 'hazy' ? skyRaw : 'clear';

  const entry: GroundTruthEntry = {
    id: `${spotId}-${date}-${Date.now()}`,
    spotId,
    date,
    arrival: {
      firstDappled: parseFlag('--arrive-dappled='),
      clearSun: parseFlag('--arrive-clear='),
    },
    departure: {
      clearSunEnds: parseFlag('--depart-clear='),
      lastDappled: parseFlag('--depart-dappled='),
    },
    skyCondition,
    notes: parseFlag('--notes='),
    loggedAtUtc: new Date().toISOString(),
  };

  const { spotsById, masksBySpotId } = await loadSpotsAndMasks();
  const spot = spotsById.get(spotId);
  const mask = masksBySpotId.get(spotId);
  if (!spot || !mask) {
    throw new Error(`Unknown spotId "${spotId}" in data/test-spots.json.`);
  }

  const comp = geodata.compareGroundTruthEntry(
    spot,
    mask,
    entry,
    engine.evaluateDay,
    engine.sunPosition,
  );

  const entries = loadGroundTruthEntries();
  entries.push(entry);
  saveGroundTruthEntries(entries);
  console.log(`Saved entry ${entry.id} to ${GROUND_TRUTH_PATH}.\n`);
  console.log(geodata.formatGroundTruthReport([comp]));
}

async function runServe(): Promise<void> {
  const geodata = await import('../../src/geodata/index.ts');
  const engine = await import('../../src/engine/index.ts');
  const port = Number(parseFlag('--port=') ?? '4175') || 4175;
  const { spotsById, masksBySpotId, spotLabels } = await loadSpotsAndMasks();
  const spotOptions = Array.from(spotLabels.entries()).map(([id, label]) => ({
    id,
    label,
  }));

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      const entries = loadGroundTruthEntries();
      const comps = geodata.evaluateGroundTruthSuite(
        spotsById,
        masksBySpotId,
        entries,
        engine.evaluateDay,
        engine.sunPosition,
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderLocalHtmlPage(spotOptions, comps));
      return;
    }

    if (req.method === 'POST' && req.url === '/log') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        try {
          const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const spotId = params.get('spotId') ?? '';
          const date = params.get('date') ?? '';
          const sky = params.get('skyCondition');
          const skyCondition: GroundTruthSkyCondition =
            sky === 'mostly-clear' || sky === 'hazy' ? sky : 'clear';
          const cleanTime = (k: string) => {
            const v = params.get(k)?.trim();
            return v ? v : undefined;
          };

          const entry: GroundTruthEntry = {
            id: `${spotId}-${date}-${Date.now()}`,
            spotId,
            date,
            arrival: {
              firstDappled: cleanTime('arriveDappled'),
              clearSun: cleanTime('arriveClear'),
            },
            departure: {
              clearSunEnds: cleanTime('departClear'),
              lastDappled: cleanTime('departDappled'),
            },
            skyCondition,
            notes: params.get('notes')?.trim() || undefined,
            loggedAtUtc: new Date().toISOString(),
          };

          const entries = loadGroundTruthEntries();
          entries.push(entry);
          saveGroundTruthEntries(entries);

          const comps = geodata.evaluateGroundTruthSuite(
            spotsById,
            masksBySpotId,
            entries,
            engine.evaluateDay,
            engine.sunPosition,
          );
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderLocalHtmlPage(
              spotOptions,
              comps,
              `Logged observation for ${spotId} on ${date}.`,
            ),
          );
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Invalid submission: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(
      `Localhost Ground-Truth Validator listening at http://127.0.0.1:${port}/ (Ctrl+C to stop)`,
    );
  });
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'report';
  if (cmd === 'report') await runReport();
  else if (cmd === 'log') await runLog();
  else if (cmd === 'serve') await runServe();
  else {
    throw new Error(`Unknown command "${cmd}". Expected "report", "log", or "serve".`);
  }
}

main().catch((err: unknown) => {
  console.error('validateGroundTruth failed:', err);
  process.exitCode = 1;
});
