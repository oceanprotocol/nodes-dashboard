import Button from '@/components/button/button';
import Card from '@/components/card/card';
import Container from '@/components/container/container';
import useDefaultModelPackages from '@/components/hooks/use-default-model-packages';
import useInferenceAllocation from '@/components/hooks/use-inference-allocation';
import useLiveEnv from '@/components/hooks/use-live-env';
import { useServiceWorkload } from '@/components/hooks/use-service-workload';
import HostPortsInput from '@/components/inference/host-ports-input';
import InferenceEnvironmentCard from '@/components/inference/inference-environment-card';
import InferenceHydrationError from '@/components/inference/inference-hydration-error';
import InferenceModelList, { ServiceModel } from '@/components/inference/inference-model-list';
import InferenceNavigation from '@/components/inference/inference-navigation';
import InferenceStepper from '@/components/inference/inference-stepper';
import ServicePasswordInput from '@/components/inference/service-password-input';
import SessionTopup from '@/components/inference/session-topup';
import TemplateSummary from '@/components/inference/template-summary';
import PaymentSummary from '@/components/run-job/payment-summary';
import SectionTitle from '@/components/section-title/section-title';
import { CHAIN_ID } from '@/constants/chains';
import { USDC } from '@/constants/tokens';
import { editSessionDurationFromQuery, SelectedInferenceEnv, useInferenceContext } from '@/context/inference-context';
import { useNodeTokensContext } from '@/context/node-tokens';
import { useP2P } from '@/contexts/P2PContext';
import { captureError } from '@/lib/analytics';
import { resolveInferenceBranch } from '@/lib/inference-analytics';
import {
  PaidStartContext,
  parseServiceExtendReply,
  parseServiceStartReply,
  PaymentAction,
} from '@/lib/payment-analytics';
import { isEscrowJobIdConflict, serviceEscrowLockMessage } from '@/lib/service-escrow-lock';
import {
  generateServicePassword,
  isValidServicePassword,
  SERVICE_PASSWORD_ENV,
  SERVICE_PASSWORD_RULE,
} from '@/lib/service-password';
import { serviceWorkload, SubsidyJobType, SubsidyWorkload } from '@/lib/subsidy';
import { useOceanAccount } from '@/lib/use-ocean-account';
import { usePaySession } from '@/lib/use-pay-session';
import { computeEscrowRequirement, usePaymentInfo } from '@/lib/use-payment-info';
import { useHasSubsidy, usePayerCost, useStartWithSubsidy } from '@/lib/use-subsidy';
import {
  buildInferenceRestartSpec,
  buildInferenceStartParams,
  enginePort,
  gpuSelectionErrorCode,
  gpuSelectionMessage,
  inferenceContainerSpec,
  launchPlanError,
  toNodeUri,
} from '@/services/inference-launch';
import {
  decodeGpuPlan,
  decodeGpuSelection,
  decodeResourceSizing,
  detailsPath,
  firstQueryValue,
  INFERENCE_PATHS,
} from '@/services/inference-url';
import { isModelAppType, parseServiceAppType, resolveServiceAppType } from '@/services/service-metadata';
import { storeLaunchedServicePassword } from '@/services/service-password-memory';
import { recallTemplateEnv, rememberTemplateEnv } from '@/services/template-env-memory';
import {
  buildTemplateRestartParams,
  buildTemplateStartParams,
  templateContainerSpec,
  templateNeedsConfigStep,
  WORKFLOW_ENV_VAR_KEYS,
} from '@/services/template-launch';
import { InferenceFlowType } from '@/types/inference';
import { requiredEnvVars } from '@/types/templates';
import { demandOf, GpuDemand, planGpuCount, supportsSecureTls } from '@/utils/env-resources';
import { formatDuration, roundTokenAmount } from '@/utils/formatters';
import {
  buildHostPortsRestartSpec,
  buildPortsRequest,
  exceedsMaxPortsPerService,
  getHostPortAvailability,
  getHostPortRange,
  hostPortsChanged,
  hostPortsInUseErrors,
  HostPortsValidationError,
  isHostPortError,
  mapHostPortError,
  parseHostPortsParam,
  selectHostPortInputs,
  validateHostPorts,
} from '@/utils/host-ports';
import { serviceDurationBounds } from '@/utils/service-duration';
import { CircularProgress } from '@mui/material';
import type { ServiceRestartParams } from '@oceanprotocol/lib';
import { useParams } from 'next/navigation';
import { useRouter } from 'next/router';
import posthog from 'posthog-js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'react-toastify';
import styles from './payment-page.module.css';

const PaymentPage: React.FC<{ flowType: InferenceFlowType }> = ({ flowType }) => {
  const params = useParams<{ modelId?: string; templateId?: string }>();
  const router = useRouter();
  // Quick start's way back: the package's details page (`[modelId]` names the package).
  const packagePath = detailsPath(INFERENCE_PATHS.packages, params.modelId ?? '');
  // Editing a running service: same env, no re-pay — hide the payment summary and relaunch instead.
  const isEditMode = router.query.edit === '1';
  // Prolonging a running service: same selection, pay only for the extra runtime. Skips the earlier
  // steps (arrived straight from the manage page) — jobDurationSeconds holds the extra time to add.
  const isProlongMode = router.query.prolong === '1';
  // Quick start goes from the package page straight here, so this is where its user sees the password.
  const asksPassword = flowType === InferenceFlowType.DefaultModel && !isProlongMode;
  const {
    hostPortInputs,
    setHostPortInputs,
    hostPortErrors,
    setHostPortErrors,
    hostPortSectionError,
    setHostPortSectionError,
    isHostPortScopeSeeded,
    markHostPortsSeeded,
    selectedEnv,
    jobDurationSeconds,
    selectedModels,
    modelParamsByModel,
    selectedTemplate,
    selectedBucketId,
    templateEnvValues,
    hfToken,
    servicePassword,
    setServicePassword,
    forgetServicePassword,
    shouldRememberServicePassword,
    hydrateFromUrlFinished,
    hydrationFailed,
    buildSelectionQuery,
  } = useInferenceContext();
  const launchContainerPorts = useMemo(
    () =>
      flowType === InferenceFlowType.Template
        ? (selectedTemplate?.exposedPorts ?? [])
        : [enginePort(modelParamsByModel[selectedModels[0]?.id]?.engine ?? 'vllm')],
    [flowType, selectedTemplate, modelParamsByModel, selectedModels]
  );
  const { account, login } = useOceanAccount();
  const { isReady, serviceExtend, serviceStart, serviceRestart } = useP2P();
  const { withNodeAuth } = useNodeTokensContext();
  const { handlePay } = usePaySession();
  // The running service targeted by edit/prolong — set by the manage page when re-entering the flow.
  const targetServiceId = Array.isArray(router.query.serviceId) ? router.query.serviceId[0] : router.query.serviceId;
  // The service's current host ports (carried on the query by the manage page) — the Edit baseline a
  // change is measured against, and the prefill source for the host-port inputs.
  const currentHostPortsForEdit = useMemo(() => parseHostPortsParam(router.query.hostPorts), [router.query.hostPorts]);
  const hostPortsEdited = useMemo(
    () =>
      isEditMode &&
      hostPortsChanged(
        launchContainerPorts,
        currentHostPortsForEdit,
        selectHostPortInputs(launchContainerPorts, hostPortInputs)
      ),
    [isEditMode, launchContainerPorts, currentHostPortsForEdit, hostPortInputs]
  );
  // Prefill the Edit host-port inputs only when this scope has NOT been seeded yet (e.g. a direct entry
  // to payment). Config (the prior step) usually seeds and marks the scope; the flag lives in context, so
  // it survives the config → payment navigation and payment never re-seeds — in particular it must not
  // use "inputs are empty" as the signal, or clearing every field to auto on config would be undone here.
  useEffect(() => {
    if (!isEditMode || launchContainerPorts.length === 0 || !targetServiceId || isHostPortScopeSeeded) {
      return;
    }
    markHostPortsSeeded();
    setHostPortInputs(selectHostPortInputs(launchContainerPorts, currentHostPortsForEdit));
  }, [
    isEditMode,
    launchContainerPorts,
    targetServiceId,
    isHostPortScopeSeeded,
    markHostPortsSeeded,
    currentHostPortsForEdit,
    setHostPortInputs,
  ]);

  // Which of the four entry branches this session is in — carried on every inference event so each
  // gets its own PostHog funnel. See resolveInferenceBranch for why it needs both flowType and template.
  const branch = useMemo(() => resolveInferenceBranch(flowType, selectedTemplate), [flowType, selectedTemplate]);
  /**
   * The same classification, in the wire vocabulary — stamped into the launched service's `metadata`
   * so it can be identified later without reverse-engineering its image/dockerCmd. Template launches
   * derive it from the template itself (see template-launch), so only the model paths pass it.
   *
   * An Edit re-entry may carry the running service's own type on the query: every model-service Edit
   * routes through the custom-model flow, so the route alone would re-label a quickstart launch. It
   * only overrides within the model pair — a stale param must never make a template launch claim to
   * be a model service, or vice versa.
   */
  const appType = useMemo(() => {
    const derived = resolveServiceAppType(flowType, selectedTemplate);
    const fromUrl = parseServiceAppType(firstQueryValue(router.query.appType));
    return isEditMode && fromUrl && isModelAppType(fromUrl) && isModelAppType(derived) ? fromUrl : derived;
  }, [flowType, selectedTemplate, router.query.appType, isEditMode]);

  /**
   * The window the summary describes. Edit reuses the service's already-paid window, which the manage
   * page stamps onto the query — read it from there rather than from context, whose
   * `jobDurationSeconds` still holds the previous flow's value on a client-side nav (after a Prolong,
   * that extension's increment). Launch and Prolong are unaffected: each is buying exactly
   * `jobDurationSeconds`, so this falls through to it.
   */
  const displayDurationSeconds = editSessionDurationFromQuery(router.query) ?? jobDurationSeconds;

  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const reportHostPortFailure = useCallback(
    (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error);
      if (!(error instanceof HostPortsValidationError) && !isHostPortError(message)) return false;
      setHostPortErrors(
        error instanceof HostPortsValidationError
          ? error.errors
          : mapHostPortError(message, selectHostPortInputs(launchContainerPorts, hostPortInputs))
      );
      // On Edit the running service is untouched by a rejected restart, so keep the user on the Edit
      // form (no navigation) and say so. On a fresh launch nothing was charged — the node 400s before
      // any lock is created (see note on the no-charge copy). Either way the message is non-destructive.
      if (isEditMode) {
        const notice = `${message} Your service is still running on its current ports.`;
        setHostPortSectionError(notice);
        setLaunchError(notice);
        return true;
      }
      // Copy accuracy: a client-side HostPortsValidationError is raised BEFORE escrow is touched, so its
      // own "No charge was made." is true. A node 400, though, lands AFTER ensureEscrowForSelection may
      // have deposited to escrow — a real tx — but the node never created the service lock, so the user
      // was not charged for the service even though a deposit (their own reclaimable balance) may exist.
      // "You were not charged for the service" is accurate in both cases; "No charge was made" is not.
      const notice =
        error instanceof HostPortsValidationError ? message : `${message} You were not charged for the service.`;
      setHostPortSectionError(notice);
      setLaunchError(notice);
      const pathname =
        flowType === InferenceFlowType.Template
          ? `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/config`
          : flowType === InferenceFlowType.CustomModel
            ? '/inference/custom-models/config'
            : null;
      if (pathname) void router.push({ pathname, query: router.query });
      return true;
    },
    [
      hostPortInputs,
      launchContainerPorts,
      flowType,
      isEditMode,
      params.templateId,
      router,
      setHostPortErrors,
      setHostPortSectionError,
    ]
  );
  // Synchronous re-entrancy guard for the launch handler. `launching`/the disabled button only take
  // effect on the next render commit, so a fast double-click (or a synthetic re-fire) can invoke the
  // handler twice before that commit — and this is the money path (escrow deposit + serviceStart).
  // A ref flips synchronously, so the second invocation bails immediately.
  const launchInFlightRef = useRef(false);

  // Pair each selected model with the launch params committed in the config step. Params come
  // straight from context (no fallback) — a model without them renders its values as N/A.
  const models: ServiceModel[] = useMemo(
    () => selectedModels.map((model) => ({ model, params: modelParamsByModel[model.id] })),
    [selectedModels, modelParamsByModel]
  );

  // Computed once — reused by the prev-step routing and the stepper below.
  const needsConfigStep = templateNeedsConfigStep(selectedTemplate);

  /**
   * The allocation to price, URL first. The Provider mounts once and never remounts, so context's
   * `selectedEnv` is only rewritten when the hydration signature (models/peerId/env/serviceId/template)
   * changes — `gpus`/`res` are deliberately NOT in it. An edit/prolong re-entry changes only those two
   * (the manage page puts the running service's BOOKED resources on the query, see selectionOverrides),
   * so reading context here would price a prolong off whatever the manage page was hydrated with —
   * `{}` when it was opened from the services table, which useInferenceAllocation reads as "no explicit
   * request" and expands to a whole-env slice: every free GPU in the env, silently escrowed.
   * The query is the fresher of the two whenever it carries a selection; context covers in-flow steps
   * (resources → payment) that navigate without one.
   */
  const gpuSelection = useMemo(
    () => decodeGpuSelection(router.query.gpus) ?? selectedEnv?.gpuSelection,
    [router.query.gpus, selectedEnv?.gpuSelection]
  );
  const sizing = useMemo(
    () => decodeResourceSizing(router.query.res) ?? selectedEnv?.sizing,
    [router.query.res, selectedEnv?.sizing]
  );
  /**
   * The exact GPU ids picked and the per-minute price they were quoted at — what a fresh launch prices,
   * re-validates at the click and sends. URL first, like the selection; a URL whose `gpus` names a
   * selection without a plan carries none (never borrow another pick's ids). A prolong prices the ids
   * the running service holds, which only the URL carries; an edit charges nothing and uses none.
   */
  const gpuPlan = useMemo(() => {
    if (isEditMode) {
      return undefined;
    }
    if (isProlongMode) {
      return decodeGpuPlan(router.query.plan);
    }
    return decodeGpuPlan(router.query.plan) ?? (router.query.gpus ? undefined : selectedEnv?.gpuPlan);
  }, [isEditMode, isProlongMode, router.query.plan, router.query.gpus, selectedEnv?.gpuPlan]);

  /**
   * What the planned GPUs must still satisfy at the click: the template's or package's own requirement
   * (the package from the route, or from the `pkg` handoff in the custom flow); for a custom model the
   * planned width only — its memory estimate was a soft filter the user may have overridden.
   * `pending` while a node-advertised package is still loading, `missing` once loading ended without it:
   * either way its VRAM can't be re-checked, so the launch waits instead of checking units only.
   */
  const { packages, loading: packagesLoading } = useDefaultModelPackages();
  const paymentDemand = useMemo<GpuDemand | 'pending' | 'missing'>(() => {
    if (flowType === InferenceFlowType.Template) {
      return demandOf(selectedTemplate?.recommendedResources);
    }
    const pkgId = flowType === InferenceFlowType.DefaultModel ? params.modelId : firstQueryValue(router.query.pkg);
    if (!pkgId) {
      return { kind: 'units', widths: null };
    }
    const pkg = packages.find((p) => p.id === pkgId);
    if (pkg) {
      return demandOf(pkg.recommendedResources);
    }
    return packagesLoading ? 'pending' : 'missing';
  }, [flowType, selectedTemplate, params.modelId, router.query.pkg, packages, packagesLoading]);

  // The env carried into this step was read (at best) one step ago, and the GPU ids the launch names
  // are resolved from its free list — a booking made in between makes the node reject the start after
  // the escrow tx. Re-read it from the node on arrival, so what's shown/priced here is current, and
  // again right before paying (runFreshLaunch / runTemplateLaunch), so what's sent is.
  const { env: liveEnvironment, refresh: refreshLiveEnv } = useLiveEnv(selectedEnv?.environment, selectedEnv?.nodeInfo);
  const environment = liveEnvironment ?? selectedEnv?.environment;
  // Validate/show/restart against the resolved env's advertised range — the carried snapshot may lack
  // serviceOnDemand while the node advertises one. Falls back to the default when neither does.
  const hostPortRange = getHostPortRange(environment);
  // Host-port availability badges, from the env's live serviceOnDemand. On Edit, the service's own
  // current ports are excluded so they read 'current' (neutral), not 'in use' (red).
  const hostPortStatuses = useMemo(
    () =>
      getHostPortAvailability(environment, hostPortInputs, {
        containerPorts: launchContainerPorts,
        ownCurrentPorts: isEditMode ? currentHostPortsForEdit : undefined,
      }),
    [environment, hostPortInputs, launchContainerPorts, isEditMode, currentHostPortsForEdit]
  );
  // useLiveEnv doesn't dial on mount, so badges would show the stale backend snapshot. Dial once per env
  // — non-forced/coalesced — the first time a port is pinned; never for an all-auto launch, not per key.
  const liveEnvDialedRef = useRef<string | null>(null);
  const hasPinnedHostPort = launchContainerPorts.some((port) => (hostPortInputs[port] ?? '').trim() !== '');
  useEffect(() => {
    const key = `${selectedEnv?.nodeInfo?.id ?? ''}:${selectedEnv?.environment?.id ?? ''}`;
    if (hasPinnedHostPort && liveEnvDialedRef.current !== key) {
      liveEnvDialedRef.current = key;
      void refreshLiveEnv();
    }
  }, [hasPinnedHostPort, selectedEnv?.nodeInfo?.id, selectedEnv?.environment?.id, refreshLiveEnv]);

  useEffect(() => {
    if (selectedEnv && isReady) {
      // Not forced: the hook's TTL keeps this to one read even as the callback identity changes.
      void refreshLiveEnv();
    }
  }, [selectedEnv, isReady, refreshLiveEnv]);

  // Same CPU/RAM/disk allocation shown in the payment summary — reused to size the launch request,
  // and the same price — reused to size the escrow deposit/authorization before launching.
  // Safe fallbacks keep the hook unconditional; real values only matter once selectedEnv exists.
  const { allocation, price, selectedByKey } = useInferenceAllocation({
    environment: environment ?? ({ resources: [] } as any),
    gpuSelection,
    // A fresh launch prices exactly the planned ids — the ones it will send.
    gpuRequests: gpuPlan?.requests,
    // Quick start pins the package's recommended CPU/RAM/disk; the advanced handoff floors the fraction
    // slice at the package min; an edit/prolong re-entry carries the running service's `exact` booked
    // amounts (see parseServiceResources); undefined for a plain custom-flow slice. Keeps the
    // priced/escrowed allocation matching what the resources step — or the running service — showed.
    sizing,
    durationSeconds: jobDurationSeconds,
  });

  // A pinned recommendation books CPU/RAM best effort (disk is floored): say so when this launch gets
  // less than the model recommends, before the user pays for it.
  const belowRecommendedNote = useMemo(() => {
    if (isEditMode || isProlongMode || sizing?.mode !== 'pinned') {
      return null;
    }
    const short = [
      allocation.cpu < sizing.cpu ? `${allocation.cpu} of ${sizing.cpu} recommended CPU cores` : null,
      allocation.ram < sizing.ram ? `${allocation.ram} of ${sizing.ram} GB recommended RAM` : null,
    ].filter(Boolean);
    return short.length > 0
      ? `Only ${short.join(' and ')} are free here, so this starts with that. The model may run slowly or fail to load.`
      : null;
  }, [isEditMode, isProlongMode, sizing, allocation.cpu, allocation.ram]);

  // The node locks funds for `duration + claimDurationTimeout` and rejects the lock (→ service
  // never starts, "maxLockSeconds too low") if the escrow authorization's window is shorter. The
  // claim timeout is node config, NOT advertised to clients (default 3600s but nodes set it much
  // higher). We can't compute the exact requirement, so authorize a generous buffer beyond the
  // duration that covers any realistic claim timeout. The window is only a permission ceiling — it
  // locks no extra funds — so over-authorizing is free.
  const ESCROW_LOCK_BUFFER_SECONDS = 86_400; // 1 day, comfortably above typical claimDurationTimeout
  const escrowLockSeconds = jobDurationSeconds + ESCROW_LOCK_BUFFER_SECONDS;

  // Escrow state shown in the payment summary — same hook as the run-job payment step. The launch
  // handler re-reads it at click time (loadPaymentInfo resolves with a fresh snapshot).
  const {
    authorizations,
    escrowBalance,
    walletBalance,
    loading: loadingPaymentInfo,
    loadError: paymentInfoError,
    loadPaymentInfo,
  } = usePaymentInfo(selectedEnv?.environment.consumerAddress ?? '');

  // Round up so float noise never under-quotes the required balance/allowance.
  const totalCost = useMemo(() => roundTokenAmount(price, USDC.address, 'up'), [price]);

  const startWithSubsidy = useStartWithSubsidy();
  const isOpfEligible = branch === 'template';

  const selectedNodeUri = useMemo(() => (selectedEnv ? toNodeUri(selectedEnv.nodeInfo) : undefined), [selectedEnv]);
  const launchWorkload = useMemo(() => {
    if (flowType === InferenceFlowType.Template) {
      return selectedTemplate ? serviceWorkload(templateContainerSpec(selectedTemplate)) : null;
    }
    const model = selectedModels[0];
    const params = model ? modelParamsByModel[model.id] : undefined;
    return model && params ? serviceWorkload(inferenceContainerSpec(model, params)) : null;
  }, [flowType, modelParamsByModel, selectedModels, selectedTemplate]);
  const {
    load: loadRunningWorkload,
    needsSignature: workloadNeedsSignature,
    workload: runningWorkload,
  } = useServiceWorkload({
    nodeId: selectedEnv?.nodeInfo.id,
    nodeUri: selectedNodeUri,
    serviceId: isProlongMode ? targetServiceId : undefined,
  });
  // A prolong pays for the service as it runs, a start for the selection about to launch.
  const subsidyWorkload = isProlongMode ? runningWorkload : launchWorkload;
  const hasSubsidy = useHasSubsidy();
  // Until the running service is read, image-gated subsidies are left out and the price shown is the highest it can be.
  const needsWorkloadCheck = isProlongMode && hasSubsidy && workloadNeedsSignature;
  const [checkingWorkload, setCheckingWorkload] = useState(false);
  const checkRunningWorkload = useCallback(async () => {
    setCheckingWorkload(true);
    try {
      await loadRunningWorkload();
    } finally {
      setCheckingWorkload(false);
    }
  }, [loadRunningWorkload]);

  /** What the payment events record about a paid start or prolong. Quoted with the same `totalCost` the page shows. */
  const buildServicePaymentContext = useCallback(
    (
      env: SelectedInferenceEnv,
      payer: string,
      action: PaymentAction,
      workload: SubsidyWorkload | null,
      serviceId?: string
    ): PaidStartContext => ({
      action,
      branch,
      cost: totalCost,
      durationSeconds: jobDurationSeconds,
      environmentId: env.environment.id,
      isOpfEligible,
      jobType: SubsidyJobType.SERVICE,
      nodeAddress: env.environment.consumerAddress,
      nodeId: env.nodeInfo.id,
      nodeUri: toNodeUri(env.nodeInfo),
      payer,
      serviceId,
      workload,
    }),
    [branch, isOpfEligible, jobDurationSeconds, totalCost]
  );

  const { isQuoting: isSubsidyQuoting, payerCost } = usePayerCost({
    cost: totalCost,
    isOpfEligible,
    jobType: SubsidyJobType.SERVICE,
    nodeAddress: selectedEnv?.environment.consumerAddress,
    nodeUri: selectedNodeUri,
    workload: subsidyWorkload,
  });

  /**
   * Whether the pay button can run at all. The button tops escrow up from the wallet itself, so an
   * empty escrow is fine; what it can't fix is a wallet that doesn't cover the deposit, or balances
   * that haven't been read. Block both before the click, rather than after it (ensureEscrowForSelection
   * re-checks at click time with a fresh read either way). Edit reuses the paid window: no payment.
   */
  const paymentInfoReady = escrowBalance !== null && walletBalance !== null;
  // How much more the wallet needs to cover the deposit; 0 when it already does (or isn't read yet).
  const walletShortfall = useMemo(() => {
    if (escrowBalance === null || walletBalance === null) {
      return 0;
    }
    const requirement = computeEscrowRequirement({
      snapshot: { authorizations, escrowBalance, walletBalance },
      totalCost: payerCost,
      requiredLockSeconds: escrowLockSeconds,
    });
    if (!requirement.insufficientWalletFunds) {
      return 0;
    }
    return roundTokenAmount(requirement.depositAmount - walletBalance, USDC.address, 'up');
  }, [authorizations, escrowBalance, walletBalance, payerCost, escrowLockSeconds]);
  const paymentBlocked =
    !isEditMode && !needsWorkloadCheck && !!selectedEnv && totalCost > 0 && (!paymentInfoReady || walletShortfall > 0);

  // Launch mode in the `inference_launch_clicked` vocabulary, shared with inference_payment_blocked.
  const launchMode = isProlongMode
    ? 'prolong'
    : flowType === InferenceFlowType.Template
      ? isEditMode
        ? 'template_edit'
        : 'template_fresh'
      : isEditMode
        ? 'model_edit'
        : 'model_fresh';

  /**
   * A blocked pay button produces no click, so without this the users it stops never reach
   * `inference_launch_clicked` and read as plain drop-offs on the payment page. Fires once per reason
   * per page view; "Checking balance…" is a transient load state, not a block, so it never fires.
   */
  const reportedBlocksRef = useRef<Set<string>>(new Set());
  const blockReason = !paymentBlocked
    ? null
    : walletShortfall > 0
      ? 'wallet_shortfall'
      : paymentInfoError
        ? 'balance_unavailable'
        : null;
  useEffect(() => {
    if (!blockReason || reportedBlocksRef.current.has(blockReason)) {
      return;
    }
    reportedBlocksRef.current.add(blockReason);
    posthog.capture('inference_payment_blocked', {
      reason: blockReason,
      mode: launchMode,
      branch,
      totalCost,
      shortfall: blockReason === 'wallet_shortfall' ? walletShortfall : undefined,
      durationSeconds: jobDurationSeconds,
    });
  }, [blockReason, launchMode, branch, totalCost, walletShortfall, jobDurationSeconds]);

  /**
   * The env to launch from, re-read from the node. Both fresh-launch paths resolve GPU ids out of it,
   * so this is the last chance to notice that the units this page priced were taken in the meantime.
   */
  const resolveLaunchEnv = useCallback(
    async (env: SelectedInferenceEnv): Promise<SelectedInferenceEnv> => {
      // Deliberately still falls back to the priced env when the node can't be reached (`live: false`).
      // Blocking a launch on an unreachable node is a behaviour change that can stop a launch which
      // would have succeeded, so it is staged separately; the selection step already refuses to commit
      // an unverified pick, which is where the cheap half of the protection lives.
      const read = await refreshLiveEnv(true);
      return { ...env, environment: read.env ?? env.environment };
    },
    [refreshLiveEnv]
  );

  /**
   * The env a FRESH launch goes out on, read from the node now, with the planned GPU ids re-checked on
   * it. Unlike resolveLaunchEnv this never falls back: a failed read (or one only served from an
   * earlier cached answer) can't confirm the ids, so the user is asked to retry; ids that no longer
   * validate, or whose price moved, stop the launch with a message to pick again — before any escrow tx.
   * Returns the env to launch on, or the message to show.
   */
  const confirmFreshLaunch = useCallback(
    async (env: SelectedInferenceEnv): Promise<SelectedInferenceEnv | { error: string }> => {
      if (paymentDemand === 'pending') {
        return {
          error: "Still loading this package's GPU requirements, so nothing was charged. Press again in a moment.",
        };
      }
      if (paymentDemand === 'missing') {
        return {
          error:
            "This package is no longer offered by its node, so its GPU needs can't be confirmed. Go back and pick again.",
        };
      }
      // The recommended disk is a floor (the weights must fit); the allocation clamps to what is free,
      // so a disk filled since the env was picked shows up here as an amount under it.
      if (sizing?.mode === 'pinned' && sizing.floor && allocation.disk < sizing.floor.disk) {
        return {
          error: `This environment has ${allocation.disk} GB of disk free, but the model needs ${sizing.floor.disk} GB. Go back and pick another environment.`,
        };
      }
      const read = await refreshLiveEnv(true);
      if (!read.fresh || !read.env) {
        return {
          error:
            read.reason === 'unidentified'
              ? 'This node is no longer offering the environment you picked. Go back and choose one again.'
              : "Couldn't reach the node to confirm your GPUs are still free, so nothing was charged. Check your connection and press again.",
        };
      }
      const planError = launchPlanError({
        environment: read.env,
        plan: gpuPlan,
        demand: paymentDemand,
      });
      return planError ? { error: planError } : { ...env, environment: read.env };
    },
    [refreshLiveEnv, gpuPlan, paymentDemand, sizing, allocation.disk]
  );

  /**
   * Handle the launch failures the user can act on — the GPUs they picked were booked by someone else
   * between picking and paying, or the environment stopped offering that GPU type. Reported before any
   * tx runs, so nothing was spent. Returns false for every other error, which the caller rethrows to
   * the generic handler.
   */
  const reportGpuSelectionFailure = useCallback(
    (error: unknown): boolean => {
      const message = gpuSelectionMessage(error, 'while you were setting this up');
      if (!message) {
        return false;
      }
      setLaunchError(message);
      toast.error(message);
      captureError('inference_service_start_failed', error, {
        stage: gpuSelectionErrorCode(error) ?? undefined,
        branch,
      });
      return true;
    },
    [branch]
  );

  // Make sure escrow can cover this payment before launching: same deposit-gap + re-authorization
  // math as the run-job payment step, executed through the same Escrow.bundle path (usePaySession —
  // one bundle tx on EOAs, approve + bundle batched on smart accounts). No-op when the current
  // state already suffices; throws on failure so the launch is aborted.
  // Returns whether a deposit tx actually happened (false when escrow already covered the cost) —
  // callers thread this into the launch success event as `escrowDeposited`.
  const ensureEscrowForSelection = useCallback(async (): Promise<boolean> => {
    if (!selectedEnv || totalCost <= 0) {
      return false;
    }
    const info = await loadPaymentInfo();
    if (!info) {
      const err = new Error('Failed to load payment info.') as Error & { stage?: string };
      err.stage = 'escrow';
      throw err;
    }
    const requirement = computeEscrowRequirement({
      snapshot: info,
      totalCost: payerCost,
      requiredLockSeconds: escrowLockSeconds,
    });
    if (requirement.depositAmount <= 0 && requirement.sufficient) {
      return false;
    }
    if (requirement.insufficientWalletFunds) {
      const err = new Error(
        `Insufficient wallet balance: need ${requirement.depositAmount} more in escrow but only ${info.walletBalance} available.`
      ) as Error & { stage?: string };
      err.stage = 'escrow_balance';
      throw err;
    }
    const paid = await handlePay({
      flow: 'inference',
      totalCost,
      durationSeconds: jobDurationSeconds,
      peerId: selectedEnv.nodeInfo.id,
      spender: selectedEnv.environment.consumerAddress,
      depositAmount: requirement.depositAmount.toString(),
      maxLockedAmount: requirement.maxLockedAmount.toString(),
      maxLockSeconds: requirement.maxLockSeconds.toString(),
      maxLockCount: requirement.maxLockCount.toString(),
      successMessage: isProlongMode
        ? 'Payment authorized. Extending your session…'
        : 'Payment authorized. Starting your service…',
    });
    if (!paid) {
      const err = new Error('Escrow payment was not completed.') as Error & { stage?: string };
      err.stage = 'escrow';
      throw err;
    }
    // The summary still shows the pre-payment snapshot. Re-read now, so a failure in the node call
    // that follows leaves the page showing what escrow actually holds (the deposit stays there).
    void loadPaymentInfo();
    return true;
  }, [
    selectedEnv,
    totalCost,
    payerCost,
    jobDurationSeconds,
    escrowLockSeconds,
    loadPaymentInfo,
    handlePay,
    isProlongMode,
  ]);

  // Bounce back to the earliest step whose input is missing if we landed here (deep link / refresh)
  // without a complete selection. Skipped when hydration failed — we show a retry instead of
  // discarding the URL selection.
  //   - Quick start: the whole selection (package + auto-matched env) is committed on the package
  //     step, so anything missing bounces to the picker.
  //   - Custom flow: no models → picker, no env → resources, unconfigured model → config.
  //     Edit/prolong inherit env + params from the running service, so those steps are skipped.
  useEffect(() => {
    if (!hydrateFromUrlFinished || hydrationFailed) {
      return;
    }
    switch (flowType) {
      case InferenceFlowType.DefaultModel: {
        if (selectedModels.length === 0 || !selectedEnv) {
          router.replace(packagePath);
        }
        break;
      }
      case InferenceFlowType.CustomModel: {
        if (selectedModels.length === 0) {
          router.replace({ pathname: '/inference/custom-models', query: router.query });
        } else if (!selectedEnv && !isEditMode && !isProlongMode) {
          router.replace({ pathname: '/inference/custom-models/resources', query: router.query });
        } else if (
          !isProlongMode &&
          (selectedModels.some((model) => !modelParamsByModel[model.id]) || !servicePassword)
        ) {
          // No password = a reload: config fills in a new one and shows it.
          router.replace({ pathname: '/inference/custom-models/config', query: router.query });
        }
        break;
      }
      case InferenceFlowType.Template: {
        // Template + env are required here. On edit AND prolong the env is inherited from the running
        // service (the resources step is skipped), so don't bounce to resources — the env comes from URL
        // hydration. Mirrors the CustomModel case, which excludes both modes for the same reason.
        if (!selectedTemplate) {
          // Reaching here means the URL named no template in EITHER place — not the query and not the
          // `[templateId]` path segment (hydration reads both, and an id it can't resolve fails
          // hydration instead, which this guard skips). So there is no id to classify: `/inference` is
          // the only honest destination, and it offers both catalogues plus the running services.
          // Sending an unknown id to `/inference/services` would be a guess that lists bare services
          // only — never the bundle the user may have come from.
          router.replace('/inference');
        } else if (!selectedEnv && !isEditMode && !isProlongMode) {
          router.replace({
            pathname: `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/resources`,
            query: router.query,
          });
        } else if (
          !isProlongMode &&
          requiredEnvVars(selectedTemplate).some(
            (spec) => !WORKFLOW_ENV_VAR_KEYS.includes(spec.key) && !templateEnvValues[spec.key]
          )
        ) {
          // Env values live in memory only: a reload lands here without the password, and a service without it exits at once.
          router.replace({
            pathname: `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/config`,
            query: router.query,
          });
        }
        break;
      }
    }
  }, [
    flowType,
    hydrateFromUrlFinished,
    hydrationFailed,
    selectedModels,
    selectedEnv,
    selectedTemplate,
    modelParamsByModel,
    isEditMode,
    isProlongMode,
    templateEnvValues,
    servicePassword,
    params.templateId,
    packagePath,
    router,
  ]);

  // Quick start has no config step: fill in the password here, once per visit. It shows below.
  const passwordFilledRef = useRef(false);
  useEffect(() => {
    if (asksPassword && !servicePassword && !passwordFilledRef.current) {
      passwordFilledRef.current = true;
      setServicePassword(generateServicePassword());
    }
  }, [asksPassword, servicePassword, setServicePassword]);

  const goToPrevStep = () => {
    // Prolong arrived straight from the manage page — go back there instead of into the flow steps.
    if (isProlongMode) {
      router.back();
      return;
    }
    switch (flowType) {
      case InferenceFlowType.CustomModel: {
        router.replace({ pathname: '/inference/custom-models/config', query: router.query });
        break;
      }
      case InferenceFlowType.DefaultModel: {
        // Quick start has no resources step — back to the package's details page.
        router.replace(packagePath);
        break;
      }
      case InferenceFlowType.Template: {
        // Edit always shows config. A fresh launch shows it too when templateNeedsConfigStep; only
        // when config was genuinely skipped does Back belong on resources — otherwise Back skips the
        // step the forward path just made the user fill in.
        const showConfig = isEditMode || needsConfigStep;
        router.replace({
          pathname: `${detailsPath(INFERENCE_PATHS.services, params.templateId ?? '')}/${showConfig ? 'config' : 'resources'}`,
          query: router.query,
        });
        break;
      }
    }
  };

  // Build the query for the manage page after a launch/extend. Carries the whole selection so a
  // hard reload can rehydrate it, but drops the flow flags — `edit`/`serviceId` must not leak into
  // the manage page URL or a later prolong/edit re-entry would inherit the wrong mode.
  const buildManageQuery = useCallback(() => {
    const { edit: _edit, serviceId: _serviceId, ...query } = buildSelectionQuery();
    return query;
  }, [buildSelectionQuery]);

  // Open the manage page first: this page's guards send a missing password back to config.
  // The service is already running, so a failed or cancelled navigation is not a launch error.
  const openLaunchedService = useCallback(
    async (serviceId: string) => {
      storeLaunchedServicePassword(
        serviceId,
        flowType === InferenceFlowType.Template ? templateEnvValues[SERVICE_PASSWORD_ENV] : servicePassword,
        // Read now, not from this render: the checkbox can change while the launch is pending.
        shouldRememberServicePassword()
      );
      await router
        .push({
          pathname: `/inference/instances/${encodeURIComponent(serviceId)}`,
          query: buildManageQuery(),
        })
        .catch(() => false);
      forgetServicePassword();
    },
    [
      router,
      buildManageQuery,
      forgetServicePassword,
      flowType,
      templateEnvValues,
      servicePassword,
      shouldRememberServicePassword,
    ]
  );

  // Prolong: extend the running service's lifetime by jobDurationSeconds (the extra time picked in
  // the modal). No new container — serviceExtend charges the extra runtime against the same escrow
  // flow as the initial start.
  const prolongService = useCallback(async () => {
    if (!targetServiceId || !selectedEnv || !account.address) {
      setLaunchError('Selection incomplete: missing service, environment or wallet.');
      captureError('inference_service_prolong_failed', new Error('missing_selection'), { stage: 'guard', branch });
      return;
    }
    if (jobDurationSeconds <= 0) {
      setLaunchError('Pick a duration greater than zero.');
      captureError('inference_service_prolong_failed', new Error('duration_not_positive'), {
        stage: 'duration_bounds',
        branch,
      });
      return;
    }
    // Validate against the node's CURRENT copy of the env, not the one carried into this step: these
    // guards exist to stop a wasted escrow deposit tx, so checking them against bounds the operator
    // may have changed since would let exactly the rejection they guard against through. Forced —
    // the TTL would otherwise serve the same stale read this is trying to avoid. Spinner on for the
    // dial and left on into the launch below; the guards in between clear it on their way out.
    setLaunching(true);
    setLaunchError(null);
    let prolongEnv = selectedEnv.environment;
    try {
      prolongEnv = (await resolveLaunchEnv(selectedEnv)).environment;
    } catch {
      // Best-effort, like the read itself: an unreachable node leaves the carried env in place and the
      // guards below run against it, exactly as they did before. Swallowed here rather than left to
      // the launch's own catch, which is outside this await and would strand the button disabled.
    }
    // The node rejects an extension below the env's service floor (serviceExtend: 400 "Additional
    // duration Xs is below minimum Ys") — the floor is a minimum purchase, not a rounding rule. The
    // modal blocks that; this catches a deep-linked prolong URL carrying a smaller duration, so the
    // rejection lands before the escrow deposit tx rather than after it.
    const envMin = serviceDurationBounds(prolongEnv).min;
    if (envMin && jobDurationSeconds < envMin) {
      setLaunchError(`This environment has a ${formatDuration(envMin)} minimum per top-up. Pick a longer extension.`);
      captureError('inference_service_prolong_failed', new Error('duration_below_env_min'), {
        stage: 'duration_bounds',
        duration_seconds: jobDurationSeconds,
        min_seconds: envMin,
        branch,
      });
      setLaunching(false);
      return;
    }
    // The node rejects an extension that pushes total runtime past its max (serviceExtend: 400
    // "remaining + additionalDuration > maxServiceDuration"). The env now advertises that exact cap,
    // but not the live remaining runtime — so this only catches the certain failure, where the extra
    // time alone already exceeds the cap. Stops before paying the (wasted) escrow deposit tx.
    const envMax = serviceDurationBounds(prolongEnv).max;
    if (envMax && jobDurationSeconds > envMax) {
      setLaunchError(
        `The extra time exceeds this environment's maximum session length (${formatDuration(envMax)}). Pick a shorter extension.`
      );
      captureError('inference_service_prolong_failed', new Error('duration_exceeds_env_max'), {
        stage: 'duration_bounds',
        duration_seconds: jobDurationSeconds,
        max_seconds: envMax,
        branch,
      });
      setLaunching(false);
      return;
    }

    try {
      // The node locks the extension cost in escrow — top up funds/authorization first if needed.
      await ensureEscrowForSelection();
      const nodeUri = toNodeUri(selectedEnv.nodeInfo);
      const workload = await loadRunningWorkload();
      await startWithSubsidy(
        buildServicePaymentContext(selectedEnv, account.address, 'prolong', workload, targetServiceId),
        (subsidyProviders) =>
          withNodeAuth(selectedEnv.nodeInfo.id, nodeUri, (token) =>
            serviceExtend(
              nodeUri,
              token,
              targetServiceId,
              jobDurationSeconds,
              { chainId: CHAIN_ID, token: USDC.address },
              subsidyProviders
            )
          ),
        parseServiceExtendReply(targetServiceId)
      );
      posthog.capture('inference_service_prolonged', {
        serviceId: targetServiceId,
        additionalSeconds: jobDurationSeconds,
        totalCost,
        nodeId: selectedEnv.nodeInfo.id,
        branch,
      });
      router.push({
        pathname: `/inference/instances/${encodeURIComponent(targetServiceId)}`,
        query: buildManageQuery(),
      });
    } catch (error) {
      console.error('Failed to prolong inference service:', error);
      if (isEscrowJobIdConflict(error)) {
        // The manage page disables Prolong while the node holds a lock under this service's escrow id
        // (see service-escrow-lock); this catches the lock appearing after that check, or a deep link
        // that skipped it. Its own stage so it isn't counted with generic node failures.
        setLaunchError(serviceEscrowLockMessage(null));
        captureError('inference_service_prolong_failed', error, { stage: 'escrow_lock_conflict', branch });
        return;
      }
      setLaunchError(error instanceof Error ? error.message : 'Failed to prolong service.');
      const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
      captureError('inference_service_prolong_failed', error, { stage, branch });
    } finally {
      setLaunching(false);
    }
  }, [
    buildServicePaymentContext,
    loadRunningWorkload,
    startWithSubsidy,
    targetServiceId,
    selectedEnv,
    account.address,
    withNodeAuth,
    jobDurationSeconds,
    ensureEscrowForSelection,
    resolveLaunchEnv,
    serviceExtend,
    totalCost,
    router,
    buildManageQuery,
    branch,
  ]);

  // Edit relaunch: apply the new model/settings to the SAME running service via serviceRestart.
  // The node reuses the existing serviceId, host port and expiry — so the endpoint URL is unchanged
  // and the paid runtime keeps counting down from where it was (no timer reset). We only swap the
  // launch command (model + vLLM flags) and the container env (userData). No re-payment: the service
  // is already paid for its window, so escrow is untouched (the payment summary is hidden in edit
  // mode for the same reason). Contrast with a fresh launch below, which mints a new service.
  const relaunchService = useCallback(async () => {
    // A single model is selected (the flow is capped at one); its committed params come from context.
    const model = selectedModels[0];
    const params = model ? modelParamsByModel[model.id] : undefined;
    if (!model || !params || !selectedEnv || !account.address || !targetServiceId) {
      const missing = [
        !model && 'model',
        model && !params && 'model parameters',
        !selectedEnv && 'environment',
        !account.address && 'wallet',
        !targetServiceId && 'service id',
      ].filter(Boolean);
      setLaunchError(`Selection incomplete. Missing: ${missing.join(', ')}.`);
      captureError('inference_service_relaunch_failed', new Error('missing_selection'), { stage: 'guard', branch });
      return;
    }

    setLaunching(true);
    setLaunchError(null);
    try {
      const nodeUri = toNodeUri(selectedEnv.nodeInfo);
      // Full container spec — the node rejects a partial restart spec (image is required whenever
      // anything changes), and the image/tag come from the new params' engine so an engine switch
      // (vLLM ↔ llama.cpp) relaunches on the right image. A model Edit always carries image/tag (the
      // service is re-imaged from the new params, and the password is re-entered), so it is always a
      // RESPEC regardless of ports — the host ports only ride along, as `ports`, when the user changed
      // one. Omitting `ports` keeps the service's current ports; the image/tag are never added *because*
      // of a port change.
      const restartSpec = buildInferenceRestartSpec({
        model,
        params,
        hfToken,
        servicePassword,
        appType,
        secureTls: supportsSecureTls(environment),
      });
      const [job] = await withNodeAuth(selectedEnv.nodeInfo.id, nodeUri, (token) =>
        serviceRestart(
          nodeUri,
          token,
          targetServiceId,
          hostPortsEdited
            ? {
                ...restartSpec,
                ports: buildPortsRequest(
                  launchContainerPorts,
                  selectHostPortInputs(launchContainerPorts, hostPortInputs)
                ),
              }
            : restartSpec
        )
      );
      if (!job?.serviceId) {
        throw new Error('Node did not return a service id.');
      }
      posthog.capture('inference_service_relaunched', {
        serviceId: job.serviceId,
        mode: 'model_edit',
        modelId: model.id,
        engine: params.engine,
        hostPortsChanged: hostPortsEdited,
        branch,
      });
      await openLaunchedService(job.serviceId);
    } catch (error) {
      console.error('Failed to relaunch inference service:', error);
      // A port the node rejects (out of range / taken) leaves the service on its current ports — keep
      // the user on the Edit form with the error on the offending field, not an opaque banner.
      if (reportHostPortFailure(error)) {
        const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
        captureError('inference_service_relaunch_failed', error, { stage, branch });
        return;
      }
      setLaunchError(error instanceof Error ? error.message : 'Failed to relaunch service.');
      const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
      captureError('inference_service_relaunch_failed', error, { stage, branch });
    } finally {
      setLaunching(false);
    }
  }, [
    selectedModels,
    modelParamsByModel,
    selectedEnv,
    account.address,
    targetServiceId,
    withNodeAuth,
    hfToken,
    servicePassword,
    serviceRestart,
    openLaunchedService,
    branch,
    appType,
    environment,
    hostPortsEdited,
    launchContainerPorts,
    hostPortInputs,
    reportHostPortFailure,
  ]);

  // Launch the service for real: single model on a vLLM instance. Escrow is prepared client-side
  // first (bundled deposit+authorize when funds/authorization are missing); the node then locks and
  // claims the cost server-side. Auth is a JWT node token (same as the run-job auth-token flow);
  // serviceStart returns a job in `Starting` state and the manage page polls it to `Running` to
  // read the real endpoint.
  // Fresh launch of a new vLLM service. Kept as its own callback so the re-entrancy guard in
  // goToNextStep can wrap all three launch paths (prolong / edit-relaunch / fresh) uniformly.
  const runFreshLaunch = useCallback(async () => {
    // A single model is selected (the flow is capped at one); its committed params come from context.
    const model = selectedModels[0];
    const params = model ? modelParamsByModel[model.id] : undefined;
    if (!model || !params || !selectedEnv || !account.address) {
      // Name the missing piece so an edit-mode relaunch (which inherits env from the running
      // service via URL hydration) surfaces which part didn't restore, instead of a generic message.
      const missing = [
        !model && 'model',
        model && !params && 'model parameters',
        !selectedEnv && 'environment',
        !account.address && 'wallet',
      ].filter(Boolean);
      setLaunchError(`Selection incomplete. Missing: ${missing.join(', ')}.`);
      captureError('inference_service_start_failed', new Error('missing_selection'), { stage: 'guard', branch });
      return;
    }
    if (jobDurationSeconds <= 0) {
      setLaunchError('Pick a duration greater than zero.');
      captureError('inference_service_start_failed', new Error('duration_not_positive'), {
        stage: 'duration_bounds',
        branch,
      });
      return;
    }
    setLaunching(true);
    setLaunchError(null);
    try {
      const nodeUri = toNodeUri(selectedEnv.nodeInfo);
      // vLLM shards across exactly tensor-parallel-size cards: the launch must use the planned width.
      const plannedWidth = planGpuCount(gpuPlan);
      if (params.engine === 'vllm' && plannedWidth > 0 && (params.tensorParallelSize ?? 1) !== plannedWidth) {
        setLaunchError(
          `The model is set to shard across ${params.tensorParallelSize ?? 1} GPU(s), but ${plannedWidth} are booked. Go back to the configuration step.`
        );
        captureError('inference_service_start_failed', new Error('tp_width_mismatch'), { stage: 'gpu_plan', branch });
        return;
      }
      // Build the payload BEFORE touching escrow, and off a freshly-read env: re-checking the planned
      // GPU ids is where a selection that other tenants have since booked (or repriced) is caught, and
      // finding that out after the deposit tx costs the user gas for nothing.
      const confirmed = await confirmFreshLaunch(selectedEnv);
      if ('error' in confirmed) {
        setLaunchError(confirmed.error);
        toast.error(confirmed.error);
        captureError('inference_service_start_failed', new Error('gpu_plan_unconfirmed'), {
          stage: 'gpu_plan',
          branch,
        });
        return;
      }
      const launchEnv = confirmed;
      // The node sets expiresAt = now + duration and rejects a window past the env's max. Checked
      // against the freshly-read env (like the prolong guard) so a cap the operator lowered since
      // this page priced the launch is caught here, before the escrow deposit tx is paid for nothing.
      const envMax = serviceDurationBounds(launchEnv.environment).max;
      if (envMax && jobDurationSeconds > envMax) {
        setLaunchError(
          `The selected duration exceeds this environment's maximum session length (${formatDuration(envMax)}). Pick a shorter duration.`
        );
        captureError('inference_service_start_failed', new Error('duration_exceeds_env_max'), {
          stage: 'duration_bounds',
          duration_seconds: jobDurationSeconds,
          max_seconds: envMax,
          branch,
        });
        return;
      }
      let startParams;
      try {
        startParams = buildInferenceStartParams({
          hostPortInputs,
          model,
          params,
          selectedEnv: launchEnv,
          // Launch the exact per-type unit count that was priced and escrowed. The hook resolves an
          // empty/whole-env selection down to the budget-capped count (bounded by free CPU/RAM/disk);
          // passing selectedEnv.gpuSelection ({} on a whole-env hydrate) straight through would make
          // buildGpuRequests request every free GPU instead, over-provisioning past the escrow.
          gpuSelection: selectedByKey,
          // The exact ids just re-validated — the launch books what was quoted, nothing re-resolved.
          gpuPlan,
          allocation,
          durationSeconds: jobDurationSeconds,
          hfToken,
          servicePassword,
          appType,
          secureTls: supportsSecureTls(launchEnv.environment),
        });
      } catch (error) {
        if (reportGpuSelectionFailure(error)) {
          return;
        }
        throw error;
      }
      // The node locks the service cost in escrow right after start — deposit/authorize first if
      // the current escrow state can't cover it (one bundled tx on smart accounts).
      const escrowDeposited = await ensureEscrowForSelection();
      const [job] = await startWithSubsidy(
        buildServicePaymentContext(selectedEnv, account.address, 'start', serviceWorkload(startParams)),
        (subsidyProviders) =>
          withNodeAuth(selectedEnv.nodeInfo.id, nodeUri, (token) =>
            serviceStart(nodeUri, token, { ...startParams, subsidyProviders })
          ),
        parseServiceStartReply
      );
      if (!job?.serviceId) {
        throw new Error('Node did not return a service id.');
      }
      const gpuCount = Object.values(selectedByKey).reduce((sum, count) => sum + count, 0);
      posthog.capture('inference_service_started', {
        serviceId: job.serviceId,
        mode: 'model_fresh',
        modelId: model.id,
        engine: params.engine,
        nodeId: selectedEnv.nodeInfo.id,
        environmentId: selectedEnv.environment.id,
        branch,
        gpuCount,
        cpu: allocation.cpu,
        ram: allocation.ram,
        disk: allocation.disk,
        durationSeconds: jobDurationSeconds,
        totalCost,
        escrowDeposited,
      });
      await openLaunchedService(job.serviceId);
    } catch (error) {
      console.error('Failed to launch inference service:', error);
      if (reportHostPortFailure(error)) return;
      setLaunchError(error instanceof Error ? error.message : 'Failed to launch service.');
      const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
      captureError('inference_service_start_failed', error, { stage, branch });
    } finally {
      setLaunching(false);
    }
  }, [
    buildServicePaymentContext,
    startWithSubsidy,
    selectedModels,
    modelParamsByModel,
    selectedEnv,
    account.address,
    withNodeAuth,
    ensureEscrowForSelection,
    confirmFreshLaunch,
    gpuPlan,
    reportGpuSelectionFailure,
    allocation,
    selectedByKey,
    jobDurationSeconds,
    hfToken,
    servicePassword,
    serviceStart,
    totalCost,
    openLaunchedService,
    branch,
    appType,
    hostPortInputs,
    reportHostPortFailure,
  ]);

  // Fresh launch of a template app (ComfyUI, …). Mirrors runFreshLaunch but sources the container spec
  // from the selected template (image/ports/command/env) instead of an HF model + engine params.
  const runTemplateLaunch = useCallback(async () => {
    if (!selectedTemplate || !selectedEnv || !account.address) {
      const missing = [
        !selectedTemplate && 'template',
        !selectedEnv && 'environment',
        !account.address && 'wallet',
      ].filter(Boolean);
      setLaunchError(`Selection incomplete. Missing: ${missing.join(', ')}.`);
      captureError('inference_service_start_failed', new Error('missing_selection'), { stage: 'guard', branch });
      return;
    }
    if (jobDurationSeconds <= 0) {
      setLaunchError('Pick a duration greater than zero.');
      captureError('inference_service_start_failed', new Error('duration_not_positive'), {
        stage: 'duration_bounds',
        branch,
      });
      return;
    }
    setLaunching(true);
    setLaunchError(null);
    try {
      // Build the payload before touching escrow: buildTemplateStartParams gzips the workflow graphs
      // and can throw (e.g. CompressionStream unavailable on older Safari/Firefox) — independent of
      // escrow, so build first and let a failure here cost nothing.
      const nodeUri = toNodeUri(selectedEnv.nodeInfo);
      // Re-read the env and re-check the planned GPU ids on it first — same reason as runFreshLaunch.
      const confirmed = await confirmFreshLaunch(selectedEnv);
      if ('error' in confirmed) {
        setLaunchError(confirmed.error);
        toast.error(confirmed.error);
        captureError('inference_service_start_failed', new Error('gpu_plan_unconfirmed'), {
          stage: 'gpu_plan',
          branch,
        });
        return;
      }
      const launchEnv = confirmed;
      // Max-duration guard against the freshly-read env — see runFreshLaunch.
      const envMax = serviceDurationBounds(launchEnv.environment).max;
      if (envMax && jobDurationSeconds > envMax) {
        setLaunchError(
          `The selected duration exceeds this environment's maximum session length (${formatDuration(envMax)}). Pick a shorter duration.`
        );
        captureError('inference_service_start_failed', new Error('duration_exceeds_env_max'), {
          stage: 'duration_bounds',
          duration_seconds: jobDurationSeconds,
          max_seconds: envMax,
          branch,
        });
        return;
      }
      let startParams;
      try {
        startParams = await buildTemplateStartParams({
          hostPortInputs,
          template: selectedTemplate,
          selectedEnv: launchEnv,
          // Launch the exact per-type unit count that was priced/escrowed (see runFreshLaunch note).
          gpuSelection: selectedByKey,
          gpuPlan,
          allocation,
          durationSeconds: jobDurationSeconds,
          envValues: templateEnvValues,
          bucketId: selectedBucketId ?? undefined,
          secureTls: supportsSecureTls(launchEnv.environment),
        });
      } catch (buildError) {
        if (reportGpuSelectionFailure(buildError)) {
          return;
        }
        (buildError as Error & { stage?: string }).stage = 'payload_build';
        throw buildError;
      }
      const escrowDeposited = await ensureEscrowForSelection();
      const [job] = await startWithSubsidy(
        buildServicePaymentContext(selectedEnv, account.address, 'start', serviceWorkload(startParams)),
        (subsidyProviders) =>
          withNodeAuth(selectedEnv.nodeInfo.id, nodeUri, (token) =>
            serviceStart(nodeUri, token, { ...startParams, subsidyProviders })
          ),
        parseServiceStartReply
      );
      if (!job?.serviceId) {
        throw new Error('Node did not return a service id.');
      }
      rememberTemplateEnv({ serviceId: job.serviceId, template: selectedTemplate, values: templateEnvValues });
      const gpuCount = Object.values(selectedByKey).reduce((sum, count) => sum + count, 0);
      posthog.capture('inference_service_started', {
        serviceId: job.serviceId,
        mode: 'template_fresh',
        templateId: selectedTemplate.id,
        nodeId: selectedEnv.nodeInfo.id,
        environmentId: selectedEnv.environment.id,
        gpuCount,
        cpu: allocation.cpu,
        ram: allocation.ram,
        disk: allocation.disk,
        durationSeconds: jobDurationSeconds,
        totalCost,
        escrowDeposited,
        branch,
      });
      await openLaunchedService(job.serviceId);
    } catch (error) {
      console.error('Failed to launch template service:', error);
      if (reportHostPortFailure(error)) return;
      setLaunchError(error instanceof Error ? error.message : 'Failed to launch service.');
      const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
      captureError('inference_service_start_failed', error, { stage, branch });
    } finally {
      setLaunching(false);
    }
  }, [
    buildServicePaymentContext,
    startWithSubsidy,
    selectedTemplate,
    selectedEnv,
    account.address,
    withNodeAuth,
    ensureEscrowForSelection,
    confirmFreshLaunch,
    gpuPlan,
    reportGpuSelectionFailure,
    allocation,
    selectedByKey,
    jobDurationSeconds,
    templateEnvValues,
    selectedBucketId,
    serviceStart,
    totalCost,
    openLaunchedService,
    branch,
    hostPortInputs,
    reportHostPortFailure,
  ]);

  // Edit relaunch for a template service: apply the selected template to the SAME running service via
  // serviceRestart — same serviceId, host port and expiry (no re-pay, endpoint unchanged). As of
  // next.6 serviceRestart pulls the new image/tag, so `selectedTemplate` may be a DIFFERENT template
  // than the one running — this swaps the app in place. buildTemplateRestartParams carries the new
  // image + command/entrypoint + configured env (userData). Ports/resources are NOT re-allocated on
  // restart, so an app needing different ports/hardware needs a fresh start instead.
  const relaunchTemplateService = useCallback(async () => {
    if (!selectedTemplate || !selectedEnv || !account.address || !targetServiceId) {
      const missing = [
        !selectedTemplate && 'template',
        !selectedEnv && 'environment',
        !account.address && 'wallet',
        !targetServiceId && 'service id',
      ].filter(Boolean);
      setLaunchError(`Selection incomplete. Missing: ${missing.join(', ')}.`);
      captureError('inference_service_relaunch_failed', new Error('missing_selection'), { stage: 'guard', branch });
      return;
    }

    setLaunching(true);
    setLaunchError(null);
    try {
      const nodeUri = toNodeUri(selectedEnv.nodeInfo);
      // Is this relaunch nothing but a host-port change? Only when the SAME template is selected (the
      // config step can't switch app, but an app switch elsewhere would change the image → a RESPEC)
      // and none of its configurable env vars were touched vs what the service launched with. When so,
      // send a ports-only restart — no image/tag/checksum, so the node does NOT re-image the container;
      // it just re-maps the ports. Otherwise it's a RESPEC (new image/env), and the changed ports ride
      // along as `ports`. A port change is never itself the reason image/tag get sent.
      const seedEnv = recallTemplateEnv({ serviceId: targetServiceId, template: selectedTemplate });
      const envUnchanged = (selectedTemplate.userConfigurableEnvVars ?? []).every(
        (spec) => (templateEnvValues[spec.key] ?? '') === (seedEnv[spec.key] ?? '')
      );
      const sameApp = selectedTemplate.id === params.templateId;
      const onlyPortsChanged = hostPortsEdited && sameApp && envUnchanged;
      let restartParams: ServiceRestartParams;
      if (onlyPortsChanged) {
        restartParams = buildHostPortsRestartSpec(
          launchContainerPorts,
          currentHostPortsForEdit,
          selectHostPortInputs(launchContainerPorts, hostPortInputs),
          hostPortRange
        );
      } else {
        const respec = await buildTemplateRestartParams(
          selectedTemplate,
          templateEnvValues,
          supportsSecureTls(environment)
        );
        restartParams = hostPortsEdited
          ? {
              ...respec,
              ports: buildPortsRequest(
                launchContainerPorts,
                selectHostPortInputs(launchContainerPorts, hostPortInputs)
              ),
            }
          : respec;
      }
      const [job] = await withNodeAuth(selectedEnv.nodeInfo.id, nodeUri, (token) =>
        serviceRestart(nodeUri, token, targetServiceId, restartParams)
      );
      if (!job?.serviceId) {
        throw new Error('Node did not return a service id.');
      }
      rememberTemplateEnv({ serviceId: job.serviceId, template: selectedTemplate, values: templateEnvValues });
      posthog.capture('inference_service_relaunched', {
        serviceId: job.serviceId,
        mode: 'template_edit',
        templateId: selectedTemplate.id,
        hostPortsChanged: hostPortsEdited,
        portsOnly: onlyPortsChanged,
        branch,
      });
      await openLaunchedService(job.serviceId);
    } catch (error) {
      console.error('Failed to relaunch template service:', error);
      // A rejected port (out of range / taken) leaves the service on its current ports — keep the user
      // on the Edit form with the field error rather than an opaque banner.
      if (reportHostPortFailure(error)) {
        const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
        captureError('inference_service_relaunch_failed', error, { stage, branch });
        return;
      }
      setLaunchError(error instanceof Error ? error.message : 'Failed to relaunch service.');
      const stage = (error as Error & { stage?: string })?.stage ?? 'node_call';
      captureError('inference_service_relaunch_failed', error, { stage, branch });
    } finally {
      setLaunching(false);
    }
  }, [
    selectedTemplate,
    selectedEnv,
    account.address,
    targetServiceId,
    withNodeAuth,
    templateEnvValues,
    serviceRestart,
    openLaunchedService,
    branch,
    environment,
    hostPortsEdited,
    launchContainerPorts,
    hostPortInputs,
    currentHostPortsForEdit,
    params.templateId,
    reportHostPortFailure,
    hostPortRange,
  ]);

  const goToNextStep = useCallback(async () => {
    // Bail synchronously if a launch is already running — the disabled button only guards the NEXT
    // render, so a double-click before that commit would otherwise fire two escrow txs / launches.
    if (launchInFlightRef.current) {
      return;
    }
    launchInFlightRef.current = true;
    posthog.capture('inference_launch_clicked', {
      mode: launchMode,
      flowType,
      totalCost,
      durationSeconds: jobDurationSeconds,
      branch,
    });
    try {
      // Validate host ports on both a fresh launch and an Edit (ports can be re-pinned in both). Not on
      // prolong, which never touches ports. A bad value keeps the user on this form with field errors.
      if (!isProlongMode) {
        const errors = validateHostPorts(selectHostPortInputs(launchContainerPorts, hostPortInputs), hostPortRange);
        if (Object.keys(errors).length) {
          reportHostPortFailure(new HostPortsValidationError(errors));
          return;
        }
        // More container ports than the node allows per service — block before any escrow/relaunch.
        const overMax = exceedsMaxPortsPerService(environment, launchContainerPorts.length);
        if (overMax !== null) {
          const notice = `This node allows at most ${overMax} ports per service.`;
          setHostPortSectionError(notice);
          setLaunchError(notice);
          return;
        }
        setHostPortSectionError(null);
        // Block a port the node already has in use, BEFORE the escrow deposit. Only dial when a port is
        // pinned (an all-auto launch costs no extra round-trip); re-fetch right before blocking so a
        // stale snapshot can't reject a freed port, and block ONLY on a fresh node read (`read.fresh`) —
        // a failed/stale read falls through to the node's own authoritative check rather than guess.
        const pinned = launchContainerPorts.some((port) => (hostPortInputs[port] ?? '').trim() !== '');
        if (pinned) {
          const read = await refreshLiveEnv(true);
          const inUse = read.fresh
            ? hostPortsInUseErrors(read.env, selectHostPortInputs(launchContainerPorts, hostPortInputs), {
                containerPorts: launchContainerPorts,
                ownCurrentPorts: isEditMode ? currentHostPortsForEdit : undefined,
              })
            : {};
          if (Object.keys(inUse).length) {
            setHostPortErrors(inUse);
            setHostPortSectionError('Pick a free host port, then try again.');
            setLaunchError('A host port you picked is already in use on this node.');
            return;
          }
        }
      }
      // Prolong just extends the running service's paid window (serviceExtend reuses the job's stored
      // resources — same GPU/session, no re-allocation). It's flow-agnostic, so check it before the
      // template branch: otherwise a template prolong falls into runTemplateLaunch and mints a fresh
      // service, which re-checks GPU availability and fails ("Not enough available gpu globally") since
      // the running service already holds the GPU.
      if (isProlongMode) {
        await prolongService();
        return;
      }
      if (asksPassword && !isValidServicePassword(servicePassword)) {
        setLaunchError(SERVICE_PASSWORD_RULE);
        return;
      }
      // Template flow: edit re-entry reconfigures the running service in place (serviceRestart, same
      // image + paid window); otherwise mint a fresh service.
      if (flowType === InferenceFlowType.Template) {
        if (isEditMode) {
          await relaunchTemplateService();
        } else {
          await runTemplateLaunch();
        }
        return;
      }
      // Edit → restart the existing service in place (keeps port + elapsed time); never a fresh start.
      if (isEditMode) {
        await relaunchService();
        return;
      }
      await runFreshLaunch();
    } finally {
      launchInFlightRef.current = false;
    }
  }, [
    flowType,
    runTemplateLaunch,
    relaunchTemplateService,
    isProlongMode,
    prolongService,
    isEditMode,
    relaunchService,
    runFreshLaunch,
    asksPassword,
    servicePassword,
    launchMode,
    totalCost,
    jobDurationSeconds,
    branch,
    hostPortInputs,
    launchContainerPorts,
    reportHostPortFailure,
    environment,
    refreshLiveEnv,
    currentHostPortsForEdit,
    setHostPortErrors,
    setHostPortSectionError,
    hostPortRange,
  ]);

  return (
    <Container className="pageRoot">
      <SectionTitle
        moreReadable
        title="Inference"
        subTitle={
          isProlongMode
            ? 'Prolong your running service'
            : flowType === InferenceFlowType.Template
              ? 'Launch an app on an Ocean Node'
              : 'Launch a model on an Ocean Node'
        }
        contentBetween={
          isProlongMode ? undefined : (
            <InferenceStepper
              currentStep="payment"
              edit={isEditMode}
              flowType={flowType}
              template={selectedTemplate}
              showTemplateConfig={needsConfigStep}
            />
          )
        }
      />
      <div className="pageContentWrapper">
        {!hydrateFromUrlFinished ? (
          <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
            <div className="textSecondary">Loading selection…</div>
          </Card>
        ) : hydrationFailed ? (
          <InferenceHydrationError />
        ) : (
          <>
            <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
              {/* Payment summary — hidden in edit mode (same env, no re-pay) and while the wallet is
                  disconnected, where escrow/wallet balances read as 0 and would misrepresent the cost. */}
              {!isEditMode &&
                (!account.address ? (
                  <div className="textSecondary">Connect your wallet to see payment details.</div>
                ) : selectedEnv ? (
                  loadingPaymentInfo && escrowBalance === null && walletBalance === null ? (
                    <CircularProgress className="alignSelfCenter" />
                  ) : paymentInfoError ? (
                    <div className="flexColumn gapSm">
                      <div className="textAccent1">Unable to read your balances: {paymentInfoError}</div>
                      <Button
                        className="alignSelfStart"
                        color="accent1"
                        onClick={() => loadPaymentInfo()}
                        size="sm"
                        type="button"
                        variant="outlined"
                      >
                        Retry
                      </Button>
                    </div>
                  ) : (
                    <PaymentSummary
                      authorizations={authorizations}
                      escrowBalance={escrowBalance ?? 0}
                      isOpfEligible={isOpfEligible}
                      loadPaymentInfo={loadPaymentInfo}
                      nodeAddress={selectedEnv?.environment.consumerAddress}
                      nodeUri={selectedNodeUri}
                      subsidyJobType={SubsidyJobType.SERVICE}
                      topupSource="inference"
                      totalCost={totalCost}
                      walletBalance={walletBalance ?? 0}
                      walletTopup={
                        paymentInfoReady && !needsWorkloadCheck && !launching && (
                          <SessionTopup
                            key={`${account.address}:${selectedEnv.nodeInfo.id}:${payerCost}:${walletBalance}:${escrowBalance}`}
                            consumer={account.address}
                            checkingSubsidy={isSubsidyQuoting}
                            loadPaymentInfo={loadPaymentInfo}
                            payerCost={payerCost}
                            escrowBalance={escrowBalance}
                            walletBalance={walletBalance}
                          />
                        )
                      }
                      workload={subsidyWorkload}
                    />
                  )
                ) : (
                  <div className="textSecondary">Select an environment first.</div>
                ))}

              {/* Models */}
              {!isProlongMode && (
                <>
                  <HostPortsInput
                    containerPorts={launchContainerPorts}
                    values={hostPortInputs}
                    range={hostPortRange}
                    errors={hostPortErrors}
                    sectionError={hostPortSectionError}
                    onChange={setHostPortInputs}
                    statuses={hostPortStatuses}
                    usedHostPorts={environment?.serviceOnDemand?.usedHostPorts}
                  />
                  {hostPortsEdited && (
                    <div role="alert" className="textAccent1">
                      After restart, each changed port will have a new endpoint URL. Its old URL will stop working.
                    </div>
                  )}
                </>
              )}
              {models.length > 0 && (
                <>
                  <div className={styles.sectionHead}>
                    <h3>Models</h3>
                    <span className="textSecondary">Expand for launch parameters</span>
                  </div>
                  <InferenceModelList models={models} />
                </>
              )}
              {/* Template (app flow) — same treatment as the Models section above: a summary row with
                  the full container spec + configured env vars behind a toggle. */}
              {selectedTemplate && (
                <>
                  <div className={styles.sectionHead}>
                    <h3>Template</h3>
                    <span className="textSecondary">Expand for container details</span>
                  </div>
                  <TemplateSummary envValues={templateEnvValues} template={selectedTemplate} />
                </>
              )}
              {/* Environment */}
              {selectedEnv && (
                <>
                  <div className={styles.sectionHead}>
                    <h3>Environment</h3>
                    <span className="textSecondary">
                      {/* Edit keeps the service's already-paid window (serviceRestart reuses the same
                          expiry), so this describes the existing session rather than a new one. */}
                      {isProlongMode ? 'Adding ' : isEditMode ? 'Session length ' : 'Running for '}
                      {formatDuration(displayDurationSeconds)}
                    </span>
                  </div>
                  <InferenceEnvironmentCard
                    durationSeconds={displayDurationSeconds}
                    // An Edit relaunch reuses the paid window: nothing is charged, so no price.
                    hidePrice={isEditMode}
                    environment={environment ?? selectedEnv.environment}
                    gpuSelection={gpuSelection}
                    gpuRequests={gpuPlan?.requests}
                    showSubsidy={isOpfEligible}
                    sizing={sizing}
                    nodeInfo={selectedEnv.nodeInfo}
                  />
                </>
              )}
              {belowRecommendedNote && <div className="textSecondary">{belowRecommendedNote}</div>}
              {asksPassword && (
                <>
                  <div className={styles.sectionHead}>
                    <h3>Password</h3>
                  </div>
                  <ServicePasswordInput
                    name={SERVICE_PASSWORD_ENV}
                    onChange={setServicePassword}
                    value={servicePassword}
                  />
                </>
              )}
              {launchError && <div className="textAccent1">{launchError}</div>}
            </Card>
            <InferenceNavigation
              hideSelection
              // Launch/extend/restart all need the wallet (auth token signature + escrow tx). When it
              // isn't connected, prompt the login modal instead of stranding the user on a dead button;
              // once connected, gate only on the P2P layer being ready.
              nextDisabled={
                account.address ? !isReady || (!needsWorkloadCheck && (paymentBlocked || isSubsidyQuoting)) : false
              }
              nextLabel={
                !account.address
                  ? 'Connect wallet'
                  : needsWorkloadCheck
                    ? 'Sign to check subsidy'
                    : paymentBlocked && !paymentInfoReady && !paymentInfoError
                      ? 'Checking balance…'
                      : isProlongMode
                        ? 'Pay & prolong'
                        : isEditMode
                          ? 'Relaunch'
                          : 'Pay & launch'
              }
              nextLoading={launching || checkingWorkload}
              onNext={!account.address ? login : needsWorkloadCheck ? checkRunningWorkload : goToNextStep}
              onPrev={goToPrevStep}
            />
          </>
        )}
      </div>
    </Container>
  );
};

export default PaymentPage;
