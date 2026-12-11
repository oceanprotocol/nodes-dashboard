import Button from '@/components/button/button';
import Card from '@/components/card/card';
import { useVllmModelTag } from '@/components/hooks/use-vllm-model-tag';
import Input from '@/components/input/input';
import Select from '@/components/input/select';
import Slider from '@/components/slider/slider';
import Switch from '@/components/switch/switch';
import TabBar from '@/components/tab-bar/tab-bar';
import { useInferenceContext } from '@/context/inference-context';
import { customParamsToJson, parseCustomParamsJson } from '@/services/custom-params-json';
import {
  buildModelDefaults,
  fetchHuggingFaceModelConfig,
  getModelShortName,
  HuggingFaceAuthError,
  INFERENCE_ENGINE_OPTIONS,
  isGenerativePipeline,
  mapQuantization,
  MODEL_PARAM_BOUNDS,
} from '@/services/huggingface-service';
import { VLLM_TAG } from '@/services/inference-launch';
import { firstQueryValue } from '@/services/inference-url';
import { getArchitectureIncompatibility, isGgufOnlyModel } from '@/services/model-compatibility';
import {
  bookedVramGb,
  customModelSizing,
  maxFittingContext,
  SIZING_CONTEXT_QUERY_KEY,
  sizingContextFromQuery,
} from '@/services/vram-estimate';
import {
  CustomParam,
  HuggingFaceModelConfig,
  InferenceEngine,
  KvCacheDtype,
  LlamaCppParameters,
  ModelDtype,
  ModelParameters as ModelParametersType,
  ModelQuantization,
  TOOL_CALL_PARSERS,
  ToolCallParser,
  VllmParameters,
} from '@/types/huggingface';
import { formatGpuLayouts, planGpuCount, validatePlanFor } from '@/utils/env-resources';
import AddIcon from '@mui/icons-material/Add';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import ExpandLessIcon from '@mui/icons-material/ExpandLess';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import { CircularProgress, Collapse, Tooltip } from '@mui/material';
import cx from 'classnames';
import { useFormik } from 'formik';
import { useRouter } from 'next/router';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import styles from './model-parameters.module.css';

const quantizationOptions: { label: string; value: ModelQuantization }[] = [
  { label: 'None (bf16)', value: 'none' },
  { label: 'FP8', value: 'fp8' },
  { label: 'AWQ', value: 'awq' },
  { label: 'GPTQ', value: 'gptq' },
];

const dtypeOptions: { label: string; value: ModelDtype }[] = [
  { label: 'auto', value: 'auto' },
  { label: 'bfloat16', value: 'bfloat16' },
  { label: 'float16', value: 'float16' },
  { label: 'float32', value: 'float32' },
];

const kvCacheDtypeOptions: { label: string; value: KvCacheDtype }[] = [
  { label: 'auto', value: 'auto' },
  { label: 'fp8', value: 'fp8' },
];

function automaticVllmTagLabel(modelTag: string | null): string {
  return `Automatic (${modelTag ?? VLLM_TAG})`;
}

/**
 * Keep Automatic first, then the configured stable version and the verified model tag (if vLLM has
 * published one). An existing off-list tag is preserved on top so editing an older service never
 * loses its runtime selection.
 */
function buildVllmTagOptions(
  modelId: string,
  currentTag: string,
  modelTag: string | null
): { label: string; value: string }[] {
  const options = [{ label: automaticVllmTagLabel(modelTag), value: '' }];
  const seen = new Set(options.map(({ value }) => value));
  if (VLLM_TAG && !seen.has(VLLM_TAG)) {
    options.push({ label: `${VLLM_TAG} (current default)`, value: VLLM_TAG });
    seen.add(VLLM_TAG);
  }
  if (modelTag && !seen.has(modelTag)) {
    options.push({ label: `${modelTag} (${getModelShortName(modelId)})`, value: modelTag });
    seen.add(modelTag);
  }
  if (currentTag && !seen.has(currentTag)) {
    return [{ label: `${currentTag} (current)`, value: currentTag }, ...options];
  }
  return options;
}

/** Resolve Automatic only after the exact model-derived tag has been verified on Docker Hub. */
function resolveAutomaticVllmTag(values: ModelParametersType, modelTag: string | null): ModelParametersType {
  return values.engine === 'vllm' && !values.vllmTag && modelTag ? { ...values, vllmTag: modelTag } : values;
}

// Options come from the shared registry subset in @/types/huggingface — kept there so the type and
// the picker can't drift apart. Widened from the readonly `as const` tuple to what Select expects.
const toolParserOptions: { label: string; value: ToolCallParser }[] = TOOL_CALL_PARSERS.map(({ label, value }) => ({
  label,
  value,
}));

/** Field label with an info-icon tooltip describing what the flag does. */
function labelWithInfo(label: string, tooltip: string, bold = false): React.ReactNode {
  return (
    <div className={styles.labelWithInfo}>
      {bold ? <strong className={styles.switchLabel}>{label}</strong> : label}
      <Tooltip title={tooltip}>
        <InfoOutlinedIcon className="textAccent1" fontSize="small" />
      </Tooltip>
    </div>
  );
}

// Formik error shape: flat fields carry a string; customParams carries a per-row array (Formik
// renders `errors.customParams[i].key`). Typed loosely so both can coexist on one errors object.
type ParamErrors = Record<string, unknown>;

// Custom params (extra launch flags): the only rule is non-empty, unique keys. Values are free-form.
// Uniqueness is checked on the flag the key normalizes to, so `dtype` and `--dtype` collide — they'd
// otherwise emit the same flag twice. Shared by both engines. Writes onto the passed errors object.
function validateCustomParams(v: ModelParametersType, errors: ParamErrors): void {
  const seen = new Map<string, number>();
  const paramErrors: { key?: string }[] = [];
  v.customParams.forEach((param, index) => {
    const trimmed = param.key.trim().replace(/^-+/, '');
    if (!trimmed) {
      paramErrors[index] = { key: 'Key is required.' };
    } else if (seen.has(trimmed)) {
      paramErrors[index] = { key: 'Duplicate key.' };
    } else {
      seen.set(trimmed, index);
    }
  });
  if (paramErrors.some(Boolean)) {
    errors.customParams = paramErrors;
  }
}

// `contextCeiling` is the model's reported max (null when HF reports none → free optional input).
// `contextFloor` is the effective lower bound. Passed in because they're component state, not static.
function validateParams(
  v: ModelParametersType,
  contextCeiling: number | null,
  contextFloor: number,
  bookedGpus: number
): ParamErrors {
  const errors: ParamErrors = {};
  if (!v.servedModelName.trim()) {
    errors.servedModelName = 'Required.';
  }

  if (v.engine === 'llamacpp') {
    if (!v.ggufRepo.trim()) {
      errors.ggufRepo = 'Required: the GGUF repo llama.cpp pulls the model from.';
    }
    // Optional: blank/null lets llama.cpp use the model's trained context. A pinned value clears the floor.
    if (v.contextLength != null && v.contextLength < contextFloor) {
      errors.contextLength = `Must be at least ${contextFloor} (or leave blank to use the model default).`;
    }
    if (!Number.isInteger(v.gpuLayers) || v.gpuLayers < -1) {
      errors.gpuLayers = 'Must be -1 (all layers), 0 (CPU only), or a positive layer count.';
    }
  } else {
    // Optional: blank/null lets vLLM derive the length. A pinned value must clear the floor and (when
    // the model reports a ceiling) stay within it.
    if (v.maxContext != null) {
      if (v.maxContext < contextFloor) {
        errors.maxContext = `Must be at least ${contextFloor} (or leave blank to let vLLM decide).`;
      } else if (contextCeiling != null && v.maxContext > contextCeiling) {
        errors.maxContext = `Must be at most ${contextCeiling}, the model's context limit.`;
      }
    }
    // GPU memory must stay within bounds — the floor is > 0 (0 = no VRAM claimed, rejected).
    const gpuMin = MODEL_PARAM_BOUNDS.gpuMemoryUtilization.min;
    const gpuMax = MODEL_PARAM_BOUNDS.gpuMemoryUtilization.max;
    if (v.gpuMemoryUtilization < gpuMin || v.gpuMemoryUtilization > gpuMax) {
      errors.gpuMemoryUtilization = `Must be between ${gpuMin} and ${gpuMax}.`;
    }
    // vLLM shards across exactly tensor-parallel-size cards: more than were booked exits at startup, and
    // fewer leaves the rest billed and idle. So with several GPUs booked it must equal the booked count;
    // null/1 is valid only on a single-GPU booking.
    const tp = v.tensorParallelSize ?? 1;
    if (!Number.isInteger(tp) || tp < 1) {
      errors.tensorParallelSize = 'Must be a whole number of GPUs (1 or more).';
    } else if (tp > Math.max(bookedGpus, 1)) {
      errors.tensorParallelSize = `Only ${bookedGpus} GPU${bookedGpus === 1 ? '' : 's'} booked, so the model can't shard across more.`;
    } else if (bookedGpus > 1 && tp !== bookedGpus) {
      errors.tensorParallelSize = `${bookedGpus} GPUs are booked, so set this to ${bookedGpus} — vLLM would leave the other ${bookedGpus - tp} idle but billed. Or go back and book ${tp}.`;
    }
    if (v.toolCalling && !v.toolCallParser) {
      errors.toolCallParser = 'Pick a parser. Tool calling breaks at runtime without one.';
    }
  }

  validateCustomParams(v, errors);
  return errors;
}

type ModelParametersProps = {
  modelId: string;
  defaultOpen?: boolean;
};

/** Imperative handle for parent-driven actions on a model card. */
export type ModelParametersHandle = {
  /** Validate the card's form and return its params, or null when invalid. */
  validateAndGet: () => Promise<ModelParametersType | null>;
  /** Re-fetch HF defaults and reset the form to them (e.g. after the shared token changes). */
  reloadDefaults: () => void;
};

const ModelParameters = forwardRef<ModelParametersHandle, ModelParametersProps>(function ModelParameters(
  { modelId, defaultOpen = false },
  ref
) {
  const { hfToken, selectedModels, modelParamsByModel, engine, setEngine, engineLockedToLlamaCpp, selectedEnv } =
    useInferenceContext();

  // A GGUF-only model has no weights vLLM can load, so offering it would only produce a failed
  // launch. The context enforces this too; hiding the option is what makes the constraint visible.
  const engineOptions = useMemo(
    () =>
      engineLockedToLlamaCpp
        ? INFERENCE_ENGINE_OPTIONS.filter((o) => o.value === 'llamacpp')
        : INFERENCE_ENGINE_OPTIONS,
    [engineLockedToLlamaCpp]
  );

  // GPUs booked on the resources step (which runs before this one). This is the ceiling for tensor
  // parallelism — sharding across more GPUs than were booked makes vLLM exit at startup. 1 or fewer
  // means there's nothing to shard, so the field is hidden and the flag is never emitted.
  // The planned width when the pick carries one (always a single GPU group); otherwise the booked
  // units, which a picked selection also holds in one group.
  const bookedGpus = useMemo(
    () =>
      selectedEnv?.gpuPlan
        ? planGpuCount(selectedEnv.gpuPlan)
        : Object.values(selectedEnv?.gpuSelection ?? {}).reduce((sum, count) => sum + count, 0),
    [selectedEnv?.gpuPlan, selectedEnv?.gpuSelection]
  );
  // `config` = LATEST fetched facts (drives locked ceiling/quant + tool visibility). `defaultsConfig`
  // = baseline the form defaults build from — frozen except on first load and explicit "Reload
  // defaults", so a revision-blur refresh updates facts without reinitializing formik and wiping edits.
  const [config, setConfig] = useState<HuggingFaceModelConfig | null>(null);
  const [defaultsConfig, setDefaultsConfig] = useState<HuggingFaceModelConfig | null>(null);
  const [loading, setLoading] = useState(true);
  // 'none' = no token needed / loaded ok; 'missing' = gated, no token supplied; 'rejected' = token invalid.
  const [authState, setAuthState] = useState<'none' | 'missing' | 'rejected'>('none');
  const [loadError, setLoadError] = useState<string | null>(null);
  // Feedback for the explicit "Reload defaults" action (initial load stays silent beyond the spinner).
  const [reloadStatus, setReloadStatus] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  // Raw GPU-layers text while the field is being typed in (null otherwise) — see its onChange.
  const [gpuLayersDraft, setGpuLayersDraft] = useState<string | null>(null);
  const [customParamsMode, setCustomParamsMode] = useState<'rows' | 'json'>('rows');
  const [customParamsJson, setCustomParamsJson] = useState('');
  const [customParamsJsonError, setCustomParamsJsonError] = useState<string | null>(null);
  const [customParamsJsonTouched, setCustomParamsJsonTouched] = useState(false);
  // The params last written from the JSON editor. Any other value means the form was reset from
  // outside (engine switch, reload defaults), so the editor text is regenerated from it.
  const jsonParamsRef = useRef<CustomParam[] | null>(null);

  // Derived, not state: it's a pure function of the loaded config, so it can't go stale against it.
  const architectureWarning = getArchitectureIncompatibility(config?.architecture);

  const [open, setOpen] = useState(defaultOpen);
  // Sequence number of the most recently STARTED config fetch. Only the two callers that keep the
  // returned cleanup can cancel via it, and neither reloadDefaults nor handleRevisionBlur does — so
  // without this a slow earlier request (revision blur) can resolve after a newer one (Reload
  // defaults) and overwrite `config` with the wrong revision's facts, which architectureWarning and
  // the locked ceiling/quant then read.
  const requestSeqRef = useRef(0);

  const loadConfig = useCallback(
    ({
      revision,
      onLoaded,
      isReload,
      resetDefaults,
    }: {
      revision?: string;
      onLoaded?: (config: HuggingFaceModelConfig | null) => void;
      isReload: boolean;
      // Also refresh the baseline the form defaults are built from. Set for the initial load and an
      // explicit reload; left false for a revision-blur refresh so the user's edits aren't reset.
      resetDefaults: boolean;
    }) => {
      let cancelled = false;
      const requestId = ++requestSeqRef.current;
      // Unmounted, or a later fetch has already started — either way this result is no longer current.
      const superseded = () => cancelled || requestId !== requestSeqRef.current;
      setLoading(true);
      setLoadError(null);
      if (isReload) {
        setReloadStatus('loading');
      }
      fetchHuggingFaceModelConfig(modelId, hfToken, revision)
        .then((result) => {
          if (superseded()) {
            return;
          }
          setConfig(result);
          if (resetDefaults) {
            setDefaultsConfig(result);
          }
          setAuthState('none');
          setReloadStatus(isReload ? 'success' : 'idle');
          onLoaded?.(result);
        })
        .catch((error: unknown) => {
          if (superseded()) {
            return;
          }
          if (error instanceof HuggingFaceAuthError) {
            // Gated/private — distinguish "no token yet" from "token supplied but rejected".
            setAuthState(error.tokenProvided ? 'rejected' : 'missing');
            setReloadStatus(isReload ? 'error' : 'idle');
          } else {
            setConfig(null);
            if (resetDefaults) {
              setDefaultsConfig(null);
            }
            setLoadError('Could not load model defaults from Hugging Face. Using generic defaults.');
            setReloadStatus(isReload ? 'error' : 'idle');
            onLoaded?.(null);
          }
        })
        .finally(() => {
          // A superseded request must not clear the spinner — the newer one is still in flight.
          if (!superseded()) {
            setLoading(false);
          }
        });
      return () => {
        cancelled = true;
      };
    },
    [hfToken, modelId]
  );

  // Keeps the latest loadConfig reachable from the mount-only effect below without making it a
  // dependency of it.
  const loadConfigRef = useRef(loadConfig);
  useEffect(() => {
    loadConfigRef.current = loadConfig;
  }, [loadConfig]);

  // Initial load only. Reloads happen via the explicit "Reload defaults" button — typing the token
  // must NOT auto-refetch, which would reset the baseline and wipe uncommitted edits.
  //
  // Mount-only on purpose. Taking `loadConfig` as a dependency (its identity changes with hfToken)
  // made a keystroke in the token field re-run this effect, which fires the previous run's cleanup
  // and cancels the in-flight initial request — while the guard that used to sit here then blocked
  // any replacement. The result was a card stuck on its spinner forever, because a cancelled request
  // deliberately doesn't clear `loading`. With an empty dep array the cleanup only runs on unmount.
  useEffect(() => loadConfigRef.current({ isReload: false, resetDefaults: true }), []);

  // Editing the token invalidates the last reload result — clear transient feedback so a stale
  // "reloaded"/"rejected" notice doesn't linger.
  useEffect(() => {
    setReloadStatus('idle');
  }, [hfToken]);

  // Model's own reported max context, used verbatim — NEVER raised above its real capability. null
  // when HF reports nothing: the field goes free/blank and launch omits --max-model-len (vLLM derives it).
  const contextCeiling = useMemo(() => config?.maxContext ?? null, [config?.maxContext]);

  // Effective lower bound for max-context. Normally the static floor, but a model whose reported max
  // is BELOW the floor lowers it to that max — so the range collapses to the single value the model
  // accepts (see MODEL_PARAM_BOUNDS). No ceiling → nominal floor applies to a pinned value.
  const contextFloor = useMemo(
    () =>
      contextCeiling != null
        ? Math.min(MODEL_PARAM_BOUNDS.maxContext.min, contextCeiling)
        : MODEL_PARAM_BOUNDS.maxContext.min,
    [contextCeiling]
  );
  const lockedQuant = useMemo(() => mapQuantization(config?.quantizationMethod ?? null), [config?.quantizationMethod]);

  // Tool calling only applies to generative chat pipelines whose template references tools.
  const pipelineTag = useMemo(
    () => selectedModels.find((m) => m.id === modelId)?.pipelineTag,
    [selectedModels, modelId]
  );
  const isGenerative = isGenerativePipeline(pipelineTag);
  const showTools = isGenerative && !!config?.supportsTools;

  // Derive the model-specific tag from the HF model name and verify that exact tag on Docker Hub.
  const { modelTag: discoveredVllmTag, loading: modelTagLoading } = useVllmModelTag(modelId, engine === 'vllm');

  // The context the env step sized the booking for (`ctx`, see SIZING_CONTEXT_QUERY_KEY) pre-fills Max
  // context on a first visit, so the defaults match the GPUs the picker listed. A package — handed off
  // (`pkg`) or being edited as a quick-start service (`appType=default-model`) — was sized from its own
  // declared requirement, so the estimate's fit check is skipped for it.
  const router = useRouter();
  const sizingContext = sizingContextFromQuery(router.query[SIZING_CONTEXT_QUERY_KEY]);
  const isPackageHandoff =
    !!firstQueryValue(router.query.pkg) || firstQueryValue(router.query.appType) === 'default-model';

  // Prefill from committed/restored context params (else HF-derived defaults). Keyed on this model's
  // params so an unrelated model's commit doesn't reinitialize this card. Defaults spread underneath
  // so a params object from an older URL lacking newer fields is completed, not left partial. The
  // committed params are only merged when they match the SELECTED engine — switching engine drops the
  // old branch's fields and starts from that engine's fresh defaults (their shapes don't overlap).
  const committedParams = modelParamsByModel[modelId];
  const modelEntry = selectedModels.find((m) => m.id === modelId);
  const ggufOnly = !!modelEntry && isGgufOnlyModel(modelEntry);
  const initialValues = useMemo(() => {
    const defaults = buildModelDefaults(defaultsConfig, modelId, engine, ggufOnly, bookedGpus > 0);
    if (committedParams && committedParams.engine === engine) {
      return { ...defaults, ...committedParams } as ModelParametersType;
    }
    if (defaults.engine === 'vllm' && sizingContext !== null) {
      const ceiling = defaultsConfig?.maxContext ?? null;
      return { ...defaults, maxContext: ceiling !== null ? Math.min(sizingContext, ceiling) : sizingContext };
    }
    return defaults;
  }, [committedParams, defaultsConfig, modelId, engine, ggufOnly, bookedGpus, sizingContext]);

  // Checks the launch settings against the booked GPUs with the same per-width estimate the env picker
  // shows (customModelSizing). Only a booked width the model's heads can't split across is an `error`
  // (vLLM refuses to start); a VRAM misfit is a `warning`, never blocking, since it rests on an estimate.
  // Context, precision, quantization and the memory share all move the estimate, so this re-runs on every
  // edit. A misfit names the largest context that would fit, or says none does with these settings.
  const selectedModel = selectedModels.find((m) => m.id === modelId);
  const fitCheck = useCallback(
    (values: ModelParametersType): { error: string | null; warning: string | null } => {
      const ok = { error: null, warning: null };
      if (values.engine !== 'vllm' || isPackageHandoff || !selectedModel || !selectedEnv || bookedGpus < 1) {
        return ok;
      }
      const sizingFor = (params: ModelParametersType) =>
        customModelSizing({ model: selectedModel, config, params, engine: 'vllm' });
      const sizing = sizingFor(values);
      if (sizing.widths && !sizing.widths.includes(bookedGpus)) {
        return {
          error: `This model's attention heads don't split across ${bookedGpus} GPUs (it can use ${sizing.widths.join(', ')}), so vLLM would refuse to start. Go back and book one of those counts.`,
          warning: null,
        };
      }
      const plan = selectedEnv.gpuPlan;
      if (!sizing.requirement || !plan) {
        return ok;
      }
      const fits = (params: ModelParametersType) => {
        const requirement = sizingFor(params).requirement;
        return (
          !requirement ||
          validatePlanFor({ environment: selectedEnv.environment, demand: { kind: 'vram', requirement }, plan }).ok
        );
      };
      if (fits(values)) {
        return ok;
      }
      const booked = bookedVramGb(selectedEnv.environment, selectedEnv.gpuSelection);
      const gpus = `the ${bookedGpus} booked GPU${bookedGpus === 1 ? '' : 's'}${booked === null ? '' : ` (${Math.floor(booked)} GB)`}`;
      const need = formatGpuLayouts(sizing.requirement);
      const ceiling = contextCeiling ?? Math.max(values.maxContext ?? 0, contextFloor);
      const fittingContext = maxFittingContext(
        (tokens) => fits({ ...values, maxContext: tokens }),
        contextFloor,
        ceiling
      );
      return {
        error: null,
        warning:
          fittingContext !== null
            ? `May not fit ${gpus} at this context: estimated to need ${need}. Lowering Max context to ${fittingContext} or less, or booking more GPUs, should fit. You can still continue.`
            : `May not fit ${gpus} with these settings at any context: estimated to need ${need}. A quantized variant, FP8 quantization or more GPUs should fit. You can still continue.`,
      };
    },
    [isPackageHandoff, selectedModel, selectedEnv, bookedGpus, config, contextCeiling, contextFloor]
  );

  const formik = useFormik<ModelParametersType>({
    enableReinitialize: true,
    initialValues,
    validate: (v) => {
      const errors = validateParams(v, contextCeiling, contextFloor, bookedGpus);
      const widthError = fitCheck(v).error;
      if (widthError) {
        errors.gpuWidth = widthError;
      }
      return errors;
    },
    onSubmit: () => {},
  });
  // Shown as soon as it applies, not only after a submit: the error explains why Continue is blocked,
  // the warning that the estimate expects the launch to run out of GPU memory.
  const fit = useMemo(() => fitCheck(formik.values), [fitCheck, formik.values]);

  // Show a field error only once the user has touched it. Typed loosely (string) because the field
  // set differs per engine branch — the form values are a discriminated union.
  const errorFor = (field: string) =>
    (formik.touched as Record<string, unknown>)[field]
      ? ((formik.errors as Record<string, unknown>)[field] as string | undefined)
      : undefined;

  // Per-row custom-param key error (Formik nests these as errors.customParams[i].key).
  const customParamKeyError = (index: number): string | undefined => {
    const rowErrors = formik.errors.customParams as { key?: string }[] | undefined;
    const rowTouched = (formik.touched.customParams as { key?: boolean }[] | undefined)?.[index];
    return rowTouched?.key ? rowErrors?.[index]?.key : undefined;
  };

  const addCustomParam = () => {
    formik.setFieldValue('customParams', [...formik.values.customParams, { key: '', value: '' }]);
  };

  const removeCustomParam = (index: number) => {
    formik.setFieldValue(
      'customParams',
      formik.values.customParams.filter((_, i) => i !== index)
    );
  };

  const switchToJsonMode = () => {
    if (customParamsMode === 'json') {
      return;
    }
    jsonParamsRef.current = formik.values.customParams;
    setCustomParamsJson(customParamsToJson(formik.values.customParams));
    setCustomParamsJsonError(null);
    setCustomParamsJsonTouched(false);
    setCustomParamsMode('json');
  };

  const switchToRowsMode = () => {
    if (customParamsJsonError) {
      setCustomParamsJsonTouched(true);
      return;
    }
    setCustomParamsMode('rows');
  };

  const handleCustomParamsJsonChange = (text: string) => {
    setCustomParamsJson(text);
    const result = parseCustomParamsJson(text);
    if ('error' in result) {
      setCustomParamsJsonError(result.error);
      return;
    }
    setCustomParamsJsonError(null);
    jsonParamsRef.current = result.params;
    formik.setFieldValue('customParams', result.params);
  };

  useEffect(() => {
    if (customParamsMode !== 'json' || formik.values.customParams === jsonParamsRef.current) {
      return;
    }
    jsonParamsRef.current = formik.values.customParams;
    setCustomParamsJson(customParamsToJson(formik.values.customParams));
    setCustomParamsJsonError(null);
  }, [customParamsMode, formik.values.customParams]);

  // JSON mode has no per-row inputs, so key errors are listed under the editor by key name.
  const customParamsJsonErrorText = (): string | undefined => {
    if (customParamsJsonError) {
      return customParamsJsonTouched ? customParamsJsonError : undefined;
    }
    const rowErrors = (formik.errors.customParams as { key?: string }[] | undefined) ?? [];
    const messages = rowErrors.flatMap((rowError, index) =>
      rowError?.key ? [`${formik.values.customParams[index]?.key.trim() || '(empty key)'}: ${rowError.key}`] : []
    );
    return messages.length > 0 ? messages.join(' ') : undefined;
  };

  // Re-fetch HF defaults for the current token + pinned revision, then reset the form to them. The
  // entered revision (vLLM only) is preserved — buildDefaults blanks it, but it's what we just
  // fetched against. Rebuilds defaults for the ACTIVE engine so a reload keeps the right branch.
  const reloadDefaults = () => {
    const requestEngine = formik.values.engine;
    const revision = requestEngine === 'vllm' ? formik.values.revision : undefined;
    loadConfig({
      revision,
      onLoaded: (result) => {
        // Only reset the form when defaults actually loaded; on failure keep the user's values.
        if (result) {
          // requestEngine, not the live one: `revision` was captured for it, so building defaults for
          // anything else would merge a vLLM field into a llama.cpp value set.
          const defaults = buildModelDefaults(result, modelId, requestEngine, ggufOnly, bookedGpus > 0);
          // `revision` is only set for vLLM, so `defaults` is the vLLM branch here — but TS can't
          // correlate the two, so re-assert the union type on the merged values.
          const values = (revision ? { ...defaults, revision } : defaults) as ModelParametersType;
          formik.resetForm({ values });
        }
      },
      isReload: true,
      resetDefaults: true,
    });
  };

  // Pinning a new revision refreshes model facts (locked ceiling/quant) without touching edits —
  // resetDefaults=false keeps the form baseline frozen so formik doesn't reinitialize. vLLM only
  // (llama.cpp serves a GGUF by repo:quant and has no revision field).
  const handleRevisionBlur = () => {
    loadConfig({
      revision: formik.values.engine === 'vllm' ? formik.values.revision : undefined,
      isReload: false,
      resetDefaults: false,
    });
  };

  // Validate on demand (parent submit); return values only when the form is clean, open the card on error.
  useImperativeHandle(
    ref,
    () => ({
      validateAndGet: async () => {
        if (customParamsMode === 'json' && customParamsJsonError) {
          setCustomParamsJsonTouched(true);
          setOpen(true);
          return null;
        }
        const errors = await formik.validateForm();
        if (Object.keys(errors).length > 0) {
          // Mark every errored field touched so its message shows. customParams errors are a per-row
          // array — mirror that shape so Formik surfaces each row's key error.
          const touched = Object.keys(errors).reduce<Record<string, unknown>>((acc, key) => {
            if (key === 'customParams' && Array.isArray(errors.customParams)) {
              acc.customParams = (errors.customParams as unknown[]).map((rowError) => (rowError ? { key: true } : {}));
            } else {
              acc[key] = true;
            }
            return acc;
          }, {});
          formik.setTouched(touched, false);
          setOpen(true);
          return null;
        }
        return resolveAutomaticVllmTag(formik.values, discoveredVllmTag);
      },
      reloadDefaults,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [formik, discoveredVllmTag, customParamsMode, customParamsJsonError]
  );

  // Unset vLLM tool params for a model that doesn't support them (llama.cpp has no tool-parser field).
  //
  // Waits for `config` to land first. `showTools` reads `config.supportsTools`, which is null until the
  // HF fetch resolves — so before it does, "not yet known" looked identical to "not supported" and this
  // effect destroyed restored values that were about to become valid again. On an Edit re-entry (params
  // hydrated from the URL) that silently turned a quickstart package's `toolCalling: true` /
  // `toolCallParser: 'hermes'` into false/null, and the relaunched service stopped serving tool calls.
  // A model that genuinely lacks tool support still gets cleared — one fetch later, when we know.
  useEffect(() => {
    if (formik.values.engine !== 'vllm' || !config) {
      return;
    }
    if (!showTools && (formik.values.toolCalling || formik.values.toolCallParser)) {
      formik.setValues({ ...formik.values, toolCalling: false, toolCallParser: null });
    }
  }, [showTools, formik, config]);

  // Keep the shard width on the booking: going back and re-booking fewer GPUs would otherwise leave an
  // impossible width behind (the field hides below 2 GPUs, so the user couldn't even see it), and a
  // multi-GPU booking with no width set would shard across one card and bill the rest idle. A width a
  // preset or the user set on the same booking is left alone — validation flags a mismatch.
  useEffect(() => {
    if (formik.values.engine !== 'vllm') {
      return;
    }
    const tp = formik.values.tensorParallelSize;
    if (tp != null && tp > bookedGpus) {
      formik.setFieldValue('tensorParallelSize', bookedGpus > 1 ? bookedGpus : null);
    } else if (tp == null && bookedGpus > 1) {
      formik.setFieldValue('tensorParallelSize', bookedGpus);
    }
  }, [bookedGpus, formik]);

  // vLLM cold launch flags — how the server loads and runs the raw HF weights. `v` is the narrowed
  // vLLM branch of the form values (writes still go through formik by field name).
  const renderVllmFlags = (v: VllmParameters) => (
    <div className={styles.subsection}>
      <div>
        <h4>vLLM launch flags</h4>
        <div className="textSecondary">Fixed when the model starts. Changing them requires a restart</div>
      </div>
      <div className={styles.grid}>
        <div className={styles.column}>
          <Input
            size="sm"
            errorText={errorFor('servedModelName')}
            hint="--served-model-name"
            label={labelWithInfo(
              'Served model name',
              'The name the running model answers to. Clients put this in the request `model` field and it shows in the model dropdown. A routing label only; if wrong, clients can’t address the model.'
            )}
            name="servedModelName"
            onBlur={formik.handleBlur}
            onChange={formik.handleChange}
            placeholder="model"
            type="text"
            value={v.servedModelName}
          />
          {contextCeiling != null ? (
            <Slider
              errorText={errorFor('maxContext')}
              hint="--max-model-len"
              label={labelWithInfo(
                `Max context - ${v.maxContext ?? contextCeiling}`,
                'Max tokens (input + output combined) per request. Clients can’t exceed it. Higher handles longer documents but uses more VRAM for the KV cache. Ceiling comes from the model’s own config.'
              )}
              max={contextCeiling}
              min={contextFloor}
              name="maxContext"
              onChange={(_, value) => formik.setFieldValue('maxContext', value)}
              step={1024}
              topRight={`${contextFloor} - ${contextCeiling}`}
              value={v.maxContext ?? contextCeiling}
              valueLabelFormat={(value) => String(value)}
            />
          ) : (
            // Hugging Face reported no context length — offer a free, optional input. Blank means
            // vLLM derives the length from the model config at launch (--max-model-len omitted).
            <Input
              size="sm"
              errorText={errorFor('maxContext')}
              hint="--max-model-len"
              label={labelWithInfo(
                'Max context',
                'Max tokens (input + output combined) per request. Leave blank to let vLLM derive it from the model’s own config; set a number to pin it explicitly.'
              )}
              name="maxContext"
              onBlur={formik.handleBlur}
              onChange={(e) => {
                const raw = e.target.value.trim();
                formik.setFieldValue('maxContext', raw === '' ? null : Number(raw));
              }}
              placeholder="Auto (vLLM decides)"
              type="number"
              value={v.maxContext ?? ''}
            />
          )}
          <Select<ModelQuantization>
            size="sm"
            disabled={!!lockedQuant}
            hint={lockedQuant ? 'Locked by model: already quantized' : '--quantization'}
            label={labelWithInfo(
              'Quantization',
              'Compress model weights to a smaller numeric format to save VRAM. none = full precision (bf16); fp8/awq/gptq = smaller, often faster, slight quality tradeoff. Locked when the model ships pre-quantized. FP8 needs H100+ hardware.'
            )}
            name="quantization"
            onChange={formik.handleChange}
            options={quantizationOptions}
            value={v.quantization}
          />
          <Select<ModelDtype>
            size="sm"
            hint="--dtype"
            label={labelWithInfo(
              'dtype',
              'Numeric precision for the model’s math when not quantized. bfloat16/float16 = half precision (standard, fast); float32 = full (2× memory, rarely needed); auto = let vLLM pick from config. bf16 is the normal choice.'
            )}
            name="dtype"
            onChange={formik.handleChange}
            options={dtypeOptions}
            value={v.dtype}
          />
          <div>
            <Switch
              checked={v.trustRemoteCode}
              label={labelWithInfo(
                'Trust remote code',
                'Allows the model to run custom Python shipped in its HF repo (custom architectures/tokenizers). Many vision/OCR models won’t load without it. Off by default because it executes repo-authored code.',
                true
              )}
              name="trustRemoteCode"
              onChange={(_, checked) => formik.setFieldValue('trustRemoteCode', checked)}
            />
            <div className="textSecondary">--trust-remote-code</div>
          </div>
        </div>

        <div className={styles.column}>
          <Select<string>
            size="sm"
            hint="Docker image tag"
            label={labelWithInfo(
              'vLLM runtime',
              'Docker tag used to run this model. Automatic selects the model-specific compatibility image when one exists, otherwise the configured stable fallback. An incompatible override makes the service fail during startup.'
            )}
            name="vllmTag"
            onChange={formik.handleChange}
            options={buildVllmTagOptions(modelId, v.vllmTag ?? '', discoveredVllmTag)}
            placeholder={automaticVllmTagLabel(discoveredVllmTag)}
            value={v.vllmTag ?? ''}
          />
          {showTools && (
            <>
              <div>
                <Switch
                  checked={v.toolCalling}
                  label={labelWithInfo(
                    'Tool calling',
                    'Enables function/tool calling so the model can emit structured tool-call requests (what OpenWebUI’s function-calling needs). Cold: must be set at launch, and can’t be toggled per request. Only shown for models whose chat template supports tools.',
                    true
                  )}
                  name="toolCalling"
                  onChange={(_, checked) => {
                    formik.setFieldValue('toolCalling', checked);
                    if (!checked) {
                      formik.setFieldValue('toolCallParser', null);
                    }
                  }}
                />
                <div className="textSecondary">--enable-auto-tool-choice</div>
              </div>
              {v.toolCalling && (
                <Select<ToolCallParser | ''>
                  size="sm"
                  errorText={(formik.errors as Record<string, unknown>).toolCallParser as string | undefined}
                  hint="--tool-call-parser"
                  label={labelWithInfo(
                    'Tool call parser',
                    'Tells vLLM how to parse the tool calls this model family emits (each formats them differently: llama, mistral, hermes, deepseek…). Must match the model or tool calls break. Auto-inferred from family, overridable, required when tool calling is on.'
                  )}
                  name="toolCallParser"
                  onChange={(e) => formik.setFieldValue('toolCallParser', (e.target.value as ToolCallParser) || null)}
                  options={toolParserOptions}
                  placeholder="Select parser"
                  value={v.toolCallParser ?? ''}
                />
              )}
            </>
          )}
          <Slider
            errorText={errorFor('gpuMemoryUtilization')}
            hint="--gpu-memory-utilization"
            label={labelWithInfo(
              `GPU memory utilization - ${v.gpuMemoryUtilization.toFixed(2)}`,
              'Fraction of the GPU’s VRAM vLLM may claim (0–1). 0.9 = up to 90%, leaving headroom. Higher = more room for KV cache / bigger batches; too high risks OOM. The actual “how much VRAM” lever.'
            )}
            max={MODEL_PARAM_BOUNDS.gpuMemoryUtilization.max}
            min={MODEL_PARAM_BOUNDS.gpuMemoryUtilization.min}
            name="gpuMemoryUtilization"
            onChange={(_, value) => formik.setFieldValue('gpuMemoryUtilization', value)}
            step={0.05}
            topRight={`${MODEL_PARAM_BOUNDS.gpuMemoryUtilization.min} - ${MODEL_PARAM_BOUNDS.gpuMemoryUtilization.max}`}
            value={v.gpuMemoryUtilization}
            valueLabelFormat={(value) => Number(value).toFixed(2)}
          />
          {/* Only meaningful with more than one GPU booked; with a single GPU there's nothing to shard
              across, so the field is hidden and the flag is never emitted. */}
          {bookedGpus > 1 && (
            <Slider
              errorText={errorFor('tensorParallelSize')}
              hint="--tensor-parallel-size"
              label={labelWithInfo(
                `Tensor parallelism - ${v.tensorParallelSize ?? 1}`,
                'How many GPUs to split the model across. Must match the GPUs you booked: vLLM uses exactly this many, so fewer leaves booked GPUs idle. Some models require a value that divides their attention heads evenly.'
              )}
              max={bookedGpus}
              min={1}
              name="tensorParallelSize"
              onChange={(_, value) => formik.setFieldValue('tensorParallelSize', value)}
              step={1}
              topRight={`1 - ${bookedGpus}`}
              value={v.tensorParallelSize ?? 1}
              valueLabelFormat={(value) => String(value)}
            />
          )}
          {fit.error && (
            <div className="textError" role="alert">
              {fit.error}
            </div>
          )}
          {fit.warning && (
            <div className="textWarningDarker" role="status">
              {fit.warning}
            </div>
          )}
          <Select<KvCacheDtype>
            size="sm"
            hint="--kv-cache-dtype"
            label={labelWithInfo(
              'KV cache dtype',
              'Precision for the KV cache specifically (memory holding context during generation). auto matches the model dtype; fp8 shrinks the cache so you fit more/longer sequences in the same VRAM, tiny quality cost. Separate from weight quantization.'
            )}
            name="kvCacheDtype"
            onChange={formik.handleChange}
            options={kvCacheDtypeOptions}
            value={v.kvCacheDtype}
          />
          <Input
            size="sm"
            hint="--revision"
            label={labelWithInfo(
              'Revision',
              'Which version of the HF repo to load: a branch, tag, or commit hash. Blank = main (latest). Pin an exact checkpoint so the model doesn’t silently change if the repo updates.'
            )}
            name="revision"
            onBlur={handleRevisionBlur}
            onChange={formik.handleChange}
            placeholder="main"
            type="text"
            value={v.revision}
          />
          <div>
            <Switch
              checked={v.enforceEager}
              label={labelWithInfo(
                'Enforce eager',
                'Disables CUDA graph capture, forcing eager execution. Slower, but uses less VRAM and is more forgiving. A fallback for debugging or when a model won’t start cleanly. Off = normal (faster) mode.',
                true
              )}
              name="enforceEager"
              onChange={(_, checked) => formik.setFieldValue('enforceEager', checked)}
            />
            <div className="textSecondary">--enforce-eager</div>
          </div>
        </div>
      </div>
    </div>
  );

  // llama.cpp cold launch flags — serves a GGUF quantization off the Hub. `v` is the narrowed
  // llama.cpp branch of the form values.
  const renderLlamaCppFlags = (v: LlamaCppParameters) => (
    <div className={styles.subsection}>
      <div>
        <h4>llama.cpp launch flags</h4>
        <div className="textSecondary">Fixed when the model starts. Changing them requires a restart</div>
      </div>
      <div className={styles.grid}>
        <div className={styles.column}>
          <Input
            size="sm"
            errorText={errorFor('servedModelName')}
            hint="--alias"
            label={labelWithInfo(
              'Served model name',
              'The name the running model answers to. Clients put this in the request `model` field. A routing label only; if wrong, clients can’t address the model.'
            )}
            name="servedModelName"
            onBlur={formik.handleBlur}
            onChange={formik.handleChange}
            placeholder="model"
            type="text"
            value={v.servedModelName}
          />
          <Input
            size="sm"
            errorText={errorFor('ggufRepo')}
            hint="-hf (repo)"
            label={labelWithInfo(
              'GGUF repo',
              'The Hugging Face repo llama.cpp pulls the GGUF from: a `*-GGUF` repo, NOT the raw-weights repo. On startup llama.cpp downloads this from the Hub. Seeded as a best guess; correct it to a repo that actually ships GGUF files.'
            )}
            name="ggufRepo"
            onBlur={formik.handleBlur}
            onChange={formik.handleChange}
            placeholder="bartowski/phi-4-GGUF"
            type="text"
            value={v.ggufRepo}
          />
          <Input
            size="sm"
            hint="-hf (:quant)"
            label={labelWithInfo(
              'Quantization',
              'Which quantization file inside the repo to load: the tag after the `:` in `-hf repo:quant`. Q4_K_M is a common size/quality balance. Leave blank to let llama.cpp pick from the repo.'
            )}
            name="ggufQuant"
            onBlur={formik.handleBlur}
            onChange={formik.handleChange}
            placeholder="Q4_K_M"
            type="text"
            value={v.ggufQuant}
          />
          <Input
            size="sm"
            errorText={errorFor('contextLength')}
            hint="-c"
            label={labelWithInfo(
              'Context length',
              'Max tokens (input + output combined) per request. Leave blank to use the model’s trained default; set a number to pin it. Higher uses more RAM for the KV cache.'
            )}
            name="contextLength"
            onBlur={formik.handleBlur}
            onChange={(e) => {
              const raw = e.target.value.trim();
              formik.setFieldValue('contextLength', raw === '' ? null : Number(raw));
            }}
            placeholder="Model default"
            type="number"
            value={v.contextLength ?? ''}
          />
        </div>

        <div className={styles.column}>
          <Input
            size="sm"
            errorText={errorFor('gpuLayers')}
            hint="-ngl"
            label={labelWithInfo(
              'GPU layers',
              'How many model layers to offload to the GPU. -1 offloads every layer that fits (the default when GPUs are booked). 0 runs entirely on CPU (works everywhere). A positive number offloads exactly that many. Anything other than 0 launches the CUDA-built llama.cpp image and needs enough VRAM.'
            )}
            min={-1}
            name="gpuLayers"
            onBlur={(e) => {
              setGpuLayersDraft(null);
              formik.handleBlur(e);
            }}
            onChange={(e) => {
              // A number input reads a lone '-' (the start of -1) back as ''. Coercing that to 0 made
              // React write "0" into the field and wipe the minus, so -1 couldn't be typed. Keep the raw
              // text while typing and commit only a parseable value — never NaN, which would stringify
              // to a broken `-ngl NaN` flag. Blur drops the draft and shows the last committed value.
              const raw = e.target.value.trim();
              setGpuLayersDraft(raw);
              const parsed = Number(raw);
              if (raw !== '' && Number.isFinite(parsed)) {
                formik.setFieldValue('gpuLayers', parsed);
              }
            }}
            placeholder={bookedGpus > 0 ? '-1' : '0'}
            type="number"
            value={gpuLayersDraft ?? v.gpuLayers}
          />
          <div>
            <Switch
              checked={v.jinja}
              label={labelWithInfo(
                'Chat template (Jinja)',
                'Enables the model’s built-in Jinja chat template so multi-turn chat and tool calls format correctly. Keep on for chat models.',
                true
              )}
              name="jinja"
              onChange={(_, checked) => formik.setFieldValue('jinja', checked)}
            />
            <div className="textSecondary">--jinja</div>
          </div>
        </div>
      </div>
    </div>
  );

  // Full-card spinner only on first load. Wait for exact tag discovery too, so Automatic can never
  // submit the stable fallback while a model-specific compatibility tag is still being checked.
  if ((loading && !config && authState === 'none' && !loadError) || modelTagLoading) {
    return (
      <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
        <h3 className={styles.loading}>
          <CircularProgress size={24} />
          Loading model and runtime defaults…
        </h3>
      </Card>
    );
  }

  return (
    <Card direction="column" padding="md" radius="lg" shadow="black" spacing="lg" variant="glass-shaded">
      <div>
        {/* The toggle lives on the Button, not on a wrapper: a <button> around a <button> is invalid
            HTML, the inner one swallowed the outer's clicks, and assistive tech saw two nested
            controls where there is one action. */}
        <div className={styles.head}>
          <h3 className={styles.headName}>{getModelShortName(modelId)}</h3>
          <Button
            aria-expanded={open}
            color="accent1"
            contentBefore={open ? <ExpandLessIcon /> : <ExpandMoreIcon />}
            onClick={() => setOpen(!open)}
            size="sm"
            type="button"
            variant="transparent"
          >
            {open ? 'Hide' : 'Parameters'}
          </Button>
        </div>
        {reloadStatus === 'loading' ? (
          <div className={cx(styles.notice, styles.noticeRow)}>
            <CircularProgress size={16} />
            Reloading defaults from Hugging Face…
          </div>
        ) : authState === 'missing' ? (
          <div className={cx(styles.notice, styles.noticeWarning)}>
            This model is gated or private. Add your Hugging Face token above and click “Reload defaults”.
          </div>
        ) : authState === 'rejected' ? (
          <div className={cx(styles.notice, styles.noticeWarning)}>
            The Hugging Face token was rejected for this model, as it is invalid or lacks access. Check the token and
            reload.
          </div>
        ) : loadError ? (
          <div className={cx(styles.notice, styles.noticeWarning)}>{loadError}</div>
        ) : architectureWarning ? (
          // Second-pass compatibility check. The grid's check only sees list metadata, so an untagged
          // encoder repo reaches this step accepted — the architecture from config.json settles it.
          // A warning, not a block: the user has already committed to this model, and the check is
          // conservative enough that overriding it should stay possible.
          <div className={cx(styles.notice, styles.noticeWarning)}>{architectureWarning}</div>
        ) : reloadStatus === 'success' ? (
          <div className={cx(styles.notice, styles.noticeSuccess)}>Defaults reloaded from Hugging Face.</div>
        ) : null}
      </div>
      <Collapse in={open} unmountOnExit>
        {/*
          Inert while a reload is in flight. Every edit made in that window is about to be thrown away
          by the resetForm the reload ends with, and editing the engine mid-flight would apply defaults
          built for the other branch. Scoped to the reload specifically: the initial load renders a
          full-card spinner instead of these fields, and a revision-blur refresh never resets the form.
          `fieldset[disabled]` covers the native inputs; the CSS also kills pointer events, since the
          MUI selects are div-based and ignore it.
        */}
        <fieldset className={styles.section} disabled={reloadStatus === 'loading'}>
          {/*
            Engine picks the runtime (image/port/command) and which launch flags below are shown, so
            it lives with those flags rather than on the resources step — the allocation there never
            reads the engine, and a GPU is required either way, so nothing about booking depends on
            this choice. Keeping it here also means the edit flow, which skips resources entirely,
            has the same single control.
          */}
          <div className={styles.subsection}>
            <div>
              <h4>Inference engine</h4>
              <div className="textSecondary">
                Switching resets the launch flags below, since vLLM and llama.cpp take different settings.
              </div>
            </div>
            <Select<InferenceEngine>
              size="sm"
              label={labelWithInfo(
                'Engine',
                'vLLM serves the raw Hugging Face weights on a CUDA GPU; llama.cpp serves a GGUF quantization and can run on CPU. The choice sets the container image, port and launch command.'
              )}
              name="engine"
              onChange={(e) => setEngine(e.target.value as InferenceEngine)}
              options={engineOptions}
              value={engine}
            />
          </div>

          <div className={styles.divider} />

          {/* Custom parameters — extra launch flags as key/value rows or one JSON object. Only rule: non-empty, unique keys. */}
          <div className={styles.subsection}>
            <div className={styles.subsectionHead}>
              <div>
                <h4>Model parameters</h4>
                <div className="textSecondary">
                  Extra launch flags, appended to the engine command as <code>--key value</code>. They override the same
                  flags set below.
                </div>
              </div>
              <TabBar
                activeKey={customParamsMode}
                ariaLabel="Model parameters editor"
                cardVariant="glass"
                className={styles.modeTabs}
                selectedButtonColor="accent1"
                size="sm"
                tabs={[
                  { key: 'rows', label: 'Rows', onClick: switchToRowsMode },
                  { key: 'json', label: 'JSON', onClick: switchToJsonMode },
                ]}
              />
            </div>
            {customParamsMode === 'json' ? (
              <Input
                ariaLabel="Model parameters JSON"
                className={styles.jsonEditor}
                errorText={customParamsJsonErrorText()}
                hint={
                  <>
                    <code>true</code> adds an on/off flag, <code>false</code> its <code>--no-key</code> form. Objects
                    and arrays are passed as JSON.
                  </>
                }
                minRows={6}
                multiline
                name="customParamsJson"
                onBlur={() => setCustomParamsJsonTouched(true)}
                onChange={(e) => handleCustomParamsJsonChange(e.target.value)}
                placeholder={'{\n  "max-num-seqs": 256,\n  "enable-prefix-caching": true\n}'}
                radius={16}
                size="sm"
                type="text"
                value={customParamsJson}
              />
            ) : (
              <div className={styles.paramRows}>
                {formik.values.customParams.map((param, index) => (
                  <div className={styles.paramRow} key={index}>
                    <Input
                      size="sm"
                      errorText={customParamKeyError(index)}
                      name={`customParams.${index}.key`}
                      onBlur={formik.handleBlur}
                      onChange={formik.handleChange}
                      startAdornment={<div style={{ whiteSpace: 'nowrap' }}>Key: --</div>}
                      type="text"
                      value={param.key}
                    />
                    <Input
                      className={styles.paramValueInput}
                      size="sm"
                      name={`customParams.${index}.value`}
                      onBlur={formik.handleBlur}
                      onChange={formik.handleChange}
                      startAdornment="Val:"
                      type="text"
                      value={param.value}
                    />
                    <Button
                      color="accent1"
                      onClick={() => removeCustomParam(index)}
                      size="md-const"
                      type="button"
                      variant="outlined"
                    >
                      <DeleteOutlineIcon />
                    </Button>
                  </div>
                ))}
                <div className={styles.paramRowsFooter}>
                  <Button
                    color="accent2"
                    contentBefore={<AddIcon />}
                    onClick={addCustomParam}
                    size="md"
                    type="button"
                    variant="filled"
                  >
                    Add parameter
                  </Button>
                  <div className="textSecondary">Leave the value empty for an on/off flag.</div>
                </div>
              </div>
            )}
          </div>

          <div className={styles.divider} />

          {formik.values.engine === 'vllm' ? renderVllmFlags(formik.values) : renderLlamaCppFlags(formik.values)}
        </fieldset>
      </Collapse>
    </Card>
  );
});

export default ModelParameters;
