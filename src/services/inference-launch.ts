import { GpuRequest, GpuSelection, ResourceSizing } from '@/components/hooks/use-inference-allocation';
import { CHAIN_ID } from '@/constants/chains';
import { USDC } from '@/constants/tokens';
import { SelectedInferenceEnv } from '@/context/inference-context';
import { isValidServicePassword, SERVICE_PASSWORD_ENV, SERVICE_PASSWORD_RULE } from '@/lib/service-password';
import { buildModelDefaults } from '@/services/huggingface-service';
import { withSecureTls } from '@/services/secure-tls';
import { buildServiceMetadata, ServiceAppType } from '@/services/service-metadata';
import { VLLM_GATE_ENTRYPOINT } from '@/services/vllm-gate';
import { ComputeResource } from '@/types/environments';
import { CustomParam, HuggingFaceModel, InferenceEngine, ModelParameters } from '@/types/huggingface';
import {
  GpuDemand,
  gpuFeesOf,
  gpuGroupKey,
  GpuPlan,
  gpuPriceOf,
  gpuResourcesOf,
  planGpuCount,
  sameGpuPrice,
  validatePlanFor,
} from '@/utils/env-resources';
import { formatTokenAmount } from '@/utils/formatters';
import {
  assertHostPorts,
  buildPortsRequest,
  getHostPortRange,
  HostPortInputs,
  selectHostPortInputs,
} from '@/utils/host-ports';
import { ComputeResourceRequest, grantableAmount, ServiceRestartParams, ServiceStartParams } from '@oceanprotocol/lib';

/**
 * The container image + port for the "any Hugging Face model on vLLM" service. Mirrors
 * ocean-node's `docs/serviceTemplates/vllm-hf-model.json`: the OpenAI-compatible vLLM server
 * serving a single HF model, listening on port 8000.
 */
export const VLLM_IMAGE = 'vllm/vllm-openai';
export const VLLM_TAG = process.env.NEXT_PUBLIC_VLLM_TAG ?? 'v0.28.0';

/**
 * NCCL's own log level, sent as container env. INFO by default, and deliberately so: a multi-GPU
 * launch that cannot build its communicator dies inside a paid window with one generic line
 * ("unhandled cuda error"), and WARN prints nothing that says which transport failed. At INFO, NCCL
 * echoes every NCCL_* variable it actually read — which is also the only way to tell a bad launch
 * flag apart from an env that never reached the container — plus the topology and transport it
 * chose. Lower it with NEXT_PUBLIC_NCCL_DEBUG=WARN once multi-GPU launches are boring.
 */
export const NCCL_DEBUG_LEVEL = process.env.NEXT_PUBLIC_NCCL_DEBUG ?? 'INFO';
export const VLLM_PORT = 8000;

/**
 * The container image + port for the llama.cpp service. Mirrors ocean-node's
 * `docs/serviceTemplates/llamacpp-phi4-cpu.json`: the OpenAI-compatible llama.cpp server serving a
 * GGUF quantization off the Hub, listening on port 8080. CPU-capable (vLLM's image is CUDA-only).
 *
 * llama.cpp publishes the CPU and CUDA builds under DIFFERENT tags — `:server` has no CUDA backend
 * compiled in, so `-ngl` on it is silently ignored ("no usable GPU found") and the model runs on CPU
 * even when the container holds GPUs. engineRuntime() picks the tag from the requested GPU layers.
 *
 * NEXT_PUBLIC_LLAMACPP_IMAGE repoints all of it at a custom build — needed for architectures the
 * upstream release doesn't carry yet (a GGUF whose arch is unknown to the binary fails to load with
 * `unknown model architecture: '<arch>'`). Set the tag vars to match your build's tags.
 */
export const LLAMACPP_IMAGE = process.env.NEXT_PUBLIC_LLAMACPP_IMAGE ?? 'ghcr.io/ggml-org/llama.cpp';
export const LLAMACPP_TAG = process.env.NEXT_PUBLIC_LLAMACPP_TAG ?? 'server';
export const LLAMACPP_TAG_CUDA = process.env.NEXT_PUBLIC_LLAMACPP_TAG_CUDA ?? 'server-cuda';
export const LLAMACPP_PORT = 8080;

/** Per-engine container image/tag/port. The launch command differs too — see buildEngineCommand. */
export const ENGINE_RUNTIME: Record<InferenceEngine, { image: string; tag: string; port: number }> = {
  vllm: { image: VLLM_IMAGE, tag: VLLM_TAG, port: VLLM_PORT },
  llamacpp: { image: LLAMACPP_IMAGE, tag: LLAMACPP_TAG, port: LLAMACPP_PORT },
};

/** True when llama.cpp is asked to offload to the GPU: N > 0 layers, or -1 = "all layers". */
function wantsGpuOffload(params: ModelParameters): boolean {
  return params.engine === 'llamacpp' && Number.isFinite(params.gpuLayers) && params.gpuLayers !== 0;
}

/**
 * The image/tag/port to launch a model with. llama.cpp GPU offload selects its CUDA image; vLLM uses
 * the tag resolved by the configuration flow, then the configured stable fallback.
 */
export function engineRuntime(params: ModelParameters): { image: string; tag: string; port: number } {
  const runtime = ENGINE_RUNTIME[params.engine];
  if (wantsGpuOffload(params)) {
    return { ...runtime, tag: LLAMACPP_TAG_CUDA };
  }
  if (params.engine === 'vllm') {
    return { ...runtime, tag: params.vllmTag || runtime.tag };
  }
  return runtime;
}

/** The container port an engine's OpenAI-compatible server listens on (for endpoint lookup on manage). */
export function enginePort(engine: InferenceEngine): number {
  return ENGINE_RUNTIME[engine].port;
}

/** Whole CPU/RAM/disk allocation for the service (from useInferenceAllocation). */
export type Allocation = {
  cpu: number;
  ram: number;
  disk: number;
};

/**
 * Normalize a node's multiaddrs (or bare peer id) into the nodeUri ocean.js commands expect.
 *
 * A node advertises many addrs — bare `/tcp` (no WebSocket), `/dns4/.../tcp`, `/ws`, `/wss`,
 * `libp2p.direct` relay. The browser libp2p transport can only dial WebSocket addrs; handing it the
 * bare-TCP ones makes every dial fail (the "WebSocket connection … failed" console spam) and the
 * command hangs. Keep only `ws`/`wss` addrs, and put the `libp2p.direct` secure-relay addrs first —
 * those traverse NAT reliably from a browser (same addr shape as the hardcoded default node).
 */
export function toNodeUri(nodeInfo: { multiaddrs?: string[]; id: string }): string[] | string {
  const dialable = (nodeInfo.multiaddrs ?? []).filter((a) => a.includes('/ws') || a.includes('/wss'));
  const ranked = [...dialable].sort((a, b) => {
    const score = (addr: string) => (addr.includes('libp2p.direct') ? 0 : 1);
    return score(a) - score(b);
  });
  const addrs = ranked.map((a) => (a.includes('/p2p/') ? a : `${a}/p2p/${nodeInfo.id}`));
  return addrs.length > 0 ? addrs : nodeInfo.id;
}

/**
 * Turn vLLM launch parameters into the server command (Docker CMD, exec-form). Every arg is a
 * separate array element (exec form — no shell). `--max-model-len` / `--gpu-memory-utilization` are
 * only emitted when they hold a valid value: a NaN/0/empty value stringifies to a garbage flag
 * (`--max-model-len NaN`) that makes vLLM exit 1 at startup, so we drop it and let vLLM derive the
 * default from the model config instead.
 */
function buildVllmCommand(model: HuggingFaceModel, params: Extract<ModelParameters, { engine: 'vllm' }>): string[] {
  const cmd = ['--model', model.id, '--host', '0.0.0.0', '--port', String(VLLM_PORT)];

  if (params.maxContext != null && Number.isFinite(params.maxContext) && params.maxContext > 0) {
    cmd.push('--max-model-len', String(Math.floor(params.maxContext)));
  }
  if (Number.isFinite(params.gpuMemoryUtilization) && params.gpuMemoryUtilization > 0) {
    cmd.push('--gpu-memory-utilization', String(params.gpuMemoryUtilization));
  }
  // Only emitted for a genuine multi-GPU shard — vLLM's default is 1, and passing it explicitly adds
  // nothing. Guarded like the numeric flags above so a NaN can't produce `--tensor-parallel-size NaN`.
  if (
    params.tensorParallelSize != null &&
    Number.isFinite(params.tensorParallelSize) &&
    params.tensorParallelSize > 1
  ) {
    cmd.push('--tensor-parallel-size', String(Math.floor(params.tensorParallelSize)));
  }

  if (params.servedModelName) {
    cmd.push('--served-model-name', params.servedModelName);
  }
  if (params.dtype !== 'auto') {
    cmd.push('--dtype', params.dtype);
  }
  if (params.quantization !== 'none') {
    cmd.push('--quantization', params.quantization);
  }
  if (params.kvCacheDtype !== 'auto') {
    cmd.push('--kv-cache-dtype', params.kvCacheDtype);
  }
  if (params.revision) {
    cmd.push('--revision', params.revision);
  }
  if (params.trustRemoteCode) {
    cmd.push('--trust-remote-code');
  }
  if (params.enforceEager) {
    cmd.push('--enforce-eager');
  }
  if (params.toolCalling && params.toolCallParser) {
    cmd.push('--enable-auto-tool-choice', '--tool-call-parser', params.toolCallParser);
  }

  return cmd;
}

/**
 * Turn llama.cpp launch parameters into the server command (Docker CMD, exec-form). llama.cpp pulls
 * a GGUF from the Hub via `-hf <repo>:<quant>`, so the served model is the repo+quant, not the HF
 * model id. `-c` / `-ngl` are only emitted when valid so a NaN can't crash the server at startup.
 */
function buildLlamaCppCommand(params: Extract<ModelParameters, { engine: 'llamacpp' }>): string[] {
  // `-hf repo:quant` — the quant tag is appended only when set (bare repo lets llama.cpp pick).
  const hfRef = params.ggufQuant ? `${params.ggufRepo}:${params.ggufQuant}` : params.ggufRepo;
  const cmd = ['-hf', hfRef, '--host', '0.0.0.0', '--port', String(LLAMACPP_PORT)];

  if (params.contextLength != null && Number.isFinite(params.contextLength) && params.contextLength > 0) {
    cmd.push('-c', String(Math.floor(params.contextLength)));
  }
  // -1 is llama.cpp's "use the default", which offloads every layer it can fit; 0 means pure CPU and
  // is the flag's own default, so it's left off the command.
  if (Number.isFinite(params.gpuLayers) && params.gpuLayers !== 0) {
    cmd.push('-ngl', String(Math.trunc(params.gpuLayers)));
  }
  if (params.servedModelName) {
    cmd.push('--alias', params.servedModelName);
  }
  if (params.jinja) {
    cmd.push('--jinja');
  }
  // Flash attention is left to llama.cpp's own auto-detection (the server default) — not exposed.

  return cmd;
}

/**
 * Normalize a custom-param key into a CLI flag: `tensor-parallel-size` → `--tensor-parallel-size`.
 * Keys already written with their dashes (`--dtype`, `-tp`) are kept verbatim, so both styles work.
 */
function toFlag(key: string): string {
  return key.startsWith('-') ? key : `--${key}`;
}

/**
 * The user's custom key/value params, as extra CLI args for the launch command. Emitted verbatim as
 * `--<key> <value>` — no type coercion — with a bare `--<key>` when the value is empty (store_true
 * style flags). Keys are trimmed (an untrimmed key would produce a `-- dtype`-ish broken flag), empty
 * ones skipped.
 *
 * Appended LAST so a custom param naming a flag the form also emits wins: both vLLM's and llama.cpp's
 * argparse keep the last occurrence of a repeated flag.
 */
function buildCustomArgs(params: ModelParameters): string[] {
  const args: string[] = [];
  for (const { key, value } of params.customParams) {
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      continue;
    }
    args.push(toFlag(trimmedKey));
    const trimmedValue = value.trim();
    if (trimmedValue) {
      args.push(trimmedValue);
    }
  }
  return args;
}

/** Build the launch command for whichever engine the params carry. Dispatches on `params.engine`. */
export function buildEngineCommand(model: HuggingFaceModel, params: ModelParameters): string[] {
  const cmd = params.engine === 'llamacpp' ? buildLlamaCppCommand(params) : buildVllmCommand(model, params);
  return [...cmd, ...buildCustomArgs(params)];
}

/** Detect the engine a running service uses from its dockerCmd: `-hf` is llama.cpp, else vLLM. */
export function detectEngine(cmd: string[]): InferenceEngine {
  return cmd.includes('-hf') ? 'llamacpp' : 'vllm';
}

/**
 * The model a launch command serves, or null when it names none — the cheap read of what
 * parseEngineCommand recovers in full, for callers that only need the id (a table cell, the
 * "is this a model service at all?" question).
 *
 * BOTH engines: vLLM takes `--model <hf id>`, llama.cpp `-hf <repo>[:<quant>]` (the quant is dropped —
 * the repo is the model). Reading only `--model` makes every llama.cpp service look modelless, which
 * is how one ends up image-matched to the llamacpp template and displayed as the app instead of the
 * model it serves.
 */
export function modelIdFromCommand(cmd: string[] | undefined): string | null {
  if (!cmd || cmd.length === 0) {
    return null;
  }
  const valueOf = (flag: string): string | null => {
    const idx = cmd.indexOf(flag);
    return idx >= 0 && idx + 1 < cmd.length ? cmd[idx + 1] : null;
  };
  if (detectEngine(cmd) === 'llamacpp') {
    // `-hf repo:quant` — the served model is the GGUF repo (llama.cpp has no raw-weights id).
    const hfRef = valueOf('-hf');
    return hfRef ? hfRef.split(':')[0] || null : null;
  }
  return valueOf('--model');
}

/**
 * The flags each engine's own builder emits. Anything else in a command came from a custom param —
 * that's how parseCustomArgs tells them apart. `valued` flags consume the next token, `boolean` ones
 * stand alone.
 */
const KNOWN_FLAGS: Record<InferenceEngine, { valued: string[]; boolean: string[] }> = {
  vllm: {
    valued: [
      '--model',
      '--host',
      '--port',
      '--max-model-len',
      '--gpu-memory-utilization',
      '--tensor-parallel-size',
      '--served-model-name',
      '--dtype',
      '--quantization',
      '--kv-cache-dtype',
      '--revision',
      '--tool-call-parser',
    ],
    boolean: ['--trust-remote-code', '--enforce-eager', '--enable-auto-tool-choice'],
  },
  llamacpp: {
    valued: ['-hf', '--host', '--port', '-c', '-ngl', '--alias'],
    boolean: ['--jinja'],
  },
};

/**
 * Recover the custom params from a command: every flag the engine's builder doesn't emit itself,
 * paired with the token after it (bare flags come back with an empty value). Keys keep the `--`
 * prefix they're re-emitted with, so a parse → relaunch round-trip reproduces the same command.
 *
 * A REPEATED known flag is a custom param too: buildCustomArgs appends custom params after the
 * builder's flags precisely so a custom param can override one (argparse keeps the last occurrence),
 * and only the first occurrence of each known flag came from the builder. Dropping the repeat here
 * would push the override into the typed form field — which can't hold a value outside its union
 * (`--dtype` etc.) — and the next relaunch would emit something else. Tracked per flag so the
 * override survives as what it is.
 *
 * A value starting with `-` is read as the next flag rather than a value, so a genuinely negative
 * numeric value (`--seed -1`) comes back as two bare params. Rare enough to accept over guessing.
 */
function parseCustomArgs(cmd: string[], engine: InferenceEngine): CustomParam[] {
  const known = KNOWN_FLAGS[engine];
  const custom: CustomParam[] = [];
  const seenKnown = new Set<string>();
  for (let i = 0; i < cmd.length; i++) {
    const token = cmd[i];
    if (!token.startsWith('-')) {
      continue;
    }
    const isKnown = known.valued.includes(token) || known.boolean.includes(token);
    // First occurrence of a known flag is the builder's own — not a custom param.
    if (isKnown && !seenKnown.has(token)) {
      seenKnown.add(token);
      if (known.valued.includes(token)) {
        i++;
      }
      continue;
    }
    const next = cmd[i + 1];
    const value = next && !next.startsWith('-') ? next : '';
    if (value) {
      i++;
    }
    custom.push({ key: token, value });
  }
  return custom;
}

/**
 * Reverse of buildEngineCommand: recover the model id + launch params from a running service's
 * dockerCmd (the node returns the command, not the original ModelParameters). Used by the manage
 * page to rebuild the params for a service opened without them in the URL. The engine is detected
 * from the command shape; flags absent from the command fall back to buildModelDefaults' neutral
 * values; unrecognized flags come back as customParams so an Edit relaunch doesn't silently drop them.
 */
export function parseEngineCommand(
  cmd: string[],
  runningVllmTag?: string
): { modelId: string | null; params: ModelParameters } {
  // Read the value following a flag, or undefined when the flag is absent / has no value. FIRST
  // occurrence: buildCustomArgs appends custom params after the builder's own flags, so a repeated
  // known flag is a custom override — the first occurrence is the one the typed form field emitted.
  // parseCustomArgs recovers the repeat as a customParam, which is re-emitted last and wins again
  // (argparse keeps the last occurrence), so the override survives without being counted twice.
  const valueOf = (flag: string): string | undefined => {
    const idx = cmd.indexOf(flag);
    return idx >= 0 && idx + 1 < cmd.length ? cmd[idx + 1] : undefined;
  };
  const has = (flag: string): boolean => cmd.includes(flag);

  if (detectEngine(cmd) === 'llamacpp') {
    // `-hf repo:quant` — the model id we surface is the GGUF repo (llama.cpp has no raw-weights id).
    const hfRef = valueOf('-hf') ?? '';
    const [ggufRepo, ggufQuant] = hfRef.includes(':') ? hfRef.split(':') : [hfRef, ''];
    const defaults = buildModelDefaults(null, ggufRepo, 'llamacpp') as Extract<ModelParameters, { engine: 'llamacpp' }>;
    const contextRaw = Number(valueOf('-c'));
    const nglRaw = Number(valueOf('-ngl'));
    return {
      modelId: ggufRepo || null,
      params: {
        ...defaults,
        customParams: parseCustomArgs(cmd, 'llamacpp'),
        servedModelName: valueOf('--alias') || defaults.servedModelName,
        ggufRepo: ggufRepo || defaults.ggufRepo,
        ggufQuant: ggufQuant || defaults.ggufQuant,
        contextLength: Number.isFinite(contextRaw) && contextRaw > 0 ? contextRaw : null,
        // Absent flag → Number(undefined) = NaN → the default (0, CPU). -1 ("all layers") is a real
        // value and must survive the round-trip, so only non-finite falls back.
        gpuLayers: Number.isFinite(nglRaw) ? nglRaw : defaults.gpuLayers,
        jinja: has('--jinja'),
      },
    };
  }

  const modelId = valueOf('--model') ?? null;
  const defaults = buildModelDefaults(null, modelId ?? '', 'vllm') as Extract<ModelParameters, { engine: 'vllm' }>;

  const maxContextRaw = Number(valueOf('--max-model-len'));
  const gpuMemRaw = Number(valueOf('--gpu-memory-utilization'));
  const tensorParallelRaw = Number(valueOf('--tensor-parallel-size'));
  const dtype = valueOf('--dtype');
  const quantization = valueOf('--quantization');
  const kvCacheDtype = valueOf('--kv-cache-dtype');

  return {
    modelId,
    params: {
      ...defaults,
      vllmTag: runningVllmTag ?? defaults.vllmTag,
      customParams: parseCustomArgs(cmd, 'vllm'),
      servedModelName: valueOf('--served-model-name') || defaults.servedModelName,
      // Flag absent (or garbage) → null: the service launched without a pinned length, so vLLM
      // derived it. Keep that as null rather than inventing a number.
      maxContext: Number.isFinite(maxContextRaw) && maxContextRaw > 0 ? maxContextRaw : null,
      gpuMemoryUtilization: Number.isFinite(gpuMemRaw) && gpuMemRaw > 0 ? gpuMemRaw : defaults.gpuMemoryUtilization,
      // Flag absent → single GPU (vLLM's default), which we represent as null so it isn't re-emitted.
      tensorParallelSize: Number.isFinite(tensorParallelRaw) && tensorParallelRaw > 1 ? tensorParallelRaw : null,
      dtype: (dtype as typeof defaults.dtype) ?? defaults.dtype,
      quantization: (quantization as typeof defaults.quantization) ?? defaults.quantization,
      kvCacheDtype: (kvCacheDtype as typeof defaults.kvCacheDtype) ?? defaults.kvCacheDtype,
      revision: valueOf('--revision') ?? defaults.revision,
      trustRemoteCode: has('--trust-remote-code'),
      enforceEager: has('--enforce-eager'),
      toolCalling: has('--enable-auto-tool-choice'),
      toolCallParser: (valueOf('--tool-call-parser') as typeof defaults.toolCallParser) ?? defaults.toolCallParser,
    },
  };
}

/**
 * Container env vars, sent as plaintext userData (ocean.js ECIES-encrypts before transit).
 * HF_TOKEN unlocks gated/private repos — the user's custom key/value params are launch flags on the
 * command (see buildCustomArgs), not env vars.
 *
 * NCCL_NVLS_ENABLE=0 is always sent. NVLink SHARP wants multicast objects the driver exposes through
 * /dev/nvidia-caps, and a service container never gets them: ocean-node deliberately withholds
 * Devices from services (compute_engine_docker.ts, buildServiceResourceConstraints). NCCL on an
 * NVSwitch host tries NVLS first and reports the failure as
 *
 *     RuntimeError: NCCL error: unhandled cuda error
 *
 * from ncclCommInitRank on every rank at once, after the workers start and before any model memory
 * is touched — so a multi-GPU launch dies inside an already-paid window with a message that names
 * nothing actionable. Sent unconditionally rather than only above tensor-parallel-size 1: NCCL reads
 * it itself, a single-GPU or llama.cpp launch ignores it, and a launch path that grows a second card
 * later cannot forget it. Cost is a few percent on large all-reduces, and nothing at all on a host
 * without NVSwitch. Ordinary NVLink P2P and ring/tree collectives are unaffected — only the NVSwitch
 * multicast reduction offload is skipped.
 */
export function buildUserData(
  hfToken: string,
  engine: InferenceEngine,
  servicePassword: string
): Record<string, string> {
  // An empty LLAMA_API_KEY turns llama.cpp auth off. Never launch an open endpoint.
  if (!isValidServicePassword(servicePassword)) {
    throw new Error(SERVICE_PASSWORD_RULE);
  }
  return {
    NCCL_NVLS_ENABLE: '0',
    ...(hfToken ? { HF_TOKEN: hfToken } : {}),
    // vLLM: read by the gate middleware. llama.cpp: its built-in API key.
    [engine === 'llamacpp' ? 'LLAMA_API_KEY' : SERVICE_PASSWORD_ENV]: servicePassword,
  };
}

// Only vLLM needs the gate. A restart without `dockerEntrypoint` resets to the image default,
// which is how an Edit from vLLM to llama.cpp drops it.
function gateEntrypoint(engine: InferenceEngine): { dockerEntrypoint?: string[] } {
  return engine === 'vllm' ? { dockerEntrypoint: VLLM_GATE_ENTRYPOINT } : {};
}

/**
 * The image and launch command a model runs with. Shared by start, restart and the subsidy quote, so the quote is
 * checked against what is launched.
 */
export function inferenceContainerSpec(model: HuggingFaceModel, params: ModelParameters) {
  const runtime = engineRuntime(params);
  return {
    image: runtime.image,
    tag: runtime.tag,
    dockerCmd: buildEngineCommand(model, params),
    ...gateEntrypoint(params.engine),
  };
}

/**
 * Why a GPU selection can't be turned into a request against a freshly-read environment. Both are
 * recoverable by re-picking, but they are NOT the same thing to tell the user, and only the first is
 * about contention:
 *
 *  - `gpus_taken`   — the type is still advertised, fewer units of it are free than were picked.
 *                     Another tenant booked them between the read the selection was made against
 *                     and this one.
 *  - `gpus_missing` — the environment no longer advertises that GPU type at all. Nobody took it:
 *                     the node's own description for the device changed (an NVML failure renames it
 *                     — live nodes advertise descriptions like "Failed to initialize NVML: …"), or
 *                     the operator reconfigured the env. Blaming another tenant here sends the user
 *                     looking for capacity that will not come back on its own.
 */
export const GPUS_TAKEN = 'gpus_taken';
export const GPUS_MISSING = 'gpus_missing';
/**
 * The shared CPU/RAM/disk the allocation was sized against is no longer free — same contention as
 * `gpus_taken`, on the resources a GPU pick doesn't name. Reported from the same place and for the
 * same reason: the node would reject the serviceStart, and finding that out after the escrow deposit
 * tx costs the user gas for nothing.
 */
export const RESOURCES_TAKEN = 'resources_taken';

export type GpuSelectionErrorCode = typeof GPUS_TAKEN | typeof GPUS_MISSING | typeof RESOURCES_TAKEN;

function gpuSelectionError(code: GpuSelectionErrorCode, message: string): Error & { code: GpuSelectionErrorCode } {
  return Object.assign(new Error(message), { code });
}

/**
 * The reason a GPU selection failed, or null for any other error. Callers switch the wording on it;
 * `null` means the error isn't about the GPU pick and belongs to the generic failure path.
 */
export function gpuSelectionErrorCode(error: unknown): GpuSelectionErrorCode | null {
  const code = (error as { code?: string })?.code;
  return code === GPUS_TAKEN || code === GPUS_MISSING || code === RESOURCES_TAKEN ? code : null;
}

/**
 * User-facing wording for a failed GPU selection, or null when the error is something else (leave
 * those to the caller's generic handler). Shared so the picker and the payment step say the same
 * thing about the same condition — only the "when" differs, hence `since`.
 */
export function gpuSelectionMessage(error: unknown, since: string): string | null {
  const detail = error instanceof Error ? error.message : '';
  switch (gpuSelectionErrorCode(error)) {
    case GPUS_TAKEN:
      return `The GPUs you selected just got booked ${since}. ${detail}`;
    case GPUS_MISSING:
      // Not contention: this type is gone from the environment and won't free up. Move, don't wait.
      return `${detail} Pick another GPU type, or another environment.`;
    case RESOURCES_TAKEN:
      return `This environment ran short of capacity ${since}. ${detail}`;
    default:
      return null;
  }
}

/**
 * Expand the per-GPU-type unit selection into individual GPU resource-id requests. `gpuSelection`
 * is keyed by GPU description (as merged in useInferenceAllocation); each entry asks for N units.
 * Omit / empty selection means "use every free GPU unit" (whole-environment allocation).
 *
 * Units are counted the same way the allocation hook prices them: a resource id contributes
 * `grantableAmount(id)` (min(max, total − inUse)) UNITS, which may be >1 for a pooled id. We draw the
 * requested units from the free ids of a type, taking up to each id's free amount before moving to
 * the next id — so a single pooled id with 4 free units satisfies a 4-unit pick as `{id, amount:4}`,
 * matching what was priced/escrowed. Requesting per-id blindly (amount:1 each) would disagree with
 * the pricing whenever an id advertises more than one free unit.
 *
 * Throws if the selection can't be satisfied from the free pool — an unknown description, or more
 * units requested than are free for a type. Silently truncating would launch (and provision) FEWER
 * GPUs than the user selected and is paying escrow for; failing loudly surfaces the real shortfall
 * (e.g. a restored/booked pick whose units were taken by another tenant since) instead.
 */
/**
 * A launch must name a whole, non-negative count for EVERY GPU type of the environment. buildGpuRequests
 * reads a missing or empty selection as "every free GPU" (the hand-sized custom picker's legacy
 * default), which a planned launch must never fall into: a template asking for one card would book —
 * and pay for — all eight. Throws a GPUS_MISSING selection error so it surfaces before payment.
 */
export function assertCompleteGpuSelection(resources: ComputeResource[], gpuSelection?: GpuSelection): void {
  const keys = new Set(resources.filter((r) => isGpuId(r.id, r.type)).map((r) => gpuGroupKey(r)));
  if (keys.size === 0) {
    return;
  }
  const incomplete = Array.from(keys).some((key) => {
    const units = gpuSelection?.[key];
    return units === undefined || !Number.isInteger(units) || units < 0;
  });
  if (incomplete) {
    throw gpuSelectionError(GPUS_MISSING, 'Pick how many GPUs to use for every GPU type in this environment.');
  }
}

export function buildGpuRequests(resources: ComputeResource[], gpuSelection?: GpuSelection): ComputeResourceRequest[] {
  const gpus = resources.filter((r) => isGpuId(r.id, r.type));
  if (gpus.length === 0) {
    return [];
  }

  const freeGpus = gpus.filter((gpu) => grantableAmount(gpu) > 0);

  // No explicit selection → request every free GPU unit across all ids.
  if (!gpuSelection || Object.keys(gpuSelection).length === 0) {
    return freeGpus.map((gpu) => ({ id: gpu.id, amount: grantableAmount(gpu) }));
  }

  const requests: ComputeResourceRequest[] = [];
  for (const [key, units] of Object.entries(gpuSelection)) {
    if (units <= 0) {
      continue;
    }
    // Advertised at all (free or not) vs. free right now — the two tell different stories, so the
    // gone-entirely case is answered from the full GPU list, not just the free one.
    const advertised = gpus.some((gpu) => gpuGroupKey(gpu) === key);
    if (!advertised) {
      throw gpuSelectionError(GPUS_MISSING, `This environment no longer offers "${key}".`);
    }
    const ofType = freeGpus.filter((gpu) => gpuGroupKey(gpu) === key);
    const freeUnits = ofType.reduce((sum, gpu) => sum + grantableAmount(gpu), 0);
    if (freeUnits < units) {
      throw gpuSelectionError(
        GPUS_TAKEN,
        `Only ${freeUnits} × "${key}" free right now, ${units} selected. Reduce your selection to continue.`
      );
    }
    // Draw `units` from the free pool of this type, taking up to each id's free amount in turn.
    let remaining = units;
    for (const gpu of ofType) {
      if (remaining <= 0) {
        break;
      }
      const take = Math.min(remaining, grantableAmount(gpu));
      requests.push({ id: gpu.id, amount: take });
      remaining -= take;
    }
  }
  return requests;
}

/**
 * Check the priced CPU/RAM/disk amounts still fit what the environment has free.
 *
 * The allocation handed to a launch was sized against the env as it was read when the payment page
 * last rendered, but the ids are resolved from a freshly re-read env at click time. `buildGpuRequests`
 * already catches contention on the GPU units; nothing did for the shared resources, so a tenant
 * taking CPU/RAM/disk in between meant the node rejected the serviceStart AFTER the escrow deposit tx.
 *
 * Throws rather than shrinking the request, for the same reason buildGpuRequests does: a silently
 * reduced allocation provisions less than the user is being charged for.
 */
export function assertAllocationAvailable(resources: ComputeResource[], allocation: Allocation): void {
  const checks: [keyof Allocation, 'cpu' | 'ram' | 'disk', string][] = [
    ['cpu', 'cpu', 'CPU'],
    ['ram', 'ram', 'RAM'],
    ['disk', 'disk', 'disk'],
  ];
  for (const [key, type, label] of checks) {
    const wanted = allocation[key];
    if (!wanted || wanted <= 0) {
      continue;
    }
    const id = resourceId(resources, type);
    const resource = resources.find((r) => r.id === id);
    // Absent from the env: nothing to validate against, and buildInferenceStartParams still names the
    // id — leave that to the node, which is the authority on whether it knows the resource.
    if (!resource) {
      continue;
    }
    const free = grantableAmount(resource);
    if (free < wanted) {
      throw gpuSelectionError(
        RESOURCES_TAKEN,
        `Only ${free} ${label} free right now, ${wanted} needed. Reduce your selection or duration to continue.`
      );
    }
  }
}

/**
 * Why a fresh launch must NOT go ahead with its planned GPUs, or null when it may. Run on the env as
 * the node reports it right now, with the SAME ids that were quoted — never a re-resolution from counts:
 *  - no plan at all (a selection that never went through a picker);
 *  - the ocean.js validateGpuPlan rejects those ids for the demand at the planned width (gone, taken,
 *    another group, a pool no longer whole, the layout no longer fitting…);
 *  - the per-minute USDC price of those ids differs from the quote.
 * Each answer asks the user to pick again; nothing is swapped silently.
 */
export function launchPlanError({
  environment,
  plan,
  demand,
}: {
  environment: SelectedInferenceEnv['environment'];
  plan: GpuPlan | undefined;
  demand: GpuDemand;
}): string | null {
  if (!plan) {
    return 'This launch has no confirmed GPU selection. Go back to the environment step and pick the GPUs again.';
  }
  const count = planGpuCount(plan);
  if (count === 0 && gpuResourcesOf(environment).length === 0) {
    return demand.kind === 'vram'
      ? 'This environment has no GPU, and this launch needs one. Pick another environment.'
      : null;
  }
  const check = validatePlanFor({ environment, demand, plan, forcedGpuCount: count });
  if (check.ok === false) {
    return `The GPUs you picked can no longer be booked as quoted (${check.reason}). Go back and pick the environment again.`;
  }
  const now = gpuPriceOf(plan.requests, gpuFeesOf(environment));
  if (!sameGpuPrice(now, plan.gpuPrice)) {
    return `The price of the GPUs you picked changed (quoted ${formatTokenAmount(plan.gpuPrice, USDC.address)} per minute, now ${formatTokenAmount(now, USDC.address)}). Go back and pick the environment again to confirm the new price.`;
  }
  return null;
}

/** Look up the resource id for a base type (cpu/ram/disk), falling back to the type name. */
export function resourceId(resources: ComputeResource[], type: 'cpu' | 'ram' | 'disk'): string {
  return resources.find((r) => r.type === type || r.id === type)?.id ?? type;
}

/** Same GPU test buildGpuRequests uses, so parse and build agree on which ids are GPUs. */
function isGpuId(id: string, type?: string): boolean {
  return type === 'gpu' || id.toLowerCase().includes('gpu');
}

/** What a running service actually holds, in the shapes the flow already speaks. */
export type BookedServiceResources = {
  /** Per-GPU-type unit counts, keyed the way useInferenceAllocation merges types (by description). */
  gpuSelection: GpuSelection;
  /**
   * The booked GPU ids the env still advertises. Pricing must name these: the service's own units are
   * in use, so drawing ids from the env's free units would leave them out.
   */
  gpuRequests: GpuRequest[];
  /** Booked GPU ids the env no longer advertises. Their fee is unknown, so the booking cannot be priced. */
  unpricedGpuIds: string[];
  /** The booked CPU/RAM/disk as `exact` sizing — shown/priced verbatim, never re-clamped. */
  sizing: ResourceSizing;
};

/**
 * Reverse of the `resources` array buildInferenceStartParams sends: recover what a RUNNING service
 * booked from the node's own job record (`ServiceJob.resources`, `[{ id, amount }]`) — the
 * authoritative figures, as opposed to re-deriving a proportional slice that the service may not
 * match (and which a service opened from the services table has no `gpus`/`res` params to restore).
 *
 * Returns null when the job carries no usable resource record, so callers can fall back to whatever
 * the URL-hydrated selection holds.
 */
export function parseServiceResources(
  envResources: ComputeResource[],
  jobResources: { id?: string; amount?: number }[] | undefined
): BookedServiceResources | null {
  const booked = new Map<string, number>();
  (jobResources ?? []).forEach((entry) => {
    const amount = Number(entry?.amount);
    if (typeof entry?.id !== 'string' || !Number.isFinite(amount)) {
      return;
    }
    // Summed per id: the node may record a resource in more than one entry (as buildGpuRequests can
    // emit for a pooled id).
    booked.set(entry.id, (booked.get(entry.id) ?? 0) + amount);
  });
  if (booked.size === 0) {
    return null;
  }

  // The env's own id for the type, with the bare type name as a fallback — a record written against a
  // differently-named id than the env currently advertises still resolves.
  const amountOf = (type: 'cpu' | 'ram' | 'disk'): number =>
    booked.get(resourceId(envResources, type)) ?? booked.get(type) ?? 0;

  const gpuSelection: GpuSelection = {};
  // Seed EVERY GPU type the env advertises, including types this service booked none of: a missing key
  // makes useInferenceAllocation fall back to its whole-env default for that type, which would report
  // an untouched type as fully selected.
  const envGpus = envResources.filter((r) => isGpuId(r.id, r.type));
  envGpus.forEach((gpu) => {
    const key = gpuGroupKey(gpu);
    gpuSelection[key] = (gpuSelection[key] ?? 0) + (booked.get(gpu.id) ?? 0);
  });
  // A booked GPU id the env no longer advertises can't be mapped to a group — attribute it to a `GPU`
  // key no group uses, so its units aren't silently dropped from the record.
  const envGpuIds = new Set(envGpus.map((r) => r.id));
  const unpricedGpuIds: string[] = [];
  booked.forEach((amount, id) => {
    if (isGpuId(id) && !envGpuIds.has(id)) {
      gpuSelection.GPU = (gpuSelection.GPU ?? 0) + amount;
      if (amount > 0) {
        unpricedGpuIds.push(id);
      }
    }
  });

  const gpuRequests = envGpus
    .map((gpu) => ({ id: gpu.id, amount: booked.get(gpu.id) ?? 0 }))
    .filter((request) => request.amount > 0);

  return {
    gpuSelection,
    gpuRequests,
    unpricedGpuIds,
    sizing: { mode: 'exact', cpu: amountOf('cpu'), ram: amountOf('ram'), disk: amountOf('disk') },
  };
}

/**
 * Build the container spec for an Edit relaunch (serviceRestart). Sending image/tag puts the node in
 * RESPEC mode, where the container is rebuilt from this spec alone — so `image` is mandatory (a
 * command-only spec is rejected with 'Restarting with new parameters requires "image"') and both are
 * taken from the NEW params' engine, which is what makes switching engine (vLLM ↔ llama.cpp) work in
 * place. Ports/resources/duration are NOT part of a restart: the node keeps the service's existing ones.
 */
export function buildInferenceRestartSpec({
  model,
  params,
  hfToken,
  servicePassword,
  appType,
  secureTls,
}: {
  model: HuggingFaceModel;
  params: ModelParameters;
  hfToken: string;
  servicePassword: string;
  secureTls: boolean;
  /**
   * Which flow this relaunch came from, so the service's labels keep describing what it now runs.
   * An omitted `metadata` reuses the stored bag, which after a model swap would name the OLD model —
   * so this is re-stamped on every relaunch, not just the ones that change flow.
   */
  appType: ServiceAppType;
}): ServiceRestartParams {
  const runtime = engineRuntime(params);
  const metadata = buildServiceMetadata({ appType, appId: model.id });
  const spec = {
    ...inferenceContainerSpec(model, params),
    userData: buildUserData(hfToken, params.engine, servicePassword),
    ...(metadata ? { metadata } : {}),
  };
  return withSecureTls(spec, [runtime.port], secureTls);
}

/**
 * Build the ServiceStartParams to launch a single Hugging Face model on vLLM. Maps the selected
 * model + its launch params + the chosen environment/allocation into the node's service-start
 * request. `userData` is plaintext here — ocean.js encrypts it.
 */
export function buildInferenceStartParams({
  hostPortInputs = {},
  model,
  params,
  selectedEnv,
  gpuSelection,
  allocation,
  durationSeconds,
  hfToken,
  servicePassword,
  appType,
  gpuPlan,
  secureTls,
}: {
  hostPortInputs?: HostPortInputs;
  model: HuggingFaceModel;
  params: ModelParameters;
  selectedEnv: SelectedInferenceEnv;
  /**
   * The exact planned GPU ids, already re-validated against `selectedEnv.environment` by the caller.
   * When set they ARE the GPU request — nothing is re-resolved from counts.
   */
  gpuPlan?: GpuPlan;
  /**
   * Per-type unit counts to actually request — pass the allocation hook's RESOLVED selectedByKey so
   * the launch requests exactly what was priced/escrowed. Falls back to selectedEnv.gpuSelection,
   * but that can be `{}` (whole-env hydrate) which buildGpuRequests reads as "every free GPU".
   */
  gpuSelection?: GpuSelection;
  allocation: Allocation;
  durationSeconds: number;
  hfToken: string;
  servicePassword: string;
  /**
   * Which of the four flows launched this, stamped into the service's `metadata` alongside the model
   * id so the running service identifies itself instead of having to be matched by image/dockerCmd
   * (see services/service-metadata). Both model flows run the SAME image the node's own inference
   * templates do, which is exactly the collision image matching can't resolve.
   */
  appType: ServiceAppType;
  secureTls: boolean;
}): ServiceStartParams {
  const envResources = selectedEnv.environment.resources ?? [];
  const runtime = engineRuntime(params);
  assertHostPorts(selectHostPortInputs([runtime.port], hostPortInputs), getHostPortRange(selectedEnv.environment));

  // Same freshly-read env the GPU ids are resolved from — so shared-resource contention is caught
  // here too, before the caller runs the escrow deposit tx.
  assertAllocationAvailable(envResources, allocation);
  if (!gpuPlan) {
    assertCompleteGpuSelection(envResources, gpuSelection ?? selectedEnv.gpuSelection);
  }

  const resources: ComputeResourceRequest[] = [
    { id: resourceId(envResources, 'cpu'), amount: allocation.cpu },
    { id: resourceId(envResources, 'ram'), amount: allocation.ram },
    { id: resourceId(envResources, 'disk'), amount: allocation.disk },
    ...(gpuPlan
      ? gpuPlan.requests.filter((r) => r.amount > 0)
      : buildGpuRequests(envResources, gpuSelection ?? selectedEnv.gpuSelection)),
  ];

  const metadata = buildServiceMetadata({ appType, appId: model.id });

  const spec = {
    environment: selectedEnv.environment.id,
    ...inferenceContainerSpec(model, params),
    ports: buildPortsRequest([runtime.port], hostPortInputs),
    userData: buildUserData(hfToken, params.engine, servicePassword),
    ...(metadata ? { metadata } : {}),
    resources,
    duration: durationSeconds,
    payment: { chainId: CHAIN_ID, token: USDC.address },
  };
  return withSecureTls(spec, [runtime.port], secureTls);
}
