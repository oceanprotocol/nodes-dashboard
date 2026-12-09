import Button from '@/components/button/button';
import Card from '@/components/card/card';
import Container from '@/components/container/container';
import useLiveEnv from '@/components/hooks/use-live-env';
import HostPortsInput from '@/components/inference/host-ports-input';
import InferenceHydrationError from '@/components/inference/inference-hydration-error';
import InferenceNavigation from '@/components/inference/inference-navigation';
import InferenceStepper from '@/components/inference/inference-stepper';
import ModelParameters, { ModelParametersHandle } from '@/components/inference/model-parameters';
import ServicePasswordInput from '@/components/inference/service-password-input';
import TemplateBucketPicker from '@/components/inference/template-bucket-picker';
import Input from '@/components/input/input';
import SectionTitle from '@/components/section-title/section-title';
import { useInferenceContext } from '@/context/inference-context';
import { captureError } from '@/lib/analytics';
import { resolveInferenceBranch } from '@/lib/inference-analytics';
import {
  generateServicePassword,
  isValidServicePassword,
  SERVICE_PASSWORD_ENV,
  SERVICE_PASSWORD_RULE,
} from '@/lib/service-password';
import { enginePort } from '@/services/inference-launch';
import { detailsPath, firstQueryValue, INFERENCE_PATHS } from '@/services/inference-url';
import { readSavedServicePassword } from '@/services/service-password-memory';
import { recallTemplateEnv } from '@/services/template-env-memory';
import { forcedGpuCountMismatch, templateNeedsBucketPicker, WORKFLOW_ENV_VAR_KEYS } from '@/services/template-launch';
import { ModelParameters as ModelParametersType } from '@/types/huggingface';
import { InferenceFlowType } from '@/types/inference';
import { validateEnvValue } from '@/types/templates';
import { gpuRequirementOf } from '@/utils/env-resources';
import {
  exceedsMaxPortsPerService,
  getHostPortAvailability,
  getHostPortRange,
  hostPortsInUseErrors,
  parseHostPortsParam,
  selectHostPortInputs,
  validateHostPorts,
} from '@/utils/host-ports';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import { Tooltip } from '@mui/material';
import { useParams } from 'next/navigation';
import { useRouter } from 'next/router';
import posthog from 'posthog-js';
import { useEffect, useMemo, useRef, useState } from 'react';

const EDIT_KEEPS_PASSWORD_HINT = 'Your current password. Change it to set a new one when you relaunch.';
const EDIT_NEW_PASSWORD_HINT = 'Relaunching sets this new password. To keep your current one, type it here.';

const ConfigPage: React.FC<{ flowType: InferenceFlowType }> = ({ flowType }) => {
  const params = useParams<{ modelId?: string; templateId?: string }>();
  const router = useRouter();
  const isCustomModelFlow = flowType === InferenceFlowType.CustomModel;
  const isTemplateFlow = flowType === InferenceFlowType.Template;
  // Editing a running service: env step was skipped, so prev goes back to the model picker.
  const isEditMode = router.query.edit === '1';
  const {
    hostPortInputs,
    setHostPortInputs,
    hostPortErrors,
    setHostPortErrors,
    hostPortSectionError,
    setHostPortSectionError,
    isHostPortScopeSeeded,
    markHostPortsSeeded,
    hfToken,
    setHfToken,
    servicePassword,
    setServicePassword,
    setParamsForModel,
    selectedModels,
    selectedEnv,
    selectedTemplate,
    selectedBucketId,
    setSelectedBucketId,
    templateEnvValues,
    setTemplateEnvValues,
    engine,
    hydrateFromUrlFinished,
    hydrationFailed,
    buildSelectionQuery,
  } = useInferenceContext();
  const containerPorts = useMemo(
    () => (isTemplateFlow ? (selectedTemplate?.exposedPorts ?? []) : [enginePort(engine)]),
    [isTemplateFlow, selectedTemplate, engine]
  );
  // Live env for host-port availability badges + the submit-time in-use re-check (serviceOnDemand's
  // usedHostPorts/maxPortsPerService). `env` is the node's own copy once read, else the snapshot.
  const { env: liveEnv, refresh: refreshLiveEnv } = useLiveEnv(selectedEnv?.environment, selectedEnv?.nodeInfo);
  // The service's own current host ports (Edit): excluded from the in-use check so an unchanged port is
  // 'current', not red — a running service's own ports are in the node's usedHostPorts list.
  const ownCurrentPorts = useMemo(
    () => (isEditMode ? parseHostPortsParam(router.query.hostPorts) : undefined),
    [isEditMode, router.query.hostPorts]
  );
  // The live env's advertised range (the snapshot's until read, the default when neither advertises one).
  const hostPortRange = getHostPortRange(liveEnv);
  const hostPortStatuses = useMemo(
    () => getHostPortAvailability(liveEnv, hostPortInputs, { containerPorts, ownCurrentPorts }),
    [liveEnv, hostPortInputs, containerPorts, ownCurrentPorts]
  );
  // useLiveEnv does NOT dial on mount, so badges would read the (possibly stale / serviceOnDemand-less)
  // backend snapshot until something refreshes. Dial once per env — non-forced/coalesced — the first time
  // a port is pinned; never for an all-auto launch, and not on every keystroke (keyed by env+node).
  const liveEnvDialedRef = useRef<string | null>(null);
  const hasPinnedHostPort = containerPorts.some((port) => (hostPortInputs[port] ?? '').trim() !== '');
  useEffect(() => {
    const key = `${selectedEnv?.nodeInfo?.id ?? ''}:${selectedEnv?.environment?.id ?? ''}`;
    if (hasPinnedHostPort && liveEnvDialedRef.current !== key) {
      liveEnvDialedRef.current = key;
      void refreshLiveEnv();
    }
  }, [hasPinnedHostPort, selectedEnv?.nodeInfo?.id, selectedEnv?.environment?.id, refreshLiveEnv]);
  // On Edit, prefill the host-port inputs from the service's current ports (carried on the query by the
  // manage page). Seeded once per scope per Edit session (the manage page resets the flag on Edit) — the
  // flag lives in context so it survives the config → payment navigation, so clearing every field to
  // auto on config is not re-seeded away on payment.
  useEffect(() => {
    if (!isEditMode || containerPorts.length === 0 || isHostPortScopeSeeded) {
      return;
    }
    if (!firstQueryValue(router.query.serviceId)) {
      return;
    }
    markHostPortsSeeded();
    setHostPortInputs(selectHostPortInputs(containerPorts, parseHostPortsParam(router.query.hostPorts)));
  }, [
    isEditMode,
    containerPorts,
    isHostPortScopeSeeded,
    markHostPortsSeeded,
    router.query.serviceId,
    router.query.hostPorts,
    setHostPortInputs,
  ]);
  // Selected models come from context (hydrated centrally from the query params on reload).
  const modelIds = useMemo(() => selectedModels.map((m) => m.id), [selectedModels]);
  const paramRefs = useRef<Record<string, ModelParametersHandle | null>>({});
  const resolvingModels = !hydrateFromUrlFinished;
  // Surfaced when submit can't proceed for a reason that isn't a per-field validation error.
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Computed once — reused by the bounce guard, the stepper and the picker/message render below.
  const needsBucketPicker = templateNeedsBucketPicker(selectedTemplate);
  const branch = useMemo(() => resolveInferenceBranch(flowType, selectedTemplate), [flowType, selectedTemplate]);
  // Whether the bucket picker is actually shown on this page (edit re-entry never shows it — see the
  // guard on TemplateBucketPicker below).
  const showsPicker = !isEditMode && needsBucketPicker;

  // Template flow: live values for the template's userConfigurableEnvVars, seeded from context (so a
  // back-nav keeps what was typed) and per-field validation errors. Secrets — never leave the client.
  // Excludes the workflow env vars (COMFY_WORKFLOW_ID / COMFY_WORKFLOW) — those are set automatically
  // from the template's workflows at launch, so a free-text box for them would just be overwritten.
  const envSpecs = useMemo(
    () => (selectedTemplate?.userConfigurableEnvVars ?? []).filter((spec) => !WORKFLOW_ENV_VAR_KEYS.includes(spec.key)),
    [selectedTemplate]
  );
  const [envInputs, setEnvInputs] = useState<Record<string, string>>({});
  const [envErrors, setEnvErrors] = useState<Record<string, string>>({});
  // Edit: the node doesn't echo a service's env, so the non-secret values this browser launched it
  // with (see template-env-memory) prefill the fields; anything already typed this session wins.
  const editServiceId = isEditMode ? firstQueryValue(router.query.serviceId) : undefined;
  // Fill in a password when there is none (a new launch, Edit, or a reload): on Edit the one kept in
  // this tab, else a random one. Back from payment keeps the one already shown. Once the user types a
  // password, it is theirs.
  const passwordTouchedRef = useRef(false);
  const [savedEditPassword, setSavedEditPassword] = useState('');
  useEffect(() => {
    setSavedEditPassword(editServiceId ? readSavedServicePassword(editServiceId) : '');
  }, [editServiceId]);
  useEffect(() => {
    if (isCustomModelFlow && !servicePassword && !passwordTouchedRef.current) {
      setServicePassword((editServiceId && readSavedServicePassword(editServiceId)) || generateServicePassword());
    }
  }, [isCustomModelFlow, servicePassword, setServicePassword, editServiceId]);
  useEffect(() => {
    if (!isTemplateFlow) {
      return;
    }
    const recalled =
      editServiceId && selectedTemplate
        ? recallTemplateEnv({ serviceId: editServiceId, template: selectedTemplate })
        : {};
    const seeded = { ...recalled, ...templateEnvValues };
    if (envSpecs.some((spec) => spec.key === SERVICE_PASSWORD_ENV) && !seeded[SERVICE_PASSWORD_ENV]) {
      // Never launched open.
      seeded[SERVICE_PASSWORD_ENV] =
        (editServiceId && readSavedServicePassword(editServiceId)) || generateServicePassword();
    }
    setEnvInputs((prev) =>
      passwordTouchedRef.current && prev[SERVICE_PASSWORD_ENV]
        ? { ...seeded, [SERVICE_PASSWORD_ENV]: prev[SERVICE_PASSWORD_ENV] }
        : seeded
    );
  }, [envSpecs, isTemplateFlow, templateEnvValues, editServiceId, selectedTemplate]);

  const passwordHint = (value: string) => {
    if (!isEditMode) {
      return undefined;
    }
    return savedEditPassword && value === savedEditPassword ? EDIT_KEEPS_PASSWORD_HINT : EDIT_NEW_PASSWORD_HINT;
  };

  const setEnvValue = (key: string, value: string) => {
    if (key === SERVICE_PASSWORD_ENV) {
      passwordTouchedRef.current = true;
    }
    setEnvInputs((prev) => ({ ...prev, [key]: value }));
    setEnvErrors((prev) => {
      if (!prev[key]) {
        return prev;
      }
      const { [key]: _removed, ...rest } = prev;
      return rest;
    });
  };

  // Bounce back to the earliest step whose input is missing if we landed here (deep link / refresh)
  // without a complete selection: no models → picker, models but no env → resources. Skipped when
  // hydration failed — we show a retry instead of discarding the URL selection.
  useEffect(() => {
    if (!hydrateFromUrlFinished || hydrationFailed) {
      return;
    }
    if (isCustomModelFlow) {
      if (selectedModels.length === 0) {
        router.replace({ pathname: '/inference/custom-models', query: router.query });
      } else if (!selectedEnv && !isEditMode) {
        // In edit mode the env is inherited from the running service and the resources step is skipped.
        router.replace({ pathname: '/inference/custom-models/resources', query: router.query });
      }
    } else if (isTemplateFlow) {
      if (!selectedTemplate) {
        // The URL named no template in either place — neither the query nor the `[templateId]` path
        // segment (hydration reads both; an id it can't resolve fails hydration, which this guard
        // skips). With no id to classify, the hub is the only honest destination — see payment-page.
        router.replace('/inference');
      } else if (!selectedEnv && !isEditMode && needsBucketPicker) {
        // A template needing the bucket picker requires selectedEnv (its nodeInfo) to render one —
        // without it (deep link / refresh with no peerId/env) this page would show an empty card that
        // still lets Next through to payment with no bucket. Back to resources to pick an env first.
        router.replace({
          pathname: `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/resources`,
          query: router.query,
        });
      }
    }
  }, [
    isCustomModelFlow,
    isTemplateFlow,
    hydrateFromUrlFinished,
    hydrationFailed,
    selectedModels.length,
    selectedEnv,
    selectedTemplate,
    needsBucketPicker,
    isEditMode,
    params.templateId,
    router,
  ]);

  const goToPrevStep = () => {
    switch (flowType) {
      case InferenceFlowType.CustomModel: {
        // Edit re-entry skipped the resources step, so step back to the model picker instead.
        const pathname = isEditMode ? '/inference/custom-models' : '/inference/custom-models/resources';
        router.replace({ pathname, query: router.query });
        break;
      }
      case InferenceFlowType.Template: {
        // Edit re-entry skipped the resources step (env inherited from the running service) → step back
        // to the manage page instead of the resources picker.
        const serviceId = Array.isArray(router.query.serviceId) ? router.query.serviceId[0] : router.query.serviceId;
        if (isEditMode && serviceId) {
          router.replace(`/inference/instances/${encodeURIComponent(serviceId)}`);
        } else {
          router.replace({
            pathname: `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/resources`,
            query: router.query,
          });
        }
        break;
      }
    }
  };

  // Commit validated params (passed as override so the fresh values are in the URL immediately) and advance.
  // `envVarCount` is passed explicitly for the template branch — `templateEnvValues` in context is
  // stale in the same tick `setTemplateEnvValues` committed it, since state updates aren't synchronous.
  const goToNextStep = (modelParamsByModel?: Record<string, ModelParametersType>, envVarCount?: number) => {
    switch (flowType) {
      case InferenceFlowType.CustomModel: {
        posthog.capture('inference_config_submitted', {
          flowType,
          modelCount: modelIds.length,
          engine,
          hasHfToken: !!hfToken,
          isEditMode,
          branch,
        });
        router.push({
          pathname: '/inference/custom-models/payment',
          query: { ...router.query, ...buildSelectionQuery({ modelParamsByModel }) },
        });
        break;
      }
      case InferenceFlowType.Template: {
        // Carry the whole query (edit / serviceId / template) so payment relaunches the right running
        // service. Template env values live in context (secrets — never in the URL).
        posthog.capture('inference_config_submitted', {
          flowType,
          modelCount: modelIds.length,
          hasHfToken: !!hfToken,
          templateId: selectedTemplate?.id,
          bucketId: selectedBucketId ?? undefined,
          envVarCount: envVarCount ?? Object.keys(templateEnvValues).length,
          isEditMode,
          branch,
        });
        router.push({
          pathname: `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/payment`,
          query: { ...router.query, ...buildSelectionQuery() },
        });
        break;
      }
    }
  };

  // Re-fetch HF defaults for every model card (e.g. after entering a token that unlocks gated repos).
  const reloadDefaults = () => {
    modelIds.forEach((id) => paramRefs.current[id]?.reloadDefaults());
  };

  // Validate + commit every model's params, then advance. Any invalid card aborts navigation.
  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitError(null);
    {
      const errors = validateHostPorts(
        selectHostPortInputs(containerPorts, hostPortInputs),
        hostPortRange
      );
      setHostPortErrors(errors);
      if (Object.keys(errors).length) return;
      // More container ports than the node allows per service — nothing to pick around, so block here.
      const overMax = exceedsMaxPortsPerService(liveEnv, containerPorts.length);
      if (overMax !== null) {
        setHostPortSectionError(`This node allows at most ${overMax} ports per service.`);
        return;
      }
      setHostPortSectionError(null);
      // Only dial the node when a port is actually pinned — an all-auto launch must not pay an extra
      // round-trip on every Next. Re-fetch right before blocking so a stale snapshot can't reject a port
      // the node has since freed; block ONLY on a fresh node read (`read.fresh`) — a failed/stale read
      // (unreachable/unidentified/cached) falls through to the node's own authoritative check.
      const pinned = containerPorts.some((port) => (hostPortInputs[port] ?? '').trim() !== '');
      if (pinned) {
        const read = await refreshLiveEnv(true);
        const inUse = read.fresh
          ? hostPortsInUseErrors(read.env, selectHostPortInputs(containerPorts, hostPortInputs), {
              containerPorts,
              ownCurrentPorts,
            })
          : {};
        if (Object.keys(inUse).length) {
          setHostPortErrors(inUse);
          return;
        }
      }
    }
    if (isCustomModelFlow) {
      if (!isValidServicePassword(servicePassword)) {
        setSubmitError(SERVICE_PASSWORD_RULE);
        return;
      }
      // A card still mounting (loading its HF config) has no imperative handle yet — treat that as
      // "not ready" and tell the user, rather than silently doing nothing when they click Next.
      if (modelIds.some((id) => !paramRefs.current[id])) {
        setSubmitError('Some models are still loading their defaults. Wait a moment, then try again.');
        captureError('inference_config_failed', new Error('models_still_loading'), {
          stage: 'models_loading',
          model_count: modelIds.length,
          branch,
        });
        return;
      }
      const results = await Promise.all(modelIds.map((id) => paramRefs.current[id]!.validateAndGet()));
      // A null result here means a card failed its own validation and already highlighted its fields.
      if (results.some((params) => !params)) {
        setSubmitError('Fix the highlighted parameters before continuing.');
        captureError('inference_config_failed', new Error('model_params_invalid'), {
          stage: 'model_params_invalid',
          model_count: modelIds.length,
          branch,
        });
        return;
      }
      const paramsByModel: Record<string, ModelParametersType> = {};
      modelIds.forEach((id, index) => {
        setParamsForModel(id, results[index]!);
        paramsByModel[id] = results[index]!;
      });
      goToNextStep(paramsByModel);
      return;
    }
    if (isTemplateFlow) {
      // Validate each configurable env var against its regex. Empty is allowed unless the template
      // marks the var `required` — those are the ones the app can't start usefully without.
      const errors: Record<string, string> = {};
      for (const spec of envSpecs) {
        const value = (envInputs[spec.key] ?? '').trim();
        if (spec.key === SERVICE_PASSWORD_ENV) {
          if (!isValidServicePassword(value)) {
            errors[spec.key] = SERVICE_PASSWORD_RULE;
          }
        } else if (spec.required && !value) {
          errors[spec.key] = `${spec.key} is required for this template.`;
        } else if (
          spec.key === SERVICE_PASSWORD_ENV ? !isValidServicePassword(value) : !validateEnvValue(spec, value)
        ) {
          errors[spec.key] = spec.key === SERVICE_PASSWORD_ENV ? SERVICE_PASSWORD_RULE : `Invalid ${spec.key} format.`;
        }
      }
      // A forced GPU width must match the GPUs booked on the previous step.
      const gpuCountKey = gpuRequirementOf(selectedTemplate?.recommendedResources)?.gpuCountEnv;
      const gpuCountError =
        selectedTemplate && !isEditMode
          ? forcedGpuCountMismatch(selectedTemplate, envInputs, selectedEnv?.gpuSelection, selectedEnv?.gpuPlan)
          : null;
      if (gpuCountKey && gpuCountError && !errors[gpuCountKey]) {
        errors[gpuCountKey] = gpuCountError;
      }
      if (Object.keys(errors).length > 0) {
        setEnvErrors(errors);
        setSubmitError('Fix the highlighted fields before continuing.');
        captureError('inference_config_failed', new Error('template_env_invalid'), {
          stage: 'template_env_invalid',
          model_count: modelIds.length,
          template_id: selectedTemplate?.id,
          invalid_keys: Object.keys(errors),
          branch,
        });
        return;
      }
      // Commit only non-empty values — an empty optional field must not overwrite a fixed var or ship
      // an empty string to the container. On Edit a cleared field is kept as '' instead, so coming back
      // from payment doesn't bring its remembered value back; buildTemplateUserData still drops it.
      const values = envSpecs.map((spec) => [spec.key, (envInputs[spec.key] ?? '').trim()] as const);
      const committed = Object.fromEntries(isEditMode ? values : values.filter(([, value]) => value));
      setTemplateEnvValues(committed);
      goToNextStep(undefined, values.filter(([, value]) => value).length);
      return;
    }
    goToNextStep();
  };

  const hostPorts = (
    <HostPortsInput
      containerPorts={containerPorts}
      values={hostPortInputs}
      range={hostPortRange}
      errors={hostPortErrors}
      sectionError={hostPortSectionError}
      onChange={setHostPortInputs}
      statuses={hostPortStatuses}
      usedHostPorts={liveEnv?.serviceOnDemand?.usedHostPorts}
    />
  );

  return (
    <Container className="pageRoot">
      <SectionTitle
        moreReadable
        title="Inference"
        subTitle="Launch a model on an Ocean Node"
        contentBetween={
          <InferenceStepper
            currentStep="config"
            edit={isEditMode}
            flowType={flowType}
            template={selectedTemplate}
            showTemplateConfig={needsBucketPicker}
          />
        }
      />
      {resolvingModels || hydrationFailed ? (
        <div className="pageContentWrapper">
          {resolvingModels ? (
            <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
              <div className="textSecondary">Loading selected models…</div>
            </Card>
          ) : (
            <InferenceHydrationError />
          )}
        </div>
      ) : (
        <form className="pageContentWrapper" onSubmit={handleSubmit}>
          {isCustomModelFlow ? (
            <>
              <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
                <div>
                  <h3>General</h3>
                  <div className="textSecondary">Shared across all models</div>
                </div>
                <Input
                  endAdornment={
                    <Button color="accent1" onClick={reloadDefaults} size="sm" type="button" variant="outlined">
                      Reload defaults
                    </Button>
                  }
                  name="hfToken"
                  label={
                    <div>
                      Hugging Face token{' '}
                      <Tooltip title="Your Hugging Face access token. Used to download gated or private model repos. Shared across all selected models. Only needed if a model is access-restricted.">
                        <InfoOutlinedIcon className="textAccent1" fontSize="small" />
                      </Tooltip>
                    </div>
                  }
                  onChange={(e) => setHfToken(e.target.value)}
                  placeholder="hf_…"
                  size="md"
                  type="password"
                  value={hfToken}
                />
                <ServicePasswordInput
                  hint={passwordHint(servicePassword)}
                  name={SERVICE_PASSWORD_ENV}
                  onChange={(value) => {
                    passwordTouchedRef.current = true;
                    setServicePassword(value);
                  }}
                  tooltip="Send this password as `Authorization: Bearer <password>` (the API key in OpenAI clients)."
                  value={servicePassword}
                />
                {hostPorts}
              </Card>
              {modelIds.map((id) => (
                <ModelParameters
                  defaultOpen={false}
                  key={id}
                  modelId={id}
                  ref={(handle) => {
                    paramRefs.current[id] = handle;
                  }}
                />
              ))}
            </>
          ) : (
            <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
              <div>
                <h3>{selectedTemplate?.name ?? 'Template'} settings</h3>
                <div className="textSecondary">
                  {isEditMode
                    ? 'Update settings and restart within the current paid session.'
                    : 'Optional settings for this app.'}
                </div>
              </div>
              {/* Edit restarts the same container (serviceRestart has no outputBucketId, keeps whatever
                  bucket is already mounted) — nothing to pick here, so skip the picker. */}
              {selectedEnv && showsPicker && (
                <TemplateBucketPicker
                  nodeInfo={selectedEnv.nodeInfo}
                  onSelect={setSelectedBucketId}
                  selectedBucketId={selectedBucketId}
                  storageExpiry={selectedEnv.environment.storageExpiry}
                />
              )}
              {isEditMode && needsBucketPicker && (
                <div className="textSecondary">The result storage selected at launch stays in use.</div>
              )}
              {envSpecs.length > 0 ? (
                envSpecs.map((spec) =>
                  spec.key === SERVICE_PASSWORD_ENV ? (
                    <ServicePasswordInput
                      errorText={envErrors[spec.key]}
                      hint={passwordHint(envInputs[spec.key] ?? '')}
                      key={spec.key}
                      name={spec.key}
                      onChange={(value) => setEnvValue(spec.key, value)}
                      value={envInputs[spec.key] ?? ''}
                    />
                  ) : (
                    <Input
                      errorText={envErrors[spec.key]}
                      key={spec.key}
                      label={spec.required ? `${spec.key} (required)` : spec.key}
                      name={spec.key}
                      onChange={(e) => setEnvValue(spec.key, e.target.value)}
                      placeholder={spec.sensitive ? '••••••••' : ''}
                      size="md"
                      type={spec.sensitive ? 'password' : 'text'}
                      value={envInputs[spec.key] ?? ''}
                    />
                  )
                )
              ) : !showsPicker && !containerPorts.length ? (
                <div className="textSecondary">This template has no configurable settings.</div>
              ) : null}
              {isEditMode && (
                <div className="textSecondary">
                  Tokens and other secrets from the original launch aren&apos;t stored, so re-enter the ones you need.
                </div>
              )}
              {hostPorts}
            </Card>
          )}

          {submitError && <div className="textAccent1">{submitError}</div>}

          <InferenceNavigation
            nextButtonHtmlType="submit"
            onPrev={goToPrevStep}
            showNext
            showSubsidy={branch === 'template'}
          />
        </form>
      )}
    </Container>
  );
};

export default ConfigPage;
