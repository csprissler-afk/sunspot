// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HorizonMask, Spot } from '@contracts/types';
import { createFixtureSet } from '@src/intake/__fixtures__/generateFixtures';
import { createEmptyHorizonMask } from './maskUpdater';
import { processSeasonWorkerMessage } from './seasonWorker';
import {
  createSeasonWorkerClient,
  type WorkerLike,
} from './seasonWorkerClient';
import { SunSpotFlow } from './components/SunSpotFlow';
import type { RgbImageData, SeasonViewModel, SeasonWorkerRequest } from './types';

const PICTON: Spot = {
  id: 'picton-worker-test',
  lat: 44.0084,
  lon: -77.1406,
  elevM: 80,
  tz: 'America/Toronto',
  heightAboveGroundM: 0,
};

function makeOpenMask(): HorizonMask {
  const m = createEmptyHorizonMask(PICTON.id, 'on');
  m.lo.fill(0);
  m.hi.fill(0);
  return m;
}

class MockWorker implements WorkerLike {
  posted: SeasonWorkerRequest[] = [];
  terminated = false;
  onmessage: ((event: MessageEvent<ReturnType<typeof processSeasonWorkerMessage>>) => void) | null =
    null;
  onerror: ((event: ErrorEvent | Event) => void) | null = null;

  postMessage(message: SeasonWorkerRequest): void {
    this.posted.push(message);
  }

  emitResponse(resp: ReturnType<typeof processSeasonWorkerMessage>): void {
    this.onmessage?.({ data: resp } as MessageEvent<
      ReturnType<typeof processSeasonWorkerMessage>
    >);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('seasonWorker & SeasonWorkerClient', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('processes requests in processSeasonWorkerMessage and handles errors cleanly', () => {
    const openOn = makeOpenMask();
    const openOff = { ...openOn, leaf: 'off' as const };
    const okResp = processSeasonWorkerMessage({
      id: 7,
      spot: PICTON,
      leafOnMask: openOn,
      leafOffMask: openOff,
      options: {
        year: 2026,
        representativeDate: '2026-06-21',
        currentDate: '2026-06-21',
      },
    });
    expect(okResp.id).toBe(7);
    expect(okResp.ok).toBe(true);
    if (okResp.ok) {
      expect(okResp.viewModel.representativeDate).toBe('2026-06-21');
      expect(okResp.viewModel.day.directSunH[0]).toBeGreaterThan(15);
    }

    const badMask: HorizonMask = {
      ...openOn,
      lo: [10],
      hi: [20],
    };
    const errResp = processSeasonWorkerMessage({
      id: 8,
      spot: PICTON,
      leafOnMask: badMask,
      leafOffMask: badMask,
    });
    expect(errResp.id).toBe(8);
    expect(errResp.ok).toBe(false);
  });

  it('ignores stale out-of-order worker responses so the latest request always wins', async () => {
    const mockWorker = new MockWorker();
    const client = createSeasonWorkerClient({ workerFactory: () => mockWorker });
    expect(client.isUsingWorker).toBe(true);

    const openOn = makeOpenMask();
    const openOff = { ...openOn, leaf: 'off' as const };

    const p1 = client.compute(PICTON, openOn, openOff, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    const p2 = client.compute(PICTON, openOn, openOff, {
      year: 2026,
      representativeDate: '2026-12-21',
      currentDate: '2026-11-29',
    });

    expect(mockWorker.posted).toHaveLength(2);
    expect(mockWorker.posted[0]!.id).toBe(1);
    expect(mockWorker.posted[1]!.id).toBe(2);

    // Emit stale response #1 BEFORE #2 — must be ignored, p2 still pending
    let p2Resolved = false;
    void p2.then(() => {
      p2Resolved = true;
    });
    mockWorker.emitResponse(processSeasonWorkerMessage(mockWorker.posted[0]!));
    await Promise.resolve();
    expect(p2Resolved).toBe(false);

    // Emit latest response #2 -> resolves p2; p1 was superseded (null)
    mockWorker.emitResponse(processSeasonWorkerMessage(mockWorker.posted[1]!));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeNull();
    expect(r2).not.toBeNull();
    expect((r2 as SeasonViewModel).representativeDate).toBe('2026-12-21');

    // Also verify reverse out-of-order (#4 arrives first, then stale #3)
    const p3 = client.compute(PICTON, openOn, openOff, {
      year: 2026,
      representativeDate: '2026-05-15',
      currentDate: '2026-06-21',
    });
    const p4 = client.compute(PICTON, openOn, openOff, {
      year: 2026,
      representativeDate: '2026-09-22',
      currentDate: '2026-06-21',
    });
    mockWorker.emitResponse(processSeasonWorkerMessage(mockWorker.posted[3]!));
    mockWorker.emitResponse(processSeasonWorkerMessage(mockWorker.posted[2]!));
    const [r3, r4] = await Promise.all([p3, p4]);
    expect(r3).toBeNull();
    expect(r4?.representativeDate).toBe('2026-09-22');

    client.terminate();
    expect(mockWorker.terminated).toBe(true);
  });

  it('falls back cleanly to synchronous buildSeasonViewModel when Worker is undefined', async () => {
    vi.stubGlobal('Worker', undefined);
    const client = createSeasonWorkerClient();
    expect(client.isUsingWorker).toBe(false);

    const openOn = makeOpenMask();
    const openOff = { ...openOn, leaf: 'off' as const };
    const vm = await client.compute(PICTON, openOn, openOff, {
      year: 2026,
      representativeDate: '2026-06-21',
      currentDate: '2026-06-21',
    });
    expect(vm).not.toBeNull();
    expect(vm!.representativeDate).toBe('2026-06-21');
    expect(vm!.day.directSunH[0]).toBeGreaterThan(15);
    client.terminate();
  });

  it('drives SunSpotFlow Result Card via Web Worker, drops stale date changes, and terminates worker on unmount', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;

    const spawned: MockWorker[] = [];
    class FakeBrowserWorker extends MockWorker {
      constructor() {
        super();
        spawned.push(this);
      }
    }
    vi.stubGlobal('Worker', FakeBrowserWorker);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:worker-ui-preview'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });

    const fixtures = createFixtureSet();
    const f1Found = fixtures.find((f) => f.fileName === '01_picton_summer_offset.jpg')!;
    const f1 = new File([new Uint8Array(f1Found.bytes).buffer], f1Found.fileName, {
      type: 'image/jpeg',
    });

    const makeRgb = (): RgbImageData => {
      const w = 120;
      const h = 90;
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        data[i * 4] = 160;
        data[i * 4 + 1] = 190;
        data[i * 4 + 2] = 95;
        data[i * 4 + 3] = 255;
      }
      return { width: w, height: h, data };
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(createElement(SunSpotFlow, { decodePhoto: async () => makeRgb() }));
    });

    const photoInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(photoInput, 'files', { configurable: true, value: [f1] });
    await act(async () => {
      photoInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
    });

    const stage = container.querySelector<HTMLElement>('.analysis-tap-stage')!;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 150,
      right: 200,
      bottom: 150,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    await act(async () => {
      stage.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 75 }));
    });
    const seeResultsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('See sun results'),
    )!;
    await act(async () => {
      seeResultsBtn.click();
    });

    expect(container.textContent).toContain('Calculating growing-season sun results…');
    expect(spawned).toHaveLength(1);
    const worker = spawned[0]!;
    expect(worker.posted).toHaveLength(1);

    await act(async () => {
      worker.emitResponse(processSeasonWorkerMessage(worker.posted[0]!));
    });
    expect(container.textContent).toContain('Single-day breakdown · 2026-06-21');

    // Rapidly click Aug 1 then Sep 22 before worker answers -> stale Aug 1 must be ignored
    const augBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Aug 1'),
    )!;
    const sepBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Sep 22'),
    )!;
    await act(async () => {
      augBtn.click();
    });
    await act(async () => {
      sepBtn.click();
    });
    expect(worker.posted).toHaveLength(3);

    // Emit Sep 22 (#3) first, then stale Aug 1 (#2) -> Result Card stays on Sep 22!
    await act(async () => {
      worker.emitResponse(processSeasonWorkerMessage(worker.posted[2]!));
    });
    await act(async () => {
      worker.emitResponse(processSeasonWorkerMessage(worker.posted[1]!));
    });
    expect(container.textContent).toContain('Single-day breakdown · 2026-09-22');

    // Unmount terminates the worker
    expect(worker.terminated).toBe(false);
    await act(async () => {
      root.unmount();
    });
    expect(worker.terminated).toBe(true);
  });
});
