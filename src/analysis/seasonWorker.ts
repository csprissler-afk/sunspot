import { buildSeasonViewModel } from './seasonPresenter';
import type { SeasonWorkerRequest, SeasonWorkerResponse } from './types';

/** Evaluates a season worker request using `buildSeasonViewModel` cleanly. */
export function processSeasonWorkerMessage(
  req: SeasonWorkerRequest,
): SeasonWorkerResponse {
  try {
    const viewModel = buildSeasonViewModel(
      req.spot,
      req.leafOnMask,
      req.leafOffMask,
      req.options,
    );
    return {
      id: req.id,
      ok: true,
      viewModel,
    };
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

type WorkerGlobalLike = {
  onmessage: ((event: MessageEvent<SeasonWorkerRequest>) => void) | null;
  postMessage: (message: SeasonWorkerResponse) => void;
};

if (
  typeof window === 'undefined' &&
  typeof (globalThis as { postMessage?: unknown }).postMessage === 'function'
) {
  const scope = globalThis as unknown as WorkerGlobalLike;
  scope.onmessage = (event: MessageEvent<SeasonWorkerRequest>) => {
    const response = processSeasonWorkerMessage(event.data);
    scope.postMessage(response);
  };
}
