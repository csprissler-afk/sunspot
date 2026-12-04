import type { HorizonMask, Spot } from '@contracts/types';
import { buildSeasonViewModel } from './seasonPresenter';
import type {
  BuildSeasonViewModelOptions,
  SeasonViewModel,
  SeasonWorkerRequest,
  SeasonWorkerResponse,
} from './types';

export type WorkerLike = {
  postMessage: (message: SeasonWorkerRequest) => void;
  terminate: () => void;
  onmessage: ((event: MessageEvent<SeasonWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent | Event) => void) | null;
};

export type SeasonWorkerClientOptions = {
  /** Optional factory for unit tests; defaults to Vite ESM Web Worker when available. */
  workerFactory?: () => WorkerLike | null;
};

function createDefaultWorker(): WorkerLike | null {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('./seasonWorker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as WorkerLike;
  } catch {
    return null;
  }
}

/**
 * Manages a Web Worker for season + seasonal advice calculation with monotonic request IDs
 * so rapid updates ignore stale in-flight responses. Falls back cleanly to synchronous
 * `buildSeasonViewModel` when `Worker` is unavailable (Node / jsdom / Vitest).
 */
export class SeasonWorkerClient {
  private worker: WorkerLike | null = null;
  private nextId = 0;
  private latestId = 0;
  private terminated = false;
  private pending = new Map<
    number,
    {
      resolve: (vm: SeasonViewModel | null) => void;
      reject: (err: Error) => void;
    }
  >();

  constructor(options: SeasonWorkerClientOptions = {}) {
    const factory = options.workerFactory ?? createDefaultWorker;
    this.worker = factory();
    if (this.worker) {
      this.worker.onmessage = (event: MessageEvent<SeasonWorkerResponse>) => {
        const resp = event.data;
        if (!resp || typeof resp.id !== 'number') return;
        // Strictly ignore stale/out-of-order responses that no longer match latestId
        if (resp.id !== this.latestId) {
          return;
        }
        const entry = this.pending.get(resp.id);
        if (!entry) return;
        this.pending.delete(resp.id);
        if (resp.ok) {
          entry.resolve(resp.viewModel);
        } else {
          entry.reject(new Error(resp.error));
        }
      };
      this.worker.onerror = () => {
        const entry = this.pending.get(this.latestId);
        if (entry) {
          this.pending.delete(this.latestId);
          entry.reject(new Error('Season calculation worker failed.'));
        }
      };
    }
  }

  get isUsingWorker(): boolean {
    return this.worker !== null && !this.terminated;
  }

  get latestRequestId(): number {
    return this.latestId;
  }

  private supersedePending(): void {
    for (const [oldId, entry] of this.pending.entries()) {
      this.pending.delete(oldId);
      entry.resolve(null);
    }
  }

  /**
   * Synchronous calculation path (used automatically when `Worker` is unavailable).
   * Increments `latestRequestId` so any older in-flight worker response is ignored.
   */
  computeSync(
    spot: Spot,
    leafOnMask: HorizonMask,
    leafOffMask: HorizonMask,
    options?: BuildSeasonViewModelOptions,
  ): SeasonViewModel {
    this.nextId += 1;
    this.latestId = this.nextId;
    this.supersedePending();
    return buildSeasonViewModel(spot, leafOnMask, leafOffMask, options);
  }

  /**
   * Computes `SeasonViewModel` in the Web Worker (or synchronously if `Worker` is unavailable).
   * Resolves to `null` if superseded by a newer request or terminated before completion.
   */
  compute(
    spot: Spot,
    leafOnMask: HorizonMask,
    leafOffMask: HorizonMask,
    options?: BuildSeasonViewModelOptions,
  ): Promise<SeasonViewModel | null> {
    if (this.terminated) {
      return Promise.resolve(null);
    }

    const id = ++this.nextId;
    this.latestId = id;
    this.supersedePending();

    if (!this.worker) {
      try {
        const vm = buildSeasonViewModel(spot, leafOnMask, leafOffMask, options);
        return Promise.resolve(vm);
      } catch (err) {
        return Promise.reject(
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    }

    return new Promise<SeasonViewModel | null>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({
        id,
        spot,
        leafOnMask,
        leafOffMask,
        options,
      });
    });
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.supersedePending();
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
  }
}

export function createSeasonWorkerClient(
  options?: SeasonWorkerClientOptions,
): SeasonWorkerClient {
  return new SeasonWorkerClient(options);
}
