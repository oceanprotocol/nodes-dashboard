import { AUTH_TOKEN_VALIDITY_MS } from '@/constants/auth-token';
import { HTTP_NODE_URLS } from '@/constants/default-node';
import { NodeUri } from '@/contexts/P2PContext';
import { NODE_URL } from '@/lib/constants';
import { directNodeCommandJson, NodeCommandError } from '@/lib/direct-node-command';
import { signNodeCommandMessage } from '@/lib/sign-message';
import { SignMessageFn } from '@/lib/use-ocean-account';
import { withTimeout } from '@/lib/with-timeout';
import { Multiaddr, multiaddr } from '@multiformats/multiaddr';
import {
  generateClientChallenge,
  prepareAuthTokenRequest,
  PROTOCOL_COMMANDS,
  ProviderInstance,
  resolveVerifiedIssuer,
  type ComputeAlgorithm,
  type ComputeAsset,
  type ComputeJob,
  type ComputeJobMetadata,
  type ComputeResourceRequest,
  type EscrowEventRecord,
  type EscrowEventsFilter,
  type NodeComputeJob,
  type NodeLogsParams,
  type NodeP2P,
  type NodeStatus,
  type OceanNode,
  type PersistentStorageAccessList,
  type PersistentStorageBucket,
  type PersistentStorageDeleteFileResponse,
  type PersistentStorageFileEntry,
  type ServiceJob,
  type ServiceJobListed,
  type ServiceListFilters,
  type ServicePayment,
  type ServiceRestartParams,
  type ServiceStartParams,
  type ServiceTemplatePublic,
  type SignerOrAuthTokenOrSignature,
} from '@oceanprotocol/lib';

/** Pull the peer id from the `/p2p/<id>` suffix of a multiaddr string, or null when absent. */
function peerIdFromMultiaddr(addr: string): string | null {
  const parts = addr.split('/p2p/');
  return parts.length > 1 ? parts[parts.length - 1].split('/')[0] || null : null;
}

export function peerIdOf(input: NodeUri): string | undefined {
  if (Array.isArray(input)) {
    return input.map(peerIdFromMultiaddr).find((id): id is string => !!id);
  }
  if (typeof input === 'object' && 'nodeId' in input) {
    return input.nodeId;
  }
  const value = String(input);
  return peerIdFromMultiaddr(value) ?? value;
}

// ocean.js sends a url over HTTP and a peer id / multiaddr over P2P.
export function normalizeNodeUri(input: NodeUri): OceanNode {
  const peerId = peerIdOf(input);
  if (peerId && HTTP_NODE_URLS[peerId]) {
    return HTTP_NODE_URLS[peerId];
  }
  if (Array.isArray(input)) {
    return { nodeId: peerId, multiaddress: input.map((a) => multiaddr(a)) } as NodeP2P;
  }
  return input;
}

// ocean.js fetchConfig is P2P-only, even for a url; the payload's `command` overrides FETCH_CONFIG.
export async function sendNodeCommand(
  nodeUri: NodeUri,
  { command, ...body }: { command: string } & Record<string, unknown>
): Promise<any> {
  const peerId = peerIdOf(nodeUri);
  if (peerId && HTTP_NODE_URLS[peerId]) {
    return directNodeCommandJson({ body, command, gatewayUrl: HTTP_NODE_URLS[peerId], label: command, peerId });
  }
  return ProviderInstance.fetchConfig(normalizeNodeUri(nodeUri), { command, ...body });
}

export async function initializeP2P(bootstrapNodes: string[]): Promise<void> {
  await ProviderInstance.setupP2P({
    bootstrapPeers: bootstrapNodes,
    libp2p: {
      connectionGater: {
        denyDialMultiaddr: async (multiaddr: Multiaddr) => {
          const addr = multiaddr.toString();
          return !(addr.includes('/tls') || addr.includes('/wss'));
        },
      },
    },
  });
  console.log('P2P node set up');
}

export async function getNodeEnvs(nodeUri: NodeUri) {
  return ProviderInstance.getComputeEnvironments(normalizeNodeUri(nodeUri));
}

const ESCROW_EVENTS_PAGE_SIZE = 250;

// Every node indexes ALL on-chain escrow events (not just its own), so one node is enough.
// Not via ocean.js: its fetch returns [] on failure, which would pass a node outage off as an empty history.
export async function getEscrowEvents(
  filter: Omit<EscrowEventsFilter, 'offset' | 'ranges' | 'size'>
): Promise<EscrowEventRecord[]> {
  const events = new Map<string, EscrowEventRecord>();
  for (let offset = 0; ; offset += ESCROW_EVENTS_PAGE_SIZE) {
    const params = new URLSearchParams({ offset: String(offset), size: String(ESCROW_EVENTS_PAGE_SIZE) });
    for (const [key, value] of Object.entries(filter)) {
      if (value !== undefined && value !== null) {
        params.set(key, String(value));
      }
    }
    const response = await fetch(`${NODE_URL}/api/services/escrow/events?${params.toString()}`);
    if (!response.ok) {
      throw new Error(`Failed to fetch escrow events: ${response.status}`);
    }
    const page = (await response.json()) as EscrowEventRecord[];
    for (const event of page) {
      events.set(event.id, event);
    }
    if (page.length < ESCROW_EVENTS_PAGE_SIZE) {
      return [...events.values()];
    }
  }
}

// --- Node metrics (ocean-node >= 4.1.0) ---
// These ride the gateway's /directCommand rather than ocean.js: the lib ships no wrapper for the two
// commands, and its only generic P2P sender is private. Both are unauthenticated — no wallet, no
// node token — so any visitor to a node's page can read them.
/**
 * One signal that aborts when either input does. `AbortSignal.any` is the platform version of this,
 * but is unavailable on Safari < 17.4, which is still inside this app's support range — so the
 * fallback wires listeners by hand. `once` on each listener lets both signals be garbage collected
 * with the request.
 */
function combineSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  if (!secondary) {
    return primary;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([primary, secondary]);
  }
  const controller = new AbortController();
  const abort = (reason: unknown) => controller.abort(reason);
  for (const signal of [primary, secondary]) {
    if (signal.aborted) {
      abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => abort(signal.reason), { once: true });
  }
  return controller.signal;
}

const NODE_METRICS_TIMEOUT_MS = 20_000;
const NODE_METRICS_HISTORY_TIMEOUT_MS = 45_000;

/** Live per-node resource snapshot for ANY node. Returns the raw body; narrow it with
 * `asNodeMetricsSnapshot`. */
export async function getNodeMetrics({
  multiaddrs,
  peerId,
}: {
  multiaddrs?: string[];
  peerId: string;
}): Promise<unknown> {
  return withTimeout(
    (signal) =>
      directNodeCommandJson<unknown>({
        command: 'getNodeMetrics',
        label: 'Node metrics',
        multiaddrs,
        peerId,
        signal,
      }),
    NODE_METRICS_TIMEOUT_MS,
    'Node metrics'
  );
}

/**
 * Hourly history buckets. Bounds are epoch MILLISECONDS and optional node-side, but always pass a
 * bounded range: omitting them serves the node's whole retention window (180 days by default = 4320
 * buckets), and the gateway sends no content-encoding, so a bucket costs a few KB on the wire.
 */
export async function getNodeMetricsHistory({
  multiaddrs,
  peerId,
  signal: callerSignal,
  startTime,
  stopTime,
}: {
  multiaddrs?: string[];
  peerId: string;
  /**
   * Abort from the caller — a range or node change while this is still in flight. Combined with the
   * timeout's own signal rather than replacing it, so whichever fires first cancels the request.
   * Worth doing here specifically: this is the expensive read, and ocean-node rate-limits by
   * requester IP, which for a remote target is the shared GATEWAY — an abandoned 45s request keeps
   * holding a slot every other viewer of this node is queueing for.
   */
  signal?: AbortSignal;
  startTime: number;
  stopTime: number;
}): Promise<unknown> {
  return withTimeout(
    (timeoutSignal) =>
      directNodeCommandJson<unknown>({
        body: { startTime, stopTime },
        command: 'getNodeMetricsHistory',
        label: 'Node metrics history',
        multiaddrs,
        peerId,
        signal: combineSignals(timeoutSignal, callerSignal),
      }),
    NODE_METRICS_HISTORY_TIMEOUT_MS,
    'Node metrics history'
  );
}

/**
 * "This node will never answer": the target node predates the command (501 `No handler found`), or
 * the GATEWAY itself does (400 + `Invalid or unrecognized command`, raised by validateCommands
 * before it ever forwards). Terminal — a node's build doesn't change under us, so callers stop
 * polling instead of retrying. Status first, text second: the strings are ocean-node's
 * human-readable errors and could be reworded in a future release.
 */
export function isNodeMetricsUnsupported(error: unknown): boolean {
  if (!(error instanceof NodeCommandError)) {
    return false;
  }
  if (error.status === 501) {
    return true;
  }
  return error.status === 400 && /unrecognized command/i.test(error.message);
}

/** History specifically disabled or DB-less node-side (NODE_METRICS_HISTORY_ENABLED=false). Means
 * "unavailable", never "busy" — don't auto-retry it. */
export function isNodeMetricsHistoryUnavailable(error: unknown): boolean {
  return error instanceof NodeCommandError && error.status === 503;
}

/** The gateway could not reach the peer at all. The node header already reports offline nodes, so
 * callers stay quiet rather than adding a second red line. */
export function isNodeUnreachable(error: unknown): boolean {
  return error instanceof NodeCommandError && error.status === 404;
}

/** ocean-node rate-limits per requester IP across its whole API — and for a remote target the
 * requester is the GATEWAY, so every dashboard viewer polling this node shares one budget. */
export function isNodeRateLimited(error: unknown): boolean {
  if (!(error instanceof NodeCommandError)) {
    return false;
  }
  return error.status === 429 || (error.status === 403 && /rate limit/i.test(error.message));
}

export async function getNonce(nodeUri: NodeUri, consumerAddress: string): Promise<number> {
  return ProviderInstance.getNonce(normalizeNodeUri(nodeUri), consumerAddress);
}

async function getVerifiedNodeStatus(nodeUri: NodeUri): Promise<{ issuerPeerId: string; status: NodeStatus }> {
  const clientChallenge = generateClientChallenge();
  const status: NodeStatus = await sendNodeCommand(nodeUri, { command: PROTOCOL_COMMANDS.STATUS, clientChallenge });
  return { issuerPeerId: await resolveVerifiedIssuer(status, clientChallenge), status };
}

async function signNodeCommand({
  command,
  consumerAddress,
  issuerPeerId,
  nodeUri,
  signMessage,
}: {
  command: string;
  consumerAddress: string;
  issuerPeerId?: string;
  nodeUri: NodeUri;
  signMessage: SignMessageFn;
}): Promise<{ incrementedNonce: number; signature: string }> {
  const incrementedNonce = (await getNonce(nodeUri, consumerAddress)) + 1;
  const peerId = issuerPeerId ?? (await ProviderInstance.getNodeStatus(normalizeNodeUri(nodeUri)))?.id;
  if (!peerId) {
    throw new Error(`Could not resolve node peerId to sign ${command}.`);
  }
  const signature = await signNodeCommandMessage({
    command,
    consumerAddress,
    incrementedNonce,
    issuerPeerId: peerId,
    signMessage,
  });
  return { incrementedNonce, signature };
}

export async function getComputeStatus(nodeUri: NodeUri, authToken: string, jobId: string) {
  return ProviderInstance.computeStatus(normalizeNodeUri(nodeUri), authToken, jobId);
}

export async function getComputeJobResult(nodeUri: NodeUri, authToken: string, jobId: string, index: number) {
  const stream = await ProviderInstance.getComputeResult(normalizeNodeUri(nodeUri), authToken, jobId, index);
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export async function streamComputeResult(nodeUri: NodeUri, authToken: string, jobId: string, index: number) {
  return ProviderInstance.getComputeResult(normalizeNodeUri(nodeUri), authToken, jobId, index);
}

export async function streamComputeLogs(
  nodeUri: NodeUri,
  authToken: string,
  jobId: string,
  signal?: AbortSignal
): Promise<AsyncIterable<Uint8Array>> {
  return ProviderInstance.computeStreamableLogs(normalizeNodeUri(nodeUri), authToken, jobId, signal);
}

export async function createAuthToken({
  consumerAddress,
  issuerPeerId,
  nodeUri,
  signMessage,
  validUntil,
}: {
  consumerAddress: string;
  // Expected peerId of the target node. When set, minting is refused if the node proves a different identity.
  issuerPeerId?: string;
  nodeUri: NodeUri;
  signMessage: SignMessageFn;
  // Epoch-ms expiry. Defaults to AUTH_TOKEN_VALIDITY_MS from now; must stay within the node's maxTokenLifetime.
  validUntil?: number;
}): Promise<{ token: string; validUntil: number }> {
  // Mirrors ocean.js generateAuthToken, which needs an ethers Signer the smart-account path cannot provide.
  const expiry = validUntil ?? Date.now() + AUTH_TOKEN_VALIDITY_MS;
  const nonce = ((await getNonce(nodeUri, consumerAddress)) + 1).toString();
  const { issuerPeerId: verifiedIssuer, status } = await getVerifiedNodeStatus(nodeUri);
  if (issuerPeerId && issuerPeerId !== verifiedIssuer) {
    throw new Error('The verified node peerId does not match the targeted node; refusing to sign a token.');
  }
  const { body, message } = prepareAuthTokenRequest({
    consumerAddress,
    nonce,
    issuerPeerId: verifiedIssuer,
    options: { validUntil: expiry },
    maxTokenLifetime: status?.authTokenPolicy?.maxTokenLifetime,
  });
  const signature = await signMessage(message);
  const response = await sendNodeCommand(nodeUri, {
    command: PROTOCOL_COMMANDS.CREATE_AUTH_TOKEN,
    ...body,
    signature,
  });
  if (!response?.token) {
    throw new Error(response?.error ?? 'The node did not return an auth token');
  }
  return { token: response.token, validUntil: expiry };
}

export async function revokeAuthToken({
  consumerAddress,
  nodeUri,
  signMessage,
  token,
}: {
  consumerAddress: string;
  nodeUri: NodeUri;
  signMessage: SignMessageFn;
  token: string;
}): Promise<{ success: boolean }> {
  // Mirrors ocean.js invalidateAuthToken, which needs an ethers Signer the smart-account path cannot provide.
  const { issuerPeerId } = await getVerifiedNodeStatus(nodeUri);
  const { incrementedNonce, signature } = await signNodeCommand({
    command: PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
    consumerAddress,
    issuerPeerId,
    nodeUri,
    signMessage,
  });
  return sendNodeCommand(nodeUri, {
    command: PROTOCOL_COMMANDS.INVALIDATE_AUTH_TOKEN,
    address: consumerAddress,
    nonce: incrementedNonce.toString(),
    signature,
    token,
  });
}

export async function initializeCompute(
  nodeUri: NodeUri,
  assets: any[],
  algorithm: any,
  computeEnv: string,
  token: string,
  validUntil: number,
  consumerAddress: string,
  resources: { id: string; amount: number }[],
  chainId: number
) {
  return ProviderInstance.initializeCompute(
    assets,
    algorithm,
    computeEnv,
    token,
    validUntil,
    normalizeNodeUri(nodeUri),
    consumerAddress,
    resources,
    chainId
  );
}

// Resolve a published dataset DDO by DID (P2P GET_DDO). Used to turn a dataset DID into the
// { documentId, serviceId } pair that computeStart expects.
export async function resolveDdo(nodeUri: NodeUri, did: string) {
  return ProviderInstance.resolveDdo(normalizeNodeUri(nodeUri), did);
}

// Start a paid compute job. signerOrAuthToken accepts the consumer's auth token string.
export async function startCompute({
  algorithm,
  authToken,
  chainId,
  computeEnv,
  datasets,
  maxJobDuration,
  metadata,
  nodeUri,
  outputBucketId,
  resources,
  subsidyProviders,
  token,
}: {
  algorithm: ComputeAlgorithm;
  authToken: string;
  chainId: number;
  computeEnv: string;
  datasets: ComputeAsset[];
  maxJobDuration: number;
  metadata?: ComputeJobMetadata;
  nodeUri: NodeUri;
  outputBucketId?: string;
  resources: ComputeResourceRequest[];
  subsidyProviders?: string[];
  token: string;
}): Promise<ComputeJob | ComputeJob[]> {
  return ProviderInstance.computeStart(
    normalizeNodeUri(nodeUri),
    authToken,
    computeEnv,
    datasets,
    algorithm,
    maxJobDuration,
    token,
    resources,
    chainId,
    metadata,
    undefined, // additionalViewers
    undefined, // output
    undefined, // policyServer
    undefined, // signal
    undefined, // queueMaxWaitTime
    undefined, // dockerRegistryAuth
    outputBucketId,
    subsidyProviders
  );
}

// Start a free compute job.
export async function startFreeCompute({
  algorithm,
  authToken,
  computeEnv,
  datasets,
  metadata,
  nodeUri,
  outputBucketId,
  resources,
}: {
  algorithm: ComputeAlgorithm;
  authToken: string;
  computeEnv: string;
  datasets: ComputeAsset[];
  metadata?: ComputeJobMetadata;
  nodeUri: NodeUri;
  outputBucketId?: string;
  resources: ComputeResourceRequest[];
}): Promise<ComputeJob | ComputeJob[]> {
  return ProviderInstance.freeComputeStart(
    normalizeNodeUri(nodeUri),
    authToken,
    computeEnv,
    datasets,
    algorithm,
    resources,
    metadata,
    undefined, // additionalViewers
    undefined, // output
    undefined, // policyServer
    undefined, // signal
    undefined, // queueMaxWaitTime
    undefined, // dockerRegistryAuth
    outputBucketId
  );
}

/**
 * Fetch a node's public service templates (the long-running services it advertises — image, launch
 * command, resource requirements). `chainId` scopes templates to a chain. Used to seed the
 * quick-start packages on the default-models page: each listed node's templates become packages.
 */
export async function getServiceTemplates(
  nodeUri: NodeUri,
  chainId?: number,
  signal?: AbortSignal
): Promise<ServiceTemplatePublic[]> {
  return ProviderInstance.getServiceTemplates(normalizeNodeUri(nodeUri), chainId, signal);
}

// --- Service on Demand (long-lived containers, e.g. vLLM inference) ---

/**
 * Start a service-on-demand container on the node. `params.userData` is passed plaintext —
 * ocean.js ECIES-encrypts it to the node public key before sending. The node responds
 * immediately with a job in `Starting` state (no endpoints yet); poll getServiceStatus until
 * it reaches `Running` to read `endpoints`. `signerOrAuthToken` is a JWT auth token string
 * (from createAuthToken), a Signer, or a pre-computed signature.
 */
export async function serviceStart(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  params: ServiceStartParams
): Promise<ServiceJob[]> {
  return ProviderInstance.serviceStart(normalizeNodeUri(nodeUri), signerOrAuthToken, params);
}

/**
 * Fetch the caller's service jobs. Pass a serviceId to scope to one service, or omit to list
 * all of the authenticated owner's services. Endpoints are only populated once a service is Running.
 */
export async function getServiceStatus(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId?: string,
  signal?: AbortSignal
): Promise<ServiceJob[]> {
  return ProviderInstance.getServiceStatus(normalizeNodeUri(nodeUri), signerOrAuthToken, serviceId, signal);
}

/**
 * List EVERY service running on the node, across all owners — not just the caller's own (that's
 * getServiceStatus). Authenticated but not owner-scoped: any consumer identity sees every owner's
 * services, so a node owner can view what's actually running on their hardware. By default the node
 * returns only services holding a resource reservation (running/restarting/stopping/paid-error);
 * pass `includeAllStatuses` to get every status. The listed shape strips launch internals
 * (`dockerCmd`, `dockerEntrypoint`, `dockerfile`, `additionalDockerFiles`).
 */
export async function getServices(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  filters?: ServiceListFilters,
  signal?: AbortSignal
): Promise<ServiceJobListed[]> {
  return ProviderInstance.getServices(normalizeNodeUri(nodeUri), signerOrAuthToken, filters, signal);
}

/**
 * List all compute jobs on the node (node-wide, every owner — not scoped to the caller). Optionally
 * bound to jobs created at/after `fromTimestamp` (Unix seconds). Unauthenticated. Used to show a
 * node owner what compute is running on their hardware.
 */
export async function getNodeJobs(
  nodeUri: NodeUri,
  fromTimestamp?: number,
  signal?: AbortSignal
): Promise<NodeComputeJob[]> {
  return ProviderInstance.getNodeJobs(normalizeNodeUri(nodeUri), fromTimestamp, signal);
}

/** Throws when the node can't be reached: over HTTP ocean.js resolves with nothing instead. */
export async function getNodeStatus(nodeUri: NodeUri, signal?: AbortSignal): Promise<NodeStatus> {
  const status = await ProviderInstance.getNodeStatus(normalizeNodeUri(nodeUri), signal);
  if (!status) {
    throw new Error('Node status unavailable');
  }
  return status;
}

/**
 * Fetch a running service's container logs, collected into a single string. `since` optionally
 * bounds the lower time (Unix seconds, or a relative duration like '30s'/'2h'). Returns '' when the
 * node has no log stream (e.g. logs route not implemented). Useful for diagnosing a container that
 * started then exited (vLLM crash, bad args).
 *
 * The node streams Docker logs with `follow: true` — the stream never ends on its own. We therefore
 * bound collection: resolve after `idleMs` with no new chunk (the container has flushed its output),
 * or after a hard `maxMs` cap, and abort the underlying stream so it doesn't leak.
 */
// The P2P transport yields byte data in assorted shapes (Uint8Array — possibly cross-realm so
// `instanceof` fails — ArrayBuffer, plain `number[]`, or a JSON `{type:'Buffer',data:[...]}`).
// Reduce each to raw bytes.
function serviceLogChunkToBytes(chunk: unknown): Uint8Array | null {
  if (chunk == null) {
    return null;
  }
  if (typeof chunk === 'string') {
    return new TextEncoder().encode(chunk);
  }
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  // Node Buffer serialized to JSON: { type: 'Buffer', data: [...] }.
  const data = (chunk as any).data;
  if (Array.isArray(data)) {
    return Uint8Array.from(data);
  }
  // Array-like of byte values (plain array, or a cross-realm typed array `instanceof` missed).
  if (typeof (chunk as any).length === 'number') {
    return Uint8Array.from(chunk as ArrayLike<number>);
  }
  return null;
}

// `serviceGetStreamableLogs` ships in the next @oceanprotocol/lib release; the pinned
// 9.0.0-next.1 doesn't type it yet. Cast to reach the method — callers guard the runtime case
// where the resolved lib doesn't implement it. Drop the cast once a release that includes it is
// pinned.
function serviceStreamableLogsProvider() {
  return ProviderInstance as unknown as {
    serviceGetStreamableLogs(
      nodeUri: OceanNode,
      signerOrAuthToken: SignerOrAuthTokenOrSignature,
      serviceId: string,
      since?: string,
      signal?: AbortSignal
    ): Promise<AsyncIterable<Uint8Array> | null | undefined>;
  };
}

/**
 * Live-tail a running service container's logs. The node streams Docker logs with `follow: true`,
 * so this generator yields raw byte chunks until the caller aborts via `signal` (or the stream ends
 * on its own when the container exits). The bytes are Docker-muxed — accumulate them and run
 * {@link demuxDockerLogs} over the full buffer to get text (headers can straddle chunk boundaries,
 * so per-chunk demux is unsafe).
 */
export async function* streamServiceLogs(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId: string,
  signal?: AbortSignal,
  since?: string
): AsyncGenerator<Uint8Array> {
  let stream;
  try {
    stream = await serviceStreamableLogsProvider().serviceGetStreamableLogs(
      normalizeNodeUri(nodeUri),
      signerOrAuthToken,
      serviceId,
      since,
      signal
    );
  } catch (error) {
    console.warn('serviceGetStreamableLogs failed:', error);
    return;
  }
  if (!stream) {
    return;
  }
  for await (const chunk of stream) {
    if (signal?.aborted) {
      return;
    }
    const bytes = serviceLogChunkToBytes(chunk);
    if (bytes && bytes.length > 0) {
      yield bytes;
    }
  }
}

/**
 * How a read of a service's log ended. Every case returns what arrived, but only 'eof' means the
 * node sent all of it: 'idle' and 'max' are how a read of a running service's never-ending log is
 * meant to stop, while 'error' (the transfer broke off) and 'aborted' (the caller cancelled) cut
 * one short.
 */
export type ServiceLogsReadEnd = 'eof' | 'idle' | 'max' | 'aborted' | 'error';

type ServiceLogsReadOptions = {
  idleMs?: number;
  maxMs?: number;
  /**
   * Lets a caller that goes away (e.g. unmounts) end the read now rather than after `maxMs`.
   * Resolves with whatever arrived so far.
   */
  signal?: AbortSignal;
  /**
   * Off by default, because the live panel would rather show an empty log than crash. A download
   * turns it on: it must tell "the node has no logs" from "the request failed", and withNodeAuth
   * can only re-mint the token on a 401 that reaches it.
   */
  throwOnError?: boolean;
};

/** For callers that only need the text. */
export async function getServiceLogs(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId: string,
  since?: string,
  options: ServiceLogsReadOptions = {}
): Promise<string> {
  return (await readServiceLogs(nodeUri, signerOrAuthToken, serviceId, since, options)).text;
}

/** Also says how the read ended, for a caller that must not treat a broken-off log as a whole one. */
export async function readServiceLogs(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId: string,
  since?: string,
  { idleMs = 1500, maxMs = 15000, signal, throwOnError = false }: ServiceLogsReadOptions = {}
): Promise<{ text: string; end: ServiceLogsReadEnd }> {
  const controller = new AbortController();
  // Forwarded into our own controller rather than handed down as is: that controller is the one the
  // dial, the stream and the drain below already listen to.
  const onExternalAbort = () => controller.abort();
  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  let stream;
  try {
    stream = await serviceStreamableLogsProvider().serviceGetStreamableLogs(
      normalizeNodeUri(nodeUri),
      signerOrAuthToken,
      serviceId,
      since,
      controller.signal
    );
  } catch (error) {
    signal?.removeEventListener('abort', onExternalAbort);
    if (throwOnError) {
      throw error;
    }
    // The P2P command can time out (e.g. an old node still streaming with follow:true, or no
    // response). Surface nothing rather than crashing the panel — the caller shows a friendly state.
    console.warn('serviceGetStreamableLogs failed:', error);
    return { text: '', end: 'error' };
  }
  if (!stream) {
    signal?.removeEventListener('abort', onExternalAbort);
    // Nothing to read (the HTTP provider's answer to a non-200), so nothing was cut short.
    return { text: '', end: 'eof' };
  }
  const toBytes = serviceLogChunkToBytes;

  const parts: Uint8Array[] = [];
  // Set by the first finish(); later calls (e.g. the stream erroring because finish aborted it) can't change it.
  let end: ServiceLogsReadEnd = 'eof';

  // Drain the (never-ending) follow stream until it goes idle or hits the hard cap, then abort it.
  // The idle timer only arms AFTER the first chunk — the initial P2P round-trip + node-side stream
  // setup can take several seconds, so starting the idle clock upfront would abort with nothing.
  await new Promise<void>((resolve) => {
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (reason: ServiceLogsReadEnd) => {
      if (settled) {
        return;
      }
      settled = true;
      end = reason;
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      controller.abort();
      resolve();
    };
    // Hard ceiling — always fires even if no chunk ever arrives (empty/hung stream).
    const maxTimer = setTimeout(() => finish('max'), maxMs);
    // Otherwise a cancelled read would still wait out the idle window or the ceiling.
    if (controller.signal.aborted) {
      finish('aborted');
    } else {
      controller.signal.addEventListener('abort', () => finish('aborted'), { once: true });
    }

    (async () => {
      try {
        for await (const chunk of stream) {
          if (settled) {
            break;
          }
          const bytes = toBytes(chunk);
          if (bytes && bytes.length > 0) {
            parts.push(bytes);
          }
          // Arm/reset the idle window only once output has started flowing.
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => finish('idle'), idleMs);
        }
        // Stream ended on its own (not following) — we have everything.
        finish('eof');
      } catch {
        // Our own abort lands here too, but finish() already ran for it; anything else broke the
        // transfer off. Either way, return whatever was collected.
        finish('error');
      }
    })();
  });
  signal?.removeEventListener('abort', onExternalAbort);

  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.length;
  }
  return { text: demuxDockerLogs(merged), end };
}

/**
 * Decode a Docker container-log byte stream to text. `docker logs` on a container without a TTY is
 * multiplexed: repeated 8-byte headers `[streamType, 0,0,0, size(uint32 BE)]` followed by `size`
 * payload bytes (streamType 1=stdout, 2=stderr). Strip the headers and concatenate the payloads.
 * Falls back to a plain UTF-8 decode when the data isn't muxed (no valid header at the cursor).
 */
export function demuxDockerLogs(bytes: Uint8Array): string {
  const decoder = new TextDecoder();
  let out = '';
  let i = 0;
  while (i + 8 <= bytes.length) {
    const streamType = bytes[i];
    // A valid header has streamType 0-2 and bytes[i+1..3] === 0; otherwise it's not muxed.
    if (streamType > 2 || bytes[i + 1] !== 0 || bytes[i + 2] !== 0 || bytes[i + 3] !== 0) {
      return decoder.decode(bytes);
    }
    const size = (bytes[i + 4] << 24) | (bytes[i + 5] << 16) | (bytes[i + 6] << 8) | bytes[i + 7];
    const start = i + 8;
    const end = Math.min(start + size, bytes.length);
    out += decoder.decode(bytes.subarray(start, end), { stream: true });
    i = end;
  }
  out += decoder.decode();
  // Nothing consumed as frames → not muxed; decode raw.
  return out || decoder.decode(bytes);
}

/**
 * Open a download stream for a service's /data/outputs zip (services without an output bucket).
 * `index` is one of the job's `outputArchives` — resumable from `offset` — or `'live'` for a zip of
 * the running container, built as it's read (no known size, not resumable). Resolves once the node
 * accepts the request, so a refusal (401/404/409) throws here rather than mid-drain.
 */
export async function streamServiceResult({
  authToken,
  index,
  nodeUri,
  offset = 0,
  serviceId,
  signal,
}: {
  authToken: string;
  index: number | 'live';
  nodeUri: NodeUri;
  offset?: number;
  serviceId: string;
  signal?: AbortSignal;
}): Promise<AsyncIterable<Uint8Array>> {
  return ProviderInstance.serviceGetResult(normalizeNodeUri(nodeUri), authToken, serviceId, index, offset, signal);
}

/**
 * Extend a running service's lifetime by `additionalDuration` seconds. The node charges the extra
 * runtime against the same escrow flow as the initial start and records it in `extendPayments`.
 */
export async function serviceExtend(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId: string,
  additionalDuration: number,
  payment: ServicePayment,
  subsidyProviders?: string[]
): Promise<ServiceJob[]> {
  return ProviderInstance.serviceExtend(
    normalizeNodeUri(nodeUri),
    signerOrAuthToken,
    serviceId,
    additionalDuration,
    payment,
    undefined, // signal
    subsidyProviders
  );
}

/**
 * Restart a running service's container, keeping the SAME serviceId, payment, resources, host port(s)
 * and expiry (elapsed/paid runtime is preserved — the node never touches `expiresAt`; see ocean-node
 * `restartService`). This is what an Edit-with-relaunch wants: swap the model/launch command in place
 * instead of stop+start (which mints a new serviceId, port and resets the timer).
 *
 * `spec` is atomic, and ocean.js takes it as ONE object (its next arg is an AbortSignal — passing the
 * fields positionally lands `dockerCmd` in `signal` and blows up inside the transport with
 * "t.removeEventListener is not a function"):
 *   - omitted / no image-ish field → REUSE mode: the stored container spec is bounced unchanged.
 *   - any of image/tag/checksum/dockerfile/additionalDockerFiles → RESPEC mode: the container is
 *     rebuilt from `spec` alone, so `image` is mandatory (the node rejects a partial spec with
 *     'Restarting with new parameters requires "image"') and exactly one of tag/checksum/dockerfile
 *     applies.
 * `userData`/`dockerCmd`/`dockerEntrypoint` replace the stored value when supplied, reuse it when not.
 */
export async function serviceRestart(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId: string,
  spec?: ServiceRestartParams
): Promise<ServiceJob[]> {
  return ProviderInstance.serviceRestart(normalizeNodeUri(nodeUri), signerOrAuthToken, serviceId, spec);
}

/** Stop a running service. Resolves to the updated job(s) in `Stopped` state. */
export async function serviceStop(
  nodeUri: NodeUri,
  signerOrAuthToken: SignerOrAuthTokenOrSignature,
  serviceId: string
): Promise<ServiceJob[]> {
  return ProviderInstance.serviceStop(normalizeNodeUri(nodeUri), signerOrAuthToken, serviceId);
}

// --- Admin commands (keep fetchConfig/pushConfig -- custom signing with expiry) ---

export async function getNodeLogs({
  consumerAddress,
  nodeUri,
  params,
  signMessage,
}: {
  consumerAddress: string;
  nodeUri: NodeUri;
  params: NodeLogsParams;
  signMessage: SignMessageFn;
}) {
  const { incrementedNonce, signature } = await signNodeCommand({
    command: PROTOCOL_COMMANDS.GET_LOGS,
    consumerAddress,
    nodeUri,
    signMessage,
  });
  return ProviderInstance.downloadNodeLogs(
    normalizeNodeUri(nodeUri),
    { consumerAddress, nonce: incrementedNonce.toString(), signature },
    params.startTime ?? '',
    params.endTime ?? '',
    params.maxLogs,
    params.moduleName,
    params.level,
    params.page
  );
}

export async function fetchNodeConfig({
  consumerAddress,
  expiryTimestamp,
  nodeUri,
  signMessage,
}: {
  consumerAddress: string;
  expiryTimestamp: number;
  nodeUri: NodeUri;
  signMessage: SignMessageFn;
}) {
  const { incrementedNonce, signature } = await signNodeCommand({
    command: PROTOCOL_COMMANDS.FETCH_CONFIG,
    consumerAddress,
    nodeUri,
    signMessage,
  });
  return sendNodeCommand(nodeUri, {
    command: PROTOCOL_COMMANDS.FETCH_CONFIG,
    address: consumerAddress,
    expiryTimestamp,
    nonce: incrementedNonce,
    signature,
  });
}

export async function pushNodeConfig({
  config,
  consumerAddress,
  expiryTimestamp,
  nodeUri,
  signMessage,
}: {
  consumerAddress: string;
  config: Record<string, any>;
  expiryTimestamp: number;
  nodeUri: NodeUri;
  signMessage: SignMessageFn;
}) {
  const { incrementedNonce, signature } = await signNodeCommand({
    command: PROTOCOL_COMMANDS.PUSH_CONFIG,
    consumerAddress,
    nodeUri,
    signMessage,
  });
  return sendNodeCommand(nodeUri, {
    command: PROTOCOL_COMMANDS.PUSH_CONFIG,
    address: consumerAddress,
    config,
    expiryTimestamp,
    nonce: incrementedNonce,
    signature,
  });
}

/**
 * Withdraw collected fees from a node to `destinationAddress`. `amount` is in whole token units,
 * which only ocean-node >= 5.0.0 parses with the token's own decimals.
 */
export async function collectNodeFees({
  amount,
  chainId,
  consumerAddress,
  destinationAddress,
  nodeUri,
  signMessage,
  tokenAddress,
}: {
  amount: string;
  chainId: number;
  consumerAddress: string;
  destinationAddress: string;
  nodeUri: NodeUri;
  signMessage: SignMessageFn;
  tokenAddress: string;
}): Promise<{ tx: string; message: string }> {
  const { incrementedNonce, signature } = await signNodeCommand({
    command: PROTOCOL_COMMANDS.COLLECT_FEES,
    consumerAddress,
    nodeUri,
    signMessage,
  });
  const response = await sendNodeCommand(nodeUri, {
    command: PROTOCOL_COMMANDS.COLLECT_FEES,
    address: consumerAddress,
    chainId,
    destinationAddress,
    nonce: incrementedNonce.toString(),
    signature,
    tokenAddress,
    tokenAmount: amount,
  });
  if (!response?.tx) {
    throw new Error(response?.error ?? 'Withdraw failed');
  }
  return response;
}

export async function getPeerMultiaddr(peerId: string): Promise<string> {
  return ProviderInstance.getMultiaddrFromPeerId(peerId);
}

/**
 * Whether a node honours bucket access lists. ocean-node reports it as
 * `persistentStorage.allowBucketSharing` on its status; while it is off (the node default), only a
 * bucket's owner can use the bucket and the node refuses to create one with an access list.
 *
 * - `allowed` — sharing is on, or the node predates the toggle (older nodes always honoured access lists).
 * - `disabled` — the node explicitly turned sharing off.
 * - `unavailable` — the node reports no persistent storage at all.
 */
export type BucketSharing = 'allowed' | 'disabled' | 'unavailable';

export async function getNodeBucketSharing(nodeUri: NodeUri, signal?: AbortSignal): Promise<BucketSharing> {
  const status = await ProviderInstance.getNodeStatus(normalizeNodeUri(nodeUri), signal);
  const storage = status?.persistentStorage;
  if (!storage) {
    return 'unavailable';
  }
  return storage.allowBucketSharing === false ? 'disabled' : 'allowed';
}

export async function getNodeBuckets({
  authToken,
  nodeUri,
  ownerAddress,
}: {
  authToken: string;
  nodeUri: NodeUri;
  ownerAddress: string;
}): Promise<PersistentStorageBucket[]> {
  return ProviderInstance.getPersistentStorageBuckets(normalizeNodeUri(nodeUri), authToken, ownerAddress);
}

export async function createNodeBucket({
  accessLists,
  authToken,
  label,
  nodeUri,
}: {
  accessLists: PersistentStorageAccessList[];
  authToken: string;
  label?: string;
  nodeUri: NodeUri;
}): Promise<{
  bucketId: string;
  owner: string;
  accessList: PersistentStorageAccessList[];
  label?: string | null;
}> {
  return ProviderInstance.createPersistentStorageBucket(normalizeNodeUri(nodeUri), authToken, { accessLists, label });
}

export async function renameNodeBucket({
  authToken,
  bucketId,
  label,
  nodeUri,
}: {
  authToken: string;
  bucketId: string;
  label: string | null;
  nodeUri: NodeUri;
}): Promise<{ bucketId: string; label: string | null }> {
  return ProviderInstance.updatePersistentStorageBucket(normalizeNodeUri(nodeUri), authToken, bucketId, label);
}

export async function listBucketFiles({
  authToken,
  bucketId,
  nodeUri,
}: {
  authToken: string;
  bucketId: string;
  nodeUri: NodeUri;
}): Promise<PersistentStorageFileEntry[]> {
  return ProviderInstance.listPersistentStorageFiles(normalizeNodeUri(nodeUri), authToken, bucketId);
}

async function* fileToAsyncIterable(file: File): AsyncIterable<Uint8Array> {
  const reader = file.stream().getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function uploadBucketFile({
  authToken,
  bucketId,
  file,
  nodeUri,
}: {
  authToken: string;
  bucketId: string;
  file: File;
  nodeUri: NodeUri;
}): Promise<PersistentStorageFileEntry> {
  return ProviderInstance.uploadPersistentStorageFile(
    normalizeNodeUri(nodeUri),
    authToken,
    bucketId,
    file.name,
    fileToAsyncIterable(file)
  );
}

export async function deleteBucketFile({
  authToken,
  bucketId,
  fileName,
  nodeUri,
}: {
  authToken: string;
  bucketId: string;
  fileName: string;
  nodeUri: NodeUri;
}): Promise<PersistentStorageDeleteFileResponse> {
  return ProviderInstance.deletePersistentStorageFile(normalizeNodeUri(nodeUri), authToken, bucketId, fileName);
}

/**
 * Open a download stream for a file stored in a bucket. Resolves once the node has accepted the
 * request (so an auth/not-found failure throws here, not mid-drain); the returned iterable yields the
 * file bytes. `offset` resumes a partial download.
 */
export async function downloadBucketFile({
  authToken,
  bucketId,
  fileName,
  nodeUri,
  offset = 0,
  signal,
}: {
  authToken: string;
  bucketId: string;
  fileName: string;
  nodeUri: NodeUri;
  offset?: number;
  signal?: AbortSignal;
}): Promise<AsyncIterable<Uint8Array>> {
  return ProviderInstance.downloadPersistentStorageFile(
    normalizeNodeUri(nodeUri),
    authToken,
    bucketId,
    fileName,
    offset,
    signal
  );
}
