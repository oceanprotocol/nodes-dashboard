/**
 * Engine readiness and startup progress, as reported by ocean-node on a service job.
 *
 * `Running` means the container process started — nothing more. vLLM then spends minutes pulling
 * weights and warming the engine, and its forwarded port answers 503 (or refuses the connection)
 * for that entire window, so a consumer handed the URL at `Running` gets nothing but errors. The
 * node closes that gap: for the engines it recognises (see ocean-node `components/c2d/
 * serviceEngines`) it asks the workload itself whether it can serve requests, and reports the
 * verdict here along with how much of the model has downloaded.
 *
 * The shapes are @oceanprotocol/lib's, but every field is optional on the job and a stored copy
 * from the incentive backend carries null for keys the node omits. They're read through the guards
 * below so a node that predates the feature — or one that doesn't recognise the image — degrades to
 * `null` rather than throwing, and the UI falls back to the old container-level status.
 */

import {
  ServiceImagePullProgress,
  ServiceModelDownload,
  ServiceReadiness,
  ServiceReadinessState,
} from '@oceanprotocol/lib';

const READINESS_STATES: ServiceReadinessState[] = ['waiting', 'ready', 'failing'];

/**
 * Narrow-or-null reader for `job.readiness`. Null means the node has no verdict: it doesn't report
 * readiness, or it reports `unknown` (the service answered only with an auth challenge).
 */
export function getServiceReadiness(job: unknown): ServiceReadiness | null {
  if (!job || typeof job !== 'object') {
    return null;
  }
  const readiness = (job as { readiness?: unknown }).readiness;
  if (!readiness || typeof readiness !== 'object') {
    return null;
  }
  const state = (readiness as { state?: unknown }).state;
  if (typeof state !== 'string' || !READINESS_STATES.includes(state as ServiceReadinessState)) {
    return null;
  }
  return readiness as ServiceReadiness;
}

/** Narrow-or-null reader for `job.imagePull`. Null also means "image was already cached". */
export function getImagePullProgress(job: unknown): ServiceImagePullProgress | null {
  if (!job || typeof job !== 'object') {
    return null;
  }
  const pull = (job as { imagePull?: unknown }).imagePull;
  if (!pull || typeof pull !== 'object') {
    return null;
  }
  const p = pull as Record<string, unknown>;
  if (typeof p.percent !== 'number' || typeof p.downloadedBytes !== 'number') {
    return null;
  }
  return pull as ServiceImagePullProgress;
}

/** Narrow-or-null reader for `job.modelDownload`. */
export function getModelDownload(job: unknown): ServiceModelDownload | null {
  if (!job || typeof job !== 'object') {
    return null;
  }
  const download = (job as { modelDownload?: unknown }).modelDownload;
  if (!download || typeof download !== 'object') {
    return null;
  }
  const d = download as Record<string, unknown>;
  if (typeof d.downloadedBytes !== 'number' || typeof d.filesComplete !== 'number') {
    return null;
  }
  // A stored copy of the record carries null for the keys the node omits.
  return {
    ...d,
    totalBytes: numberOrUndefined(d.totalBytes),
    percent: numberOrUndefined(d.percent),
    filesTotal: numberOrUndefined(d.filesTotal),
  } as ServiceModelDownload;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** A download listed up front (a template's manifest) is done when every entry is. */
export function isModelDownloading(download: ServiceModelDownload): boolean {
  return download.filesTotal !== undefined ? download.filesComplete < download.filesTotal : download.percent !== 100;
}

/** What the node reports about a live service's startup, beyond its container status. */
export interface ServiceStartup {
  readiness: ServiceReadiness | null;
  modelDownload: ServiceModelDownload | null;
}

export function getServiceStartup(job: unknown): ServiceStartup {
  return { readiness: getServiceReadiness(job), modelDownload: getModelDownload(job) };
}

/**
 * Whether the service can actually take requests.
 *
 * `true` for a node that reports no readiness at all — which covers both an older node and a
 * workload the node doesn't recognise. The old behaviour is the fallback, so those services keep
 * handing out their endpoint at `Running` rather than being gated forever on a signal that will
 * never arrive.
 */
export function isServiceReady(job: unknown): boolean {
  const readiness = getServiceReadiness(job);
  if (!readiness) {
    return true;
  }
  return readiness.state === 'ready';
}
