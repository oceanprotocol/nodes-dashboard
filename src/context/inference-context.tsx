import { GpuSelection, ResourceSizing } from '@/components/hooks/use-inference-allocation';
import { getApiRoute } from '@/config';
import { isInferenceNode } from '@/constants/nodes';
import { useP2P } from '@/contexts/P2PContext';
import { captureError } from '@/lib/analytics';
import { SERVICE_PASSWORD_ENV } from '@/lib/service-password';
import {
  decodeModelIds,
  DEFAULT_INFERENCE_ENGINE,
  encodeModelIds,
  fetchHuggingFaceModel,
} from '@/services/huggingface-service';
import {
  decodeGpuPlan,
  decodeGpuSelection,
  decodeModelParams,
  decodeResourceSizing,
  encodeGpuPlan,
  encodeGpuSelection,
  encodeModelParams,
  encodeResourceSizing,
  firstQueryValue,
  INFERENCE_PATHS,
} from '@/services/inference-url';
import { getModelCompatibility } from '@/services/model-compatibility';
import { readRememberServicePassword, writeRememberServicePassword } from '@/services/service-password-memory';
import { fetchTemplates, findTemplateById } from '@/services/service-templates';
import { ComputeEnvironment, EnvNodeInfo, NodeEnvironments } from '@/types/environments';
import { HuggingFaceModel, InferenceEngine, ModelParameters } from '@/types/huggingface';
import { AppTemplate } from '@/types/templates';
import type { GpuPlan } from '@/utils/env-resources';
import type { HostPortErrors, HostPortInputs } from '@/utils/host-ports';
import axios from 'axios';
import { NextRouter, useRouter } from 'next/router';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

/** Selection encoded as individual query params, carried forward with `...router.query` (see inference-url.ts). */
export type InferenceSelectionQuery = Partial<{
  models: string;
  peerId: string;
  env: string;
  gpus: string;
  /** The exact GPU ids picked + their quoted per-minute GPU price (see encodeGpuPlan). */
  plan: string;
  /** Inference engine driving the launch (`vllm` | `llamacpp`) — picks the image, port & command. */
  engine: string;
  /** Shared-resource sizing (`mode:cpu:ram:disk`) — `pinned` quick start / `floor` handoff; absent for a plain slice. */
  res: string;
  duration: string;
  params: string;
  /** Selected app-template id (Templates flow) — the `[templateId]` route param, restored on reload. */
  template: string;
  /** Persistent-storage bucket the service mounts at /data/outputs (model cache + outputs). */
  bucket: string;
  /** '1' when re-entering the flow to edit a running service — skips env selection & payment. */
  edit: string;
  /** Running service being edited/prolonged — target of serviceExtend / stop-on-relaunch. */
  serviceId: string;
  /**
   * The app type an Edit re-entry inherits from the running service (see services/service-metadata).
   * Every model-service Edit re-enters through the custom-model route, so without this the relaunch
   * would re-label a quickstart service as a custom one. Only ever a hint carried between steps — the
   * payment page validates it and applies it within the model pair only.
   */
  appType: string;
}>;

export type SelectedInferenceEnv = {
  environment: ComputeEnvironment;
  nodeInfo: EnvNodeInfo;
  /** Units to use per GPU type, keyed by type (defaults to all units of every type). */
  gpuSelection: GpuSelection;
  /**
   * The exact GPU ids the pick books and the GPU price they were quoted at — set by every picker
   * (env card, quick start). Payment re-validates THESE ids against a fresh read and launches them;
   * absent on a selection that never went through a picker (edit / prolong re-entries).
   */
  gpuPlan?: GpuPlan;
  /**
   * How the shared CPU/RAM/disk are sized: `pinned` fixed amounts (quick start) or a `floor` under the
   * GPU-fraction slice (advanced handoff). Omit for a pure proportional slice (custom flow). See
   * {@link ResourceSizing}.
   */
  sizing?: ResourceSizing;
};

type InferenceContextType = {
  hostPortInputs: HostPortInputs;
  setHostPortInputs: (inputs: HostPortInputs) => void;
  hostPortErrors: HostPortErrors;
  setHostPortErrors: (errors: HostPortErrors) => void;
  hostPortSectionError: string | null;
  setHostPortSectionError: (error: string | null) => void;
  /** Whether the Edit host-port inputs have already been seeded for the current scope. */
  isHostPortScopeSeeded: boolean;
  /** Mark the current scope's host-port inputs as seeded (survives config → payment navigation). */
  markHostPortsSeeded: () => void;
  /**
   * Forget which scope was seeded, so the next config/payment visit re-seeds from the service's current
   * ports. Call at the start of each Edit session (not between config and payment).
   */
  resetHostPortsSeeded: () => void;
  selectedModels: HuggingFaceModel[];
  setSelectedModels: (models: HuggingFaceModel[]) => void;
  toggleModel: (model: HuggingFaceModel) => void;
  /** Replace the whole selection with a single model (or clear it), pruning deselected models' params. */
  selectSingleModel: (model: HuggingFaceModel) => void;
  isModelSelected: (modelId: string) => boolean;
  selectedEnv: SelectedInferenceEnv | null;
  setSelectedEnv: (env: SelectedInferenceEnv | null) => void;
  /** Hugging Face access token, shared across all selected models (for gated/private repos). */
  hfToken: string;
  setHfToken: (token: string) => void;
  /** Raw-engine flow only; templates keep theirs in `templateEnvValues`. Memory only. Empty until a page that
   * shows it fills one in, so a reload can tell that the user has not seen it. */
  servicePassword: string;
  setServicePassword: (password: string) => void;
  /** After a launch or relaunch: the next launch or Edit starts with a new password. */
  forgetServicePassword: () => void;
  /** Keep the launched service's password in this tab, so its manage page can show it. */
  rememberServicePassword: boolean;
  setRememberServicePassword: (remember: boolean) => void;
  /** The latest choice, for async work that started before the checkbox changed. */
  shouldRememberServicePassword: () => boolean;
  jobDurationSeconds: number;
  setJobDurationSeconds: (seconds: number) => void;
  /**
   * Inference engine for the custom flow (vLLM | llama.cpp). Drives which launch params the config
   * step edits and the image/port/command at launch. The committed ModelParameters carry the same
   * engine (params.engine is authoritative at launch/manage); this is the in-flow selection driver.
   */
  engine: InferenceEngine;
  /** Ignores anything but `llamacpp` while `engineLockedToLlamaCpp` is set. */
  setEngine: (engine: InferenceEngine) => void;
  /** The selected model is GGUF-only, so vLLM can't serve it — pickers should not offer vLLM. */
  engineLockedToLlamaCpp: boolean;
  modelParamsByModel: Record<string, ModelParameters>;
  setParamsForModel: (modelId: string, params: ModelParameters) => void;
  /** Selected app template (Templates flow) — an APP to launch, distinct from the HF-model flows. */
  selectedTemplate: AppTemplate | null;
  setSelectedTemplate: (template: AppTemplate | null) => void;
  /** Persistent-storage bucket the service mounts at /data/outputs (model cache + outputs). */
  selectedBucketId: string | null;
  setSelectedBucketId: (id: string | null) => void;
  /**
   * User-supplied values for the selected template's `userConfigurableEnvVars` (e.g. HF_TOKEN),
   * committed on the template config step. Kept in memory only — these are secrets, never put in the
   * URL. Sent as container userData at launch/relaunch (operator launch flags ride in the template's
   * command, not env).
   */
  templateEnvValues: Record<string, string>;
  setTemplateEnvValues: (values: Record<string, string>) => void;
  clearSelection: () => void;
  /** True once URL hydration has run (or was skipped) — pages wait on this before reading selection. */
  hydrateFromUrlFinished: boolean;
  /** True when a selection encoded in the URL couldn't be fully restored (network/model gone). */
  hydrationFailed: boolean;
  /** Re-run URL hydration after a failure (e.g. a "Retry" button); no-op if none is in the URL. */
  retryHydration: () => void;
  /**
   * Build the selection query params (models/peerId/env/gpus/duration/params) to carry between
   * steps. Spread into `router.query`: `router.push({ pathname, query: { ...router.query, ...build() } })`.
   * Pass overrides for values chosen in the same tick that aren't in context state yet.
   */
  buildSelectionQuery: (overrides?: SelectionOverrides) => InferenceSelectionQuery;
};

/** Same-tick selection values not yet reflected in context state (e.g. an env just clicked). */
type SelectionOverrides = {
  models?: HuggingFaceModel[];
  peerId?: string;
  envId?: string;
  gpuSelection?: GpuSelection;
  /** Pairs with `gpuSelection`: an override that names a selection without its plan carries no plan. */
  gpuPlan?: GpuPlan;
  sizing?: ResourceSizing;
  durationSeconds?: number;
  engine?: InferenceEngine;
  modelParamsByModel?: Record<string, ModelParameters>;
  templateId?: string;
  bucketId?: string;
};

// The HF token is kept out of the URL (it's a secret) but persisted per-tab so a refresh mid-flow
// doesn't force the user to re-enter it for gated models. sessionStorage clears when the tab closes.
const HF_TOKEN_STORAGE_KEY = 'inference:hfToken';
/** Stable empty env values, so a scope mismatch doesn't hand consumers a new object each render. */
const NO_ENV_VALUES: Record<string, string> = {};

function readStoredHfToken(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  try {
    return window.sessionStorage.getItem(HF_TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

/**
 * A template's details pages. They name the template in the path only to show it: viewing commits
 * nothing, so their `[templateId]` is not a selection to hydrate (and a dead link to one is not a
 * failed hydration).
 */
const TEMPLATE_DETAILS_ROUTES = [
  `${INFERENCE_PATHS.services}/[templateId]`,
  `${INFERENCE_PATHS.templates}/[templateId]`,
];

/**
 * The template a URL selects, from either place it can appear.
 *
 * `template=` is what buildSelectionQuery carries between steps — but every template step also lives
 * under `/inference/services/[templateId]/…`, and the Pages Router merges that dynamic segment into
 * `router.query` as `templateId`. Reading only the query param meant a URL that named its template in
 * the path alone — a shared link, a typed URL, an in-flow redirect that dropped the query — hydrated
 * to no template at all, and the step guards then bounced the user out of the flow to a catalogue.
 * The path is the more authoritative of the two (it is what routed the request), so it wins.
 */
function templateIdOf({ query, pathname }: Pick<NextRouter, 'query' | 'pathname'>): string | null {
  const pathId = TEMPLATE_DETAILS_ROUTES.includes(pathname) ? undefined : firstQueryValue(query.templateId);
  return pathId ?? firstQueryValue(query.template) ?? null;
}

/**
 * The session length an EDIT url describes, or null when the url is not an edit or carries no usable
 * duration.
 *
 * In edit mode the duration is not the user's to pick: a relaunch reuses the service's already-paid
 * window (serviceRestart keeps the same expiry) and the edit stepper has no duration control. The
 * manage page stamps that real window onto the Edit link, so the URL is the source of truth.
 *
 * Context's `jobDurationSeconds` is NOT, because it holds whatever the last flow left behind — after
 * a Prolong that is the extension's increment, so a 15 min service would read "5 minutes". It cannot
 * be fixed by re-hydrating either: `duration` is deliberately excluded from the hydration signature
 * (it is a tweak within a selection, not a new one), so a client-side nav that only changes it must
 * not refetch the models and environment.
 */
export function editSessionDurationFromQuery(query: NextRouter['query']): number | null {
  if (!firstQueryValue(query.edit)) {
    return null;
  }
  const seconds = Number(firstQueryValue(query.duration));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

const InferenceContext = createContext<InferenceContextType | undefined>(undefined);

export const InferenceProvider = ({ children }: { children: React.ReactNode }) => {
  const router = useRouter();
  // Templates are served by the node; restoreTemplate fetches them, so it waits on the P2P node.
  const { getServiceTemplates, isReady: p2pReady, error: p2pError } = useP2P();
  const [selectedModels, setSelectedModels] = useState<HuggingFaceModel[]>([]);
  const [selectedEnv, setSelectedEnv] = useState<SelectedInferenceEnv | null>(null);
  const [hfToken, setHfTokenState] = useState<string>('');
  const [servicePassword, setServicePassword] = useState<string>('');
  const [rememberServicePassword, setRememberServicePasswordState] = useState(true);
  const rememberServicePasswordRef = useRef(true);
  const [jobDurationSeconds, setJobDurationSeconds] = useState<number>(0);
  const [engine, setEngineState] = useState<InferenceEngine>(DEFAULT_INFERENCE_ENGINE);
  const [modelParamsByModel, setModelParamsByModel] = useState<Record<string, ModelParameters>>({});
  const [selectedTemplate, setSelectedTemplate] = useState<AppTemplate | null>(null);
  const [selectedBucketId, setSelectedBucketId] = useState<string | null>(null);
  const hostPortScope = `${selectedEnv?.nodeInfo.id}:${selectedEnv?.environment.id}:${selectedTemplate?.id ?? selectedModels.map((m) => m.id).join(',')}:${engine}:${firstQueryValue(router.query.serviceId) ?? 'new'}`;
  const [hostPorts, setHostPorts] = useState<{ scope: string; inputs: HostPortInputs }>({ scope: '', inputs: {} });
  const hostPortInputs = hostPorts.scope === hostPortScope ? hostPorts.inputs : NO_ENV_VALUES;
  const [hostPortErrors, setHostPortErrors] = useState<HostPortErrors>({});
  const [hostPortSectionError, setHostPortSectionError] = useState<string | null>(null);
  // Whether the Edit host-port inputs have been seeded from the current service for THIS scope. Lives
  // in context (not a per-page ref) so it survives the config → payment navigation: once config seeds
  // and clears fields, payment must not re-seed and clobber the user's "switch all to auto". Scope-keyed
  // like hostPortInputs, so a different service/env/template re-seeds on its own.
  const [hostPortsSeededScope, setHostPortsSeededScope] = useState<string | null>(null);
  const isHostPortScopeSeeded = hostPortsSeededScope === hostPortScope;
  const markHostPortsSeeded = useCallback(() => setHostPortsSeededScope(hostPortScope), [hostPortScope]);
  const resetHostPortsSeeded = useCallback(() => setHostPortsSeededScope(null), []);
  const setHostPortInputs = useCallback(
    (inputs: HostPortInputs) => {
      setHostPorts({ scope: hostPortScope, inputs });
      setHostPortErrors({});
      setHostPortSectionError(null);
    },
    [hostPortScope]
  );
  useEffect(() => {
    setHostPortErrors({});
    setHostPortSectionError(null);
  }, [hostPortScope]);
  // Env values are only ever meant for the launch they were typed for: the template, and on Edit the
  // service being relaunched. Stored with that scope, and read back only while the scope still matches,
  // so values committed for one service never reach another's serviceRestart.
  const [templateEnv, setTemplateEnv] = useState<{ scope: string; values: Record<string, string> }>({
    scope: '',
    values: NO_ENV_VALUES,
  });
  const templateEnvScope = `${selectedTemplate?.id ?? ''}:${firstQueryValue(router.query.serviceId) ?? 'new'}`;
  const templateEnvValues = templateEnv.scope === templateEnvScope ? templateEnv.values : NO_ENV_VALUES;
  const setTemplateEnvValues = useCallback(
    (values: Record<string, string>) => setTemplateEnv({ scope: templateEnvScope, values }),
    [templateEnvScope]
  );
  // Every scope, not only the current one: it runs after the manage page opened.
  const forgetServicePassword = useCallback(() => {
    setServicePassword('');
    setTemplateEnv((prev) => {
      const values = { ...prev.values };
      delete values[SERVICE_PASSWORD_ENV];
      return { ...prev, values };
    });
  }, []);
  /**
   * The URL signature the context state currently DESCRIBES — not a "did hydration run" boolean.
   *
   * `hydrateFromUrlFinished` is derived from it (below) by comparing against the signature of the URL
   * being rendered right now, which makes it impossible for a step guard to act on a finished flag
   * that belongs to the previous page. It used to be plain state flipped back to false inside this
   * Provider's own effect — i.e. one commit AFTER the page that reads it has already rendered and
   * queued its bounce guard. A guard's closure captured `true` together with a selection that hadn't
   * been rebuilt for the new URL yet, so any navigation that changed the signature (Edit / Prolong
   * adding `template=`) bounced out of the flow before hydration could restore anything.
   */
  const [hydratedSignature, setHydratedSignature] = useState<string | null>(null);
  // True when the URL described a selection we couldn't fully rebuild (HF/env fetch failed or a
  // model/env is gone). Lets guards distinguish that from "no selection in URL" and offer a retry.
  const [hydrationFailed, setHydrationFailed] = useState(false);
  // The URL signature (models/peerId/env/serviceId) we last hydrated from. Re-hydration keys on this
  // changing — so a client-side nav that lands on a *different* selection (e.g. Manage from the
  // services table, where the Provider is already mounted and never remounts) re-runs hydration
  // instead of leaving stale/empty context. Same signature = no re-run, so StrictMode's double mount
  // and within-flow param tweaks (gpus/params, derived from context) don't refetch.
  const hydratedSignatureRef = useRef<string | null>(null);
  // URL signature (see hydratedSignatureRef) for which `inference_hydration_failed` was already
  // captured — prevents a retry against the same signature, or an unrelated re-render, from
  // re-firing the same failure event.
  const hydrationFailedTrackedRef = useRef<string | null>(null);

  /**
   * The identity of the selection a URL describes. Only these params identify a *different*
   * selection; everything else (gpus/res/params/duration/bucket) is a tweak within one, so it
   * must not force a re-hydration that would refetch models and the environment on every step.
   */
  const signatureOf = useCallback(({ query, pathname }: Pick<NextRouter, 'query' | 'pathname'>): string => {
    const sigPart = (v: string | string[] | undefined) => firstQueryValue(v) ?? '';
    return [
      sigPart(query.models),
      sigPart(query.peerId),
      sigPart(query.env),
      sigPart(query.serviceId),
      templateIdOf({ query, pathname }) ?? '',
    ].join('|');
  }, []);
  // The signature of the URL being rendered right now. Before the router is ready the query is empty
  // and would produce a signature that describes nothing, so it stays null until then.
  const currentSignature = router.isReady ? signatureOf(router) : null;
  /**
   * Whether the context selection describes the URL currently being rendered. Derived, so it is
   * `false` from the very first render of a navigation that changed the selection — never one commit
   * late (see hydratedSignature).
   */
  const hydrateFromUrlFinished = currentSignature !== null && hydratedSignature === currentSignature;

  // Persist the HF token to sessionStorage on change so a refresh mid-flow doesn't force the user to
  // re-enter it for gated models. The token stays out of the URL (it's a secret).
  const setHfToken = useCallback((token: string) => {
    setHfTokenState(token);
    if (typeof window !== 'undefined') {
      try {
        if (token) {
          window.sessionStorage.setItem(HF_TOKEN_STORAGE_KEY, token);
        } else {
          window.sessionStorage.removeItem(HF_TOKEN_STORAGE_KEY);
        }
      } catch {
        // Storage unavailable (private mode / quota) — token just won't survive refresh.
      }
    }
  }, []);

  // Restore the stored token once on mount (in an effect so SSR/first client render both start '').
  useEffect(() => {
    const stored = readStoredHfToken();
    if (stored) {
      setHfTokenState(stored);
    }
    const remember = readRememberServicePassword();
    rememberServicePasswordRef.current = remember;
    setRememberServicePasswordState(remember);
  }, []);

  const shouldRememberServicePassword = useCallback(() => rememberServicePasswordRef.current, []);
  const setRememberServicePassword = useCallback((remember: boolean) => {
    rememberServicePasswordRef.current = remember;
    setRememberServicePasswordState(remember);
    writeRememberServicePassword(remember);
  }, []);

  const toggleModel = useCallback(
    (model: HuggingFaceModel) => {
      const isSelected = selectedModels.some((m) => m.id === model.id);
      // Compute the next selection from the closure, then drive both setters sequentially — never
      // nest one setter inside the other's updater (updaters must stay pure; React may re-run them).
      setSelectedModels(isSelected ? selectedModels.filter((m) => m.id !== model.id) : [...selectedModels, model]);
      if (isSelected) {
        // Deselecting: also drop any committed params so they can't linger in state or the URL.
        setModelParamsByModel(({ [model.id]: _removed, ...rest }) => rest);
      }
    },
    [selectedModels]
  );

  /**
   * True when the selection has no transformers weights for vLLM to load, so llama.cpp is the only
   * engine that can serve it. Derived from the selection rather than latched at pick time, so it
   * can't drift out of sync with the model actually selected.
   */
  const engineLockedToLlamaCpp = useMemo(
    () =>
      selectedModels.some((m) => {
        const compatibility = getModelCompatibility(m);
        return compatibility.supported && compatibility.engines === 'llamacpp-only';
      }),
    [selectedModels]
  );

  /**
   * Engine setter that enforces the lock above. The pickers are two steps apart and neither can see
   * the model's metadata, so without this a GGUF-only model could be switched to vLLM after
   * selection and fail at launch. The pickers also hide the impossible option, making this the
   * backstop rather than the only guard.
   */
  const setEngine = useCallback(
    (next: InferenceEngine) => {
      setEngineState(engineLockedToLlamaCpp ? 'llamacpp' : next);
    },
    [engineLockedToLlamaCpp]
  );

  // Selecting a GGUF-only model while vLLM is active has to correct the engine too — the lock only
  // guards future setEngine calls, not the value already in state.
  useEffect(() => {
    if (engineLockedToLlamaCpp && engine !== 'llamacpp') {
      setEngineState('llamacpp');
    }
  }, [engineLockedToLlamaCpp, engine]);

  /**
   * Single-model flow: make the selection exactly `[model]` (or clear it), pruning the committed
   * params of every model that's no longer selected. Clicking the already-selected model clears it.
   * Prevents stale launch settings from resurfacing when switching A → B → A: A's params are dropped
   * the moment A is deselected, not left lingering in `modelParamsByModel`.
   */
  const selectSingleModel = useCallback(
    (model: HuggingFaceModel) => {
      // Compute the next selection from the closure, then drive both setters sequentially — never
      // nest one setter inside the other's updater (updaters must stay pure; React may re-run them).
      const next = selectedModels.some((m) => m.id === model.id) ? [] : [model];
      const keep = new Set(next.map((m) => m.id));
      setSelectedModels(next);
      setModelParamsByModel((params) => Object.fromEntries(Object.entries(params).filter(([id]) => keep.has(id))));
    },
    [selectedModels]
  );

  const isModelSelected = useCallback(
    (modelId: string) => selectedModels.some((m) => m.id === modelId),
    [selectedModels]
  );

  const setParamsForModel = useCallback((modelId: string, params: ModelParameters) => {
    setModelParamsByModel((current) => ({ ...current, [modelId]: params }));
  }, []);

  // Read outside the callback so its dep list can stay on the individual query fields it actually
  // uses — depending on the whole `router.query` object would rebuild this (and every callback
  // memoized on it) far more often than the selection changes.
  const editSessionDuration = editSessionDurationFromQuery(router.query);

  const buildSelectionQuery = useCallback(
    (overrides?: SelectionOverrides): InferenceSelectionQuery => {
      const peerId = overrides?.peerId ?? selectedEnv?.nodeInfo.id;
      const envId = overrides?.envId ?? selectedEnv?.environment.id;
      const gpuSelection = overrides?.gpuSelection ?? selectedEnv?.gpuSelection;
      // A selection and its plan travel together: a selection override without a plan (an edit /
      // prolong carrying a running service's booked counts) must not inherit a stale pick's ids.
      const gpuPlan = overrides?.gpuSelection ? overrides.gpuPlan : (overrides?.gpuPlan ?? selectedEnv?.gpuPlan);
      const sizing = overrides?.sizing ?? selectedEnv?.sizing;
      const allParams = overrides?.modelParamsByModel ?? modelParamsByModel;
      const models = overrides?.models ?? selectedModels;
      // An explicit override wins (that is how the manage page passes the real window in), then the
      // edit URL, then context. See editSessionDurationFromQuery for why context cannot be trusted
      // here in edit mode.
      const editFlagValue = firstQueryValue(router.query.edit);
      const duration = overrides?.durationSeconds ?? editSessionDuration ?? jobDurationSeconds;
      const selectedEngine = overrides?.engine ?? engine;
      const templateId = overrides?.templateId ?? selectedTemplate?.id;
      const bucketId = overrides?.bucketId ?? selectedBucketId;

      const query: InferenceSelectionQuery = {};
      const modelIds = models.map((m) => m.id);
      if (modelIds.length > 0) {
        query.models = encodeModelIds(modelIds);
      }
      // Only carry params for models still selected — a model deselected after being configured must
      // not leak its params into the URL / launch payload.
      const params = Object.fromEntries(modelIds.filter((id) => allParams[id]).map((id) => [id, allParams[id]]));
      if (peerId) {
        query.peerId = peerId;
      }
      if (envId) {
        query.env = envId;
      }
      const gpus = encodeGpuSelection(gpuSelection);
      if (gpus) {
        query.gpus = gpus;
      }
      const plan = encodeGpuPlan(gpuPlan);
      if (plan) {
        query.plan = plan;
      }
      const res = encodeResourceSizing(sizing);
      if (res) {
        query.res = res;
      }
      query.engine = selectedEngine;
      if (duration > 0) {
        query.duration = String(duration);
      }
      if (templateId) {
        query.template = templateId;
      }
      if (bucketId) {
        query.bucket = bucketId;
      }
      const encodedParams = encodeModelParams(params);
      if (encodedParams) {
        query.params = encodedParams;
      }
      // Carry the edit flag forward so every step keeps its edit-mode behavior across navigations.
      if (editFlagValue) {
        query.edit = editFlagValue;
      }
      // Carry the target service id forward too — edit/prolong need it at the payment step to
      // stop/extend the running service.
      const serviceId = firstQueryValue(router.query.serviceId);
      if (serviceId) {
        query.serviceId = serviceId;
      }
      // Same reason as the two above: the payment step is where the relaunch re-stamps the service's
      // labels, and this hop is where the route stops being able to tell which model flow it was.
      const appType = firstQueryValue(router.query.appType);
      if (appType) {
        query.appType = appType;
      }
      return query;
    },
    [
      selectedModels,
      selectedEnv,
      jobDurationSeconds,
      engine,
      modelParamsByModel,
      selectedTemplate,
      selectedBucketId,
      editSessionDuration,
      router.query.edit,
      router.query.serviceId,
      router.query.appType,
    ]
  );

  /**
   * Rebuild the selection from the URL query params on a hard reload / deep link. Models come from
   * Hugging Face by id; the environment + node are re-resolved from the environments API by
   * peerId/env (mirrors the run-job flow). Best-effort — missing pieces just stay unselected, and
   * models vs. environment restore independently so one failure doesn't drop the other.
   */
  const hydrateFromQueryParams = useCallback(async () => {
    const q = router.query;
    // Pinned for the whole attempt: the restores below await, and a client-side nav can swap the URL
    // (and `hydratedSignatureRef`) mid-flight. Reading either live after the await would attribute
    // this attempt's outcome to the newer URL.
    const initiatingSignature = hydratedSignatureRef.current;
    const initiatingQueryKeys = Object.keys(q);
    const initiatingPathname = router.pathname;
    // Synchronous restores first — these never fail and don't depend on the network.
    const duration = Number(firstQueryValue(q.duration));
    if (Number.isFinite(duration) && duration > 0) {
      setJobDurationSeconds(duration);
    }
    // Reset to exactly what the URL carries (even when it carries nothing). The Provider is mounted
    // once and never remounts, so re-hydrating on a client-side nav must overwrite the prior
    // selection's params — not merge onto them. Otherwise switching to another service of the SAME
    // model id (whose Manage link carries no `params`) would leave the previous run's params live
    // under the colliding model-id key, and the manage page's dockerCmd seed (which refuses to
    // overwrite an already-set key) could never correct it.
    const restoredParams = decodeModelParams(q.params);
    setModelParamsByModel(restoredParams);
    // Restore the engine: the explicit `engine` param wins; else infer it from the committed params
    // (their `engine` discriminator); else fall back to the default. Keeps the config step's selector
    // and the launch command in sync on a refresh / deep link.
    const engineParam = firstQueryValue(q.engine);
    const paramEngine = Object.values(restoredParams)[0]?.engine;
    const restoredEngine: InferenceEngine =
      engineParam === 'vllm' || engineParam === 'llamacpp' ? engineParam : (paramEngine ?? DEFAULT_INFERENCE_ENGINE);
    // Raw setter: the lock is derived from selectedModels, which this same pass is still restoring,
    // so it would read stale here. The effect above corrects the engine once the models land — and
    // going through the guarded setter would put it in this callback's deps, whose identity tracks
    // selectedModels, re-triggering hydration.
    setEngineState(restoredEngine);
    // Plain id, not a secret (unlike templateEnvValues), and no async fetch needed (unlike
    // restoreTemplate) — restored synchronously so a template-restore failure can't discard it.
    setSelectedBucketId(firstQueryValue(q.bucket) ?? null);

    // Each restore reports whether it fully succeeded, so we can tell "URL carried a selection we
    // failed to rebuild" (a real error — don't bounce the user) from "URL had nothing to restore".
    const restoreModels = async (): Promise<boolean> => {
      const modelIds = decodeModelIds(q.models);
      if (modelIds.length === 0) {
        // Same reset rule as the params above: the Provider never remounts, so a nav whose URL carries
        // no models must CLEAR the selection, not keep the previous one. Otherwise opening a service
        // whose record has no recoverable model id (e.g. a malformed session) would show the
        // previously-managed service's model as if it were its own.
        setSelectedModels([]);
        return true;
      }
      const results = await Promise.allSettled(modelIds.map((id) => fetchHuggingFaceModel(id)));
      const models = results
        .filter((r): r is PromiseFulfilledResult<HuggingFaceModel> => r.status === 'fulfilled')
        .map((r) => r.value);
      if (models.length > 0) {
        setSelectedModels(models);
      }
      // All requested models must come back; a partial restore would silently drop the rest.
      return models.length === modelIds.length;
    };

    const restoreEnv = async (): Promise<boolean> => {
      const peerId = firstQueryValue(q.peerId);
      const envId = firstQueryValue(q.env);
      if (!peerId || !envId) {
        return true;
      }
      // A deep link can name any node. The pickers only ever offer ON_INFERENCE_NODES, so a URL
      // pointing elsewhere is treated as an unrestorable selection (surfaces the hydration error)
      // rather than silently reinstating an env the flow can't launch on.
      // TODO: remove this allowlist once community nodes are allowed to run inference services. Drop
      // this guard with it, or it keeps rejecting deep links to community-node envs that the pickers
      // have by then started offering.
      if (!isInferenceNode(peerId)) {
        return false;
      }
      const response = await axios.get<{ envs: NodeEnvironments[] }>(getApiRoute('environments'), {
        params: {
          filters: JSON.stringify({ id: { operator: 'eq', value: peerId } }),
          size: 1000,
        },
      });
      // `/envs` returns ONE row per environment, and every row of a node carries that node's peer id.
      // So the env has to be looked up across all of its rows: matching the peer id with `.find()`
      // returns row 0 alone, which restores only the node's FIRST environment and fails every other.
      const pairs = response.data.envs
        .filter((node) => node.id === peerId)
        .flatMap((node) => node.computeEnvironments.environments.map((environment) => ({ environment, node })));
      // The env id's suffix (after `-`) rotates per epoch, so a stored id goes stale. Match the exact
      // id when still present, else fall back to the stable prefix (the environment's real identity).
      const envPrefix = envId.split('-')[0];
      const found =
        pairs.find((pair) => pair.environment.id === envId) ??
        pairs.find((pair) => pair.environment.id.split('-')[0] === envPrefix);
      if (!found) {
        return false;
      }
      const { environment: foundEnv, node: foundNode } = found;
      setSelectedEnv({
        environment: foundEnv,
        gpuSelection: decodeGpuSelection(q.gpus) ?? {},
        gpuPlan: decodeGpuPlan(q.plan),
        sizing: decodeResourceSizing(q.res),
        nodeInfo: {
          currentAddrs: foundNode.currentAddrs,
          friendlyName: foundNode.friendlyName,
          id: foundNode.id,
          latestBenchmarkResults: foundNode.latestBenchmarkResults,
          multiaddrs: foundNode.multiaddrs,
        },
      });
      return true;
    };

    // Restore the selected app template (Templates flow) from its id. Best-effort, like models/env.
    const restoreTemplate = async (): Promise<boolean> => {
      const templateId = templateIdOf({ query: q, pathname: initiatingPathname });
      if (!templateId) {
        setSelectedTemplate(null);
        return true;
      }
      const templates = await fetchTemplates(getServiceTemplates);
      const template = findTemplateById(templates, templateId);
      if (!template) {
        return false;
      }
      setSelectedTemplate(template);
      return true;
    };

    const restoreNames = ['models', 'env', 'template'] as const;
    const outcomes = await Promise.allSettled([restoreModels(), restoreEnv(), restoreTemplate()]);
    // A rejected restore (network throw) or a resolved-but-incomplete restore (missing model/env)
    // both mean the URL described a selection we couldn't rebuild — flag it so the step guards show
    // a retry instead of silently bouncing the user back and discarding the URL selection.
    const failed = outcomes.some((o) => o.status === 'rejected' || o.value === false);
    outcomes.forEach((o) => {
      if (o.status === 'rejected') {
        console.error('Failed to hydrate part of the inference selection from URL:', o.reason);
      }
    });
    // A nav landed while we were awaiting: this attempt describes a URL the user has already left.
    // Drop it rather than stamping the tracking ref with the new signature (which would suppress the
    // new URL's own capture) or writing its outcome over the in-flight attempt's state.
    if (hydratedSignatureRef.current !== initiatingSignature) {
      return;
    }
    if (failed) {
      // Guard against spamming: only capture once per distinct URL signature (retries against the
      // same signature, or unrelated re-renders, must not re-fire this).
      if (hydrationFailedTrackedRef.current !== initiatingSignature) {
        hydrationFailedTrackedRef.current = initiatingSignature;
        const failedRestores = restoreNames.filter(
          (_name, index) => outcomes[index].status === 'rejected' || outcomes[index].value === false
        );
        captureError('inference_hydration_failed', new Error('hydrate_from_query_params_failed'), {
          stage: 'hydrate_from_query',
          failed_restores: failedRestores,
          // No `branch` here: hydration failing is exactly the case where the selection (and so the
          // template that distinguishes template-from-service) couldn't be restored. The query keys
          // present are the closest honest signal of which flow the dead link belonged to.
          query_keys: initiatingQueryKeys,
        });
      }
    }
    setHydrationFailed(failed);
    // Stamp the signature this attempt rebuilt the selection for — that, compared against the URL
    // being rendered, is what `hydrateFromUrlFinished` means.
    setHydratedSignature(initiatingSignature);
  }, [router.query, router.pathname, getServiceTemplates]);

  // Hydrate after the router is ready so query params are populated. Re-runs when the identifying
  // signature changes (a nav to a different selection) so client-side nav — where the Provider stays
  // mounted — re-hydrates instead of showing stale/empty context. The signature guard also absorbs
  // StrictMode's double mount and ignores within-flow param tweaks (same identity).
  useEffect(() => {
    if (!router.isReady) {
      return;
    }
    // A template restore fetches from the node — wait for the P2P node before hydrating, else the
    // fetch throws and the restore is (wrongly) flagged as failed. Non-template selections (models/
    // env, restored via HF/axios) don't wait. Returning before consuming the signature lets the
    // effect re-run and hydrate once p2pReady flips true.
    //
    // Unless the node failed to start at all: `isReady` never flips after an init error, so waiting on
    // it would hold every step page on a bare "Loading…" for the rest of the session, with no retry
    // offered (that lives behind `hydrationFailed`). Hydrate anyway and let the restore fail honestly.
    if (templateIdOf(router) && !p2pReady && !p2pError) {
      return;
    }
    const signature = signatureOf(router);
    if (hydratedSignatureRef.current === signature) {
      return;
    }
    hydratedSignatureRef.current = signature;
    if (router.query.models || router.query.peerId || templateIdOf(router)) {
      // Re-hydration (signature changed on a client-side nav). `hydrateFromUrlFinished` already reads
      // false for this URL — it is derived from `hydratedSignature`, which still names the previous
      // one — so step guards wait rather than judging the new URL against the old selection.
      setHydrationFailed(false);
      hydrateFromQueryParams();
    } else {
      // Nothing to restore: the empty selection is a correct description of this URL.
      setHydratedSignature(signature);
    }
    // `router.query` is read whole (through signatureOf) but deliberately NOT a dependency: only the
    // params below identify a different selection, and depending on the object would re-run this on
    // every within-flow param tweak (gpus/res/params/duration).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hydrateFromQueryParams,
    signatureOf,
    router.isReady,
    p2pReady,
    p2pError,
    router.query.models,
    router.query.peerId,
    router.query.env,
    router.query.serviceId,
    router.query.template,
    router.query.templateId,
    router.pathname,
  ]);

  // Retry a failed hydration: reset the finished/failed flags and re-run against the current URL.
  const retryHydration = useCallback(() => {
    if (!router.query.models && !router.query.peerId && !templateIdOf(router)) {
      return;
    }
    setHydrationFailed(false);
    // Back to "describes nothing" for the duration of the retry, so guards wait it out.
    setHydratedSignature(null);
    // Re-run against the current URL directly. Leave hydratedSignatureRef at the current signature
    // (the effect already set it) so the guard stays synced — clearing it would make a later
    // non-signature URL change (env/serviceId) re-trigger an unnecessary re-hydration.
    hydrateFromQueryParams();
    // `router` is read whole (through templateIdOf) but only these fields decide the guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    hydrateFromQueryParams,
    router.query.models,
    router.query.peerId,
    router.query.template,
    router.query.templateId,
    router.pathname,
  ]);

  const value = useMemo<InferenceContextType>(
    () => ({
      hostPortInputs,
      setHostPortInputs,
      hostPortErrors,
      setHostPortErrors,
      hostPortSectionError,
      setHostPortSectionError,
      isHostPortScopeSeeded,
      markHostPortsSeeded,
      resetHostPortsSeeded,
      selectedModels,
      setSelectedModels,
      toggleModel,
      selectSingleModel,
      isModelSelected,
      selectedEnv,
      setSelectedEnv,
      hfToken,
      setHfToken,
      servicePassword,
      setServicePassword,
      forgetServicePassword,
      rememberServicePassword,
      setRememberServicePassword,
      shouldRememberServicePassword,
      jobDurationSeconds,
      setJobDurationSeconds,
      engine,
      setEngine,
      engineLockedToLlamaCpp,
      modelParamsByModel,
      setParamsForModel,
      selectedTemplate,
      setSelectedTemplate,
      selectedBucketId,
      setSelectedBucketId,
      templateEnvValues,
      setTemplateEnvValues,
      clearSelection: () => {
        setHostPortInputs({});
        resetHostPortsSeeded();
        setSelectedModels([]);
        setSelectedEnv(null);
        setHfToken('');
        setServicePassword('');
        setJobDurationSeconds(0);
        // Raw setter: the selection is being emptied, so the lock no longer applies.
        setEngineState(DEFAULT_INFERENCE_ENGINE);
        setModelParamsByModel({});
        setSelectedTemplate(null);
        setSelectedBucketId(null);
        setTemplateEnvValues({});
      },
      hydrateFromUrlFinished,
      hydrationFailed,
      retryHydration,
      buildSelectionQuery,
    }),
    [
      hostPortInputs,
      setHostPortInputs,
      hostPortErrors,
      hostPortSectionError,
      isHostPortScopeSeeded,
      markHostPortsSeeded,
      resetHostPortsSeeded,
      selectedModels,
      toggleModel,
      selectSingleModel,
      isModelSelected,
      selectedEnv,
      hfToken,
      setHfToken,
      servicePassword,
      forgetServicePassword,
      rememberServicePassword,
      setRememberServicePassword,
      shouldRememberServicePassword,
      jobDurationSeconds,
      engine,
      setEngine,
      engineLockedToLlamaCpp,
      modelParamsByModel,
      setParamsForModel,
      selectedTemplate,
      selectedBucketId,
      templateEnvValues,
      setTemplateEnvValues,
      hydrateFromUrlFinished,
      hydrationFailed,
      retryHydration,
      buildSelectionQuery,
    ]
  );

  return <InferenceContext.Provider value={value}>{children}</InferenceContext.Provider>;
};

export const useInferenceContext = () => {
  const context = useContext(InferenceContext);
  if (!context) {
    throw new Error('useInferenceContext must be used within a InferenceProvider');
  }
  return context;
};
