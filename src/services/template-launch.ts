import { GpuSelection } from '@/components/hooks/use-inference-allocation';
import { CHAIN_ID } from '@/constants/chains';
import { USDC } from '@/constants/tokens';
import { SelectedInferenceEnv } from '@/context/inference-context';
import {
  assertAllocationAvailable,
  assertCompleteGpuSelection,
  buildGpuRequests,
  resourceId,
} from '@/services/inference-launch';
import { withSecureTls } from '@/services/secure-tls';
import { buildServiceMetadata, resolveServiceAppType } from '@/services/service-metadata';
import { InferenceFlowType } from '@/types/inference';
import { AppTemplate, TemplateWorkflow } from '@/types/templates';
import { GpuPlan, gpuRequirementOf, planGpuCount } from '@/utils/env-resources';
import {
  assertHostPorts,
  buildPortsRequest,
  getHostPortRange,
  HostPortInputs,
  selectHostPortInputs,
} from '@/utils/host-ports';
import { ComputeResourceRequest, ServiceRestartParams, ServiceStartParams } from '@oceanprotocol/lib';

/** Whole CPU/RAM/disk allocation for the service (from useInferenceAllocation). */
type Allocation = {
  cpu: number;
  ram: number;
  disk: number;
};

/** gzip + base64, so a ~130 KB workflow graph rides in a container env var as ~25 KB. */
export async function gzipBase64(value: string): Promise<string> {
  // The DOM lib's CompressionStream/pipeThrough generics disagree on ArrayBuffer vs ArrayBufferLike
  // in this TS version — a type-only mismatch (Blob.stream().pipeThrough(new CompressionStream(...))
  // is standard, well-supported browser API usage at runtime).
  const stream = new Blob([value])
    .stream()
    .pipeThrough(new CompressionStream('gzip') as unknown as ReadableWritablePair);
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  let binary = '';
  // Chunked: String.fromCharCode(...bytes) blows the argument limit on large graphs.
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Every template offers automatic result storage and an optional custom output bucket. */
export function templateNeedsBucketPicker(template: AppTemplate | null | undefined): boolean {
  return !!template;
}

/** Keep result storage visible before payment, including templates without configurable env vars. */
export function templateNeedsConfigStep(template: AppTemplate | null | undefined): boolean {
  return templateNeedsBucketPicker(template) || !!template?.exposedPorts.length;
}

const COMFY_WORKFLOW_ID_KEY = 'COMFY_WORKFLOW_ID';
const COMFY_WORKFLOW_KEY = 'COMFY_WORKFLOW';

/**
 * Env var keys set automatically from the template's workflows (by withWorkflowUserData) — the
 * config page's free-text env inputs must exclude these, since whatever's typed there is silently
 * overwritten at launch. A single constant so the writer and the filter can't drift apart.
 */
export const WORKFLOW_ENV_VAR_KEYS: readonly string[] = [COMFY_WORKFLOW_ID_KEY, COMFY_WORKFLOW_KEY];

/**
 * The workflow COMFY_WORKFLOW_ID names and Open deep-links to: the first one that actually carries
 * a graph. Both call sites go through here so they can't drift — the bootstrap names the workflow
 * pack after this id and resolves `example_workflows/<id>.json` from it, so a deep link to an id
 * the userData never installed opens a blank canvas.
 */
export function deepLinkWorkflow(workflows?: TemplateWorkflow[]): TemplateWorkflow | undefined {
  return workflows?.find((workflow) => workflow.graph != null);
}

/**
 * Add the template's workflow userData — mutates and returns `userData`. Installs every workflow
 * the template ships (not just the one launched with) as gzip+base64 of `{ "<id>": <graph>, ... }`,
 * so the container's Workflows sidebar has all of them, and names `deepLinkWorkflow` as the one to
 * open. A workflow with no graph is skipped (logged); both keys are omitted when none has one — a
 * node that served metadata without a body would otherwise ship `JSON.stringify(undefined)` → the
 * literal string "undefined" as installed workflow content.
 */
async function withWorkflowUserData(
  userData: Record<string, string>,
  workflows?: TemplateWorkflow[]
): Promise<Record<string, string>> {
  const graphs: Record<string, unknown> = {};
  for (const workflow of workflows ?? []) {
    if (workflow.graph == null) {
      console.error(`Workflow "${workflow.id}" has no graph — skipping its userData.`);
    } else {
      graphs[workflow.id] = workflow.graph;
    }
  }
  const deepLink = deepLinkWorkflow(workflows);
  if (deepLink) {
    userData[COMFY_WORKFLOW_ID_KEY] = deepLink.id;
    userData[COMFY_WORKFLOW_KEY] = await gzipBase64(JSON.stringify(graphs));
  }
  return userData;
}

/**
 * Container env vars for a template launch, sent as plaintext userData (ocean.js ECIES-encrypts before
 * transit) from the user-supplied values for the template's `userConfigurableEnvVars` — only keys the
 * user actually filled are emitted. Operator-fixed launch config is not env: it rides in the template's
 * `command`, which the node forwards to the container verbatim (dockerCmd), so nothing to merge here.
 */
export function buildTemplateUserData(
  template: AppTemplate,
  envValues: Record<string, string>
): Record<string, string> {
  const userData: Record<string, string> = {};
  for (const spec of template.userConfigurableEnvVars ?? []) {
    const value = envValues[spec.key];
    if (value) {
      userData[spec.key] = value;
    }
  }
  return userData;
}

/**
 * The labels a template launch stamps on its service: the flow (`service` for a bare app, `template`
 * for a bundle) plus the catalogue id, so the running service resolves back to its exact catalogue
 * entry with one findTemplateById instead of an image+command match. That match is a guess for every
 * bundle — bundles share their parent's image, and the SERVICE_LIST listing strips `dockerCmd`
 * altogether — which is what made a running bundle show its parent's name and load its parent's
 * config on Edit. See services/service-metadata.
 *
 * `flowType` is always `Template` here (both catalogues are the same flow); it's taken as an argument
 * only so the wire type comes from the one shared classifier rather than a second copy of the
 * bundle-vs-service rule.
 */
function templateMetadata(template: AppTemplate, envValues: Record<string, string>) {
  return buildServiceMetadata({
    appType: resolveServiceAppType(InferenceFlowType.Template, template),
    appId: template.id,
    mcpEnabled: templateMcpPort(template) === undefined ? undefined : templateMcpEnabled(template, envValues),
  });
}

/**
 * Build the ServiceStartParams to launch an app template on the chosen environment. Mirrors
 * buildInferenceStartParams, but sources image/tag/ports/command from the template instead of the
 * engine map, and userData from the template's env vars instead of vLLM/llama.cpp params. The env's
 * cpu/ram/disk/gpu request comes from the resolved allocation + gpu selection (same as inference).
 */
export async function buildTemplateStartParams({
  hostPortInputs = {},
  template,
  selectedEnv,
  gpuSelection,
  allocation,
  durationSeconds,
  envValues,
  bucketId,
  gpuPlan,
  secureTls,
}: {
  hostPortInputs?: HostPortInputs;
  template: AppTemplate;
  selectedEnv: SelectedInferenceEnv;
  /** Resolved per-type GPU units to request — pass the allocation hook's selectedByKey. */
  gpuSelection?: GpuSelection;
  /**
   * The exact planned GPU ids, already re-validated against `selectedEnv.environment` by the caller.
   * When set they ARE the GPU request — nothing is re-resolved from counts.
   */
  gpuPlan?: GpuPlan;
  allocation: Allocation;
  durationSeconds: number;
  envValues: Record<string, string>;
  /** Optional result bucket id to mount at /data/outputs — picked on the config step. */
  bucketId?: string;
  secureTls: boolean;
}): Promise<ServiceStartParams> {
  assertHostPorts(
    selectHostPortInputs(template.exposedPorts, hostPortInputs),
    getHostPortRange(selectedEnv.environment)
  );
  const envResources = selectedEnv.environment.resources ?? [];

  // Exactly one image reference: tag or checksum (dockerfile builds are gated node-side and not offered here).
  const imageRef = template.tag ? { tag: template.tag } : template.checksum ? { checksum: template.checksum } : {};

  // Same freshly-read env the GPU ids are resolved from — so shared-resource contention is caught
  // here too, before the caller runs the escrow deposit tx.
  assertAllocationAvailable(envResources, allocation);
  if (!gpuPlan) {
    assertCompleteGpuSelection(envResources, gpuSelection ?? selectedEnv.gpuSelection);
  }
  const mismatch = forcedGpuCountMismatch(template, envValues, gpuSelection ?? selectedEnv.gpuSelection, gpuPlan);
  if (mismatch) {
    throw new Error(mismatch);
  }

  const resources: ComputeResourceRequest[] = [
    { id: resourceId(envResources, 'cpu'), amount: allocation.cpu },
    { id: resourceId(envResources, 'ram'), amount: allocation.ram },
    { id: resourceId(envResources, 'disk'), amount: allocation.disk },
    ...(gpuPlan
      ? gpuPlan.requests.filter((r) => r.amount > 0)
      : buildGpuRequests(envResources, gpuSelection ?? selectedEnv.gpuSelection)),
  ];

  const userData = await withWorkflowUserData(buildTemplateUserData(template, envValues), template.workflows);
  const metadata = templateMetadata(template, envValues);

  const spec = {
    environment: selectedEnv.environment.id,
    image: template.image,
    ...imageRef,
    ...(template.exposedPorts.length ? { ports: buildPortsRequest(template.exposedPorts, hostPortInputs) } : {}),
    ...(template.command && template.command.length > 0 ? { dockerCmd: template.command } : {}),
    ...(template.entrypoint && template.entrypoint.length > 0 ? { dockerEntrypoint: template.entrypoint } : {}),
    userData,
    ...(metadata ? { metadata } : {}),
    resources,
    duration: durationSeconds,
    payment: { chainId: CHAIN_ID, token: USDC.address },
    ...(bucketId ? { outputBucketId: bucketId } : {}),
  };
  return withSecureTls(spec, template.secureTls ?? [], secureTls);
}

/**
 * Build the ServiceRestartParams to relaunch a running service ONTO a (possibly different) template,
 * in place. As of next.6 serviceRestart can pull a new image, so this carries the target template's
 * image/tag/checksum + launch command + configured env vars — letting an Edit switch apps without a
 * stop+start (serviceId, host port and paid window are preserved). Unlike buildTemplateStartParams
 * there is no environment/resources/ports/duration/payment: the node reuses the running service's
 * allocation and never re-allocates ports on restart (a template needing different ports/hardware
 * needs a fresh start instead).
 */
export async function buildTemplateRestartParams(
  template: AppTemplate,
  envValues: Record<string, string>,
  secureTls: boolean
): Promise<ServiceRestartParams> {
  // Exactly one image reference: tag or checksum (dockerfile builds are gated node-side and not offered here).
  const imageRef = template.tag ? { tag: template.tag } : template.checksum ? { checksum: template.checksum } : {};
  const userData = await withWorkflowUserData(buildTemplateUserData(template, envValues), template.workflows);
  // Re-stamped, not reused: an Edit can relaunch onto a DIFFERENT template, and an omitted `metadata`
  // would leave the service labelled with the app it used to run.
  const metadata = templateMetadata(template, envValues);
  const spec = {
    image: template.image,
    ...imageRef,
    ...(template.command && template.command.length > 0 ? { dockerCmd: template.command } : {}),
    ...(template.entrypoint && template.entrypoint.length > 0 ? { dockerEntrypoint: template.entrypoint } : {}),
    userData,
    ...(metadata ? { metadata } : {}),
  };
  return withSecureTls(spec, template.secureTls ?? [], secureTls);
}

/**
 * Why the template's forced GPU width (`gpuCountEnv`, e.g. GLM_TP_SIZE) disagrees with the GPUs
 * booked, or null when it agrees or isn't set. The launch script shards across exactly that many
 * cards, so a value that differs from the booking either fails at startup or leaves billed cards idle.
 * Left empty it is fine: the bootstrap derives the width from the devices it sees.
 *
 * The booked width is the ACTIVE group's count — the plan's when there is one; otherwise the one
 * group the selection books (a selection naming two groups never matches: a model shards across
 * identical cards only).
 */
export function forcedGpuCountMismatch(
  template: AppTemplate,
  envValues: Record<string, string>,
  gpuSelection: GpuSelection | undefined,
  gpuPlan?: GpuPlan
): string | null {
  const key = gpuRequirementOf(template.recommendedResources)?.gpuCountEnv;
  const raw = key ? (envValues[key] ?? '').trim() : '';
  if (!key || !raw) {
    return null;
  }
  const activeGroups = Object.values(gpuSelection ?? {}).filter((n) => n > 0);
  const booked = gpuPlan ? planGpuCount(gpuPlan) : activeGroups.length <= 1 ? (activeGroups[0] ?? 0) : NaN;
  if (Number.isNaN(booked)) {
    return `${key} is ${raw}, but the GPUs booked span more than one GPU type. Pick one GPU type, or leave ${key} empty.`;
  }
  return Number(raw) === booked
    ? null
    : `${key} is ${raw}, but ${booked} GPU${booked === 1 ? ' is' : 's are'} booked. Set it to ${booked}, or leave it empty.`;
}

/** The port serving the template's primary web UI (first exposed port) — for the "Open" link. */
export function templatePrimaryPort(template: AppTemplate): number | undefined {
  return template.exposedPorts?.[0];
}

/** The per-launch switch for a ComfyUI template's MCP endpoint (see templateMcpEnabled). */
export const MCP_ENABLE_ENV_KEY = 'OCEAN_MCP_ENABLE';

/** The plain ComfyUI service template, parent of the ComfyUI bundles. */
const COMFYUI_SERVICE_ID = 'comfyui';

/**
 * The port serving the template's MCP endpoint: the second exposed port of a ComfyUI bundle or of the
 * plain ComfyUI service, where the shared comfy-mcp include listens (the include requires that slot).
 * An older ComfyUI service with one port has none. Undefined for everything else — other apps' second
 * port is something else entirely (landing-studio's preview server).
 */
export function templateMcpPort(template: AppTemplate): number | undefined {
  const comfy = template.service === COMFYUI_SERVICE_ID || template.id === COMFYUI_SERVICE_ID;
  return comfy ? template.exposedPorts?.[1] : undefined;
}

/**
 * Whether a launch with these env values turns MCP on. A template that offers OCEAN_MCP_ENABLE ships
 * it off, so only an explicit "1" enables it; a template without the switch always runs the endpoint.
 */
export function templateMcpEnabled(template: AppTemplate, envValues: Record<string, string>): boolean {
  const offersSwitch = template.userConfigurableEnvVars?.some((spec) => spec.key === MCP_ENABLE_ENV_KEY);
  return offersSwitch ? envValues[MCP_ENABLE_ENV_KEY] === '1' : true;
}

/** The MCP endpoint on the service's MCP port — streamable HTTP at /mcp (no trailing slash). */
export function templateMcpUrl(baseUrl: string): string {
  return `${baseUrl}/mcp`;
}

/**
 * The running app's URL with the installed workflow deep-linked. The bootstrap installs the graph at
 * `custom_nodes/<workflow.id>/example_workflows/<workflow.id>.json`, so the id is both halves of the
 * link. `source` must be that module name — ComfyUI resolves `source=all` only against its own core
 * templates and never finds a custom-node pack, failing silently.
 */
export function templateOpenUrl(baseUrl: string, workflowId: string): string {
  const id = encodeURIComponent(workflowId);
  return `${baseUrl}/?template=${id}&source=${id}`;
}
