import { CHAIN_ID } from '@/constants/chains';
import { USDC } from '@/constants/tokens';
import type { NodeUri } from '@/contexts/P2PContext';
import { getRpc } from '@/lib/constants';
import { EscrowJobRef, EscrowLockCycle, EscrowLockStatus, toTokenAmount } from '@/lib/escrow-events';
import { withTimeout } from '@/lib/with-timeout';
import { recallCustomSubsidies } from '@/services/custom-subsidies-memory';
import { getNodeStatus } from '@/services/nodeService';
import {
  ComputeAlgorithm,
  filterSubsidyByAllowedImages,
  isNonEmpty,
  OneTimeSubsidyProvider,
  OPFSubsidyProvider,
  ServiceContainerSpec,
  SubsidyBucket,
  SubsidyImageContainer,
  SubsidyKind,
  SubsidyMode,
  SubsidyModeConfig,
  SubsidyView,
} from '@oceanprotocol/lib';
import { ethers } from 'ethers';

/** Values are part of the on-chain ABI. */
export enum SubsidyJobType {
  COMPUTE = 1,
  SERVICE = 2,
}

export const getSubsidyJobTypeName = (jobType: SubsidyJobType) =>
  jobType === SubsidyJobType.COMPUTE ? 'compute' : 'service';

export type SubsidyWindow = {
  limit: number;
  periodSeconds: number;
  remaining: number;
  resetsAt: Date | null;
  unlimited: boolean;
  used: number;
};

/** Prepaid covers the job when it starts; postpaid is refunded to the payer's escrow after it. */
export type SubsidyPayment = 'prepaid' | 'postpaid';

export type SubsidyAllowance = {
  limit: number;
  remaining: number;
  used: number;
};

/** Same-kind providers add up; the highest percentage wins. */
export type SubsidyProgram = {
  discount: { addresses: string[]; payments: SubsidyPayment[]; percent: number; windows: SubsidyWindow[] } | null;
  oneTime: { addresses: string[]; credit: number; payments: SubsidyPayment[]; percent: number } | null;
  /** Escrow lock order: one-time credits first, then discounts. */
  providers: string[];
};

/** `outOfFunds`: every provider of this kind holds no funds, whatever allowance the wallet has left. */
export type SubsidyUsage = {
  discount: { outOfFunds: boolean; remaining: number; windows: SubsidyWindow[] } | null;
  oneTime: (SubsidyAllowance & { outOfFunds: boolean }) | null;
  /** The wallet has allowance left, but only in providers that hold no funds to pay it. */
  outOfFunds: boolean;
  /** Every provider is paused or has the token disabled. */
  paused: boolean;
  /** On at least one provider's user access list. */
  userAllowed: boolean;
};

/**
 * Which program a provider belongs to. Set by program membership (`subsidyKind()`), never by percentage: the ON
 * one-time credit and discount providers are both deployed at 100%.
 */
export type SubsidyLineKind = 'custom' | 'discount' | 'one_time';

export type SubsidyQuoteLine = {
  address: string;
  amount: number;
  kind: SubsidyLineKind;
  payment: SubsidyPayment;
};

/** A node's subsidy rules for the current chain, as its status reports them. */
export type NodeSubsidyPolicy = {
  /** Provider address to the images it sponsors. A provider that isn't listed sponsors any image. */
  allowedImages: Record<string, string[]>;
  /** The node rejects a request that names a provider outside `providers`. */
  filter: boolean;
  providers: string[];
};

/** What a node's image rules read from a job: the image it runs, and whether the request overrides what runs in it. */
export type SubsidyWorkload = {
  container: SubsidyImageContainer;
  hasCustomEntrypoint: boolean;
};

export type SubsidyGateReason = 'image_not_allowed' | 'outside_node_set';

/** A provider the node wouldn't apply to the job, so it was left out of the quote. */
export type SubsidyGatedProvider = {
  address: string;
  kind: SubsidyLineKind;
  reason: SubsidyGateReason;
};

export type SubsidyQuote = {
  /** Custom providers that cover part of the job, in lock order. */
  custom: { address: string; amount: number; payment: SubsidyPayment }[];
  discount: number;
  gated: SubsidyGatedProvider[];
  /** Every provider that covers part of the job, in lock order (same order as `providers`). */
  lines: SubsidyQuoteLine[];
  oneTime: number;
  /** How the ON providers that cover part of the job pay. */
  opfPayments: SubsidyPayment[];
  /** Part of `total` refunded after the job, so the payer locks it up front. */
  postpaid: number;
  /** Prepaid providers first, then postpaid ones. */
  providers: string[];
  /** Every provider asked for a quote, including those that covered nothing. */
  quotedProviders: string[];
  total: number;
  /** Discount ignoring usage windows. */
  uncappedDiscount: number;
};

let _readSigner: ethers.VoidSigner | null = null;

const getReadSigner = () => {
  if (!_readSigner) {
    _readSigner = new ethers.VoidSigner(ethers.ZeroAddress, new ethers.JsonRpcProvider(getRpc()));
  }
  return _readSigner;
};

const getView = (address: string) => new SubsidyView(getReadSigner(), address, CHAIN_ID);

/** Escrow `maxSponsorsPerLock()`. */
const MAX_SPONSORS_PER_LOCK = 10;

export const getSubsidyProviderAddresses = (): string[] =>
  (process.env.NEXT_PUBLIC_SUBSIDY_PROVIDERS ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter((address) => ethers.isAddress(address));

const toWindow = (bucket: SubsidyBucket): SubsidyWindow => ({
  limit: Number(bucket.limit),
  periodSeconds: Number(bucket.periodSeconds),
  remaining: Number(bucket.remaining),
  resetsAt: Number(bucket.resetsAt) > 0 ? new Date(Number(bucket.resetsAt) * 1000) : null,
  unlimited: bucket.unlimited,
  used: Number(bucket.used),
});

const DAY_SECONDS = 86400;
const WEEK_SECONDS = 7 * DAY_SECONDS;
const ROLLING_MONTH_SECONDS = 4 * WEEK_SECONDS;

const toLimitWindow = (periodSeconds: number, limit: string): SubsidyWindow => ({
  limit: Number(limit),
  periodSeconds,
  remaining: Number(limit),
  resetsAt: null,
  unlimited: Number(limit) === 0,
  used: 0,
});

export const cappedWindows = (windows: SubsidyWindow[]) => windows.filter((window) => !window.unlimited);

export const getBindingWindow = (windows: SubsidyWindow[]): SubsidyWindow | null =>
  cappedWindows(windows).reduce<SubsidyWindow | null>(
    (min, window) => (!min || window.remaining < min.remaining ? window : min),
    null
  );

const mergeWindows = (windowSets: SubsidyWindow[][]): SubsidyWindow[] => {
  const byPeriod = new Map<number, SubsidyWindow>();
  for (const window of windowSets.flat()) {
    const merged = byPeriod.get(window.periodSeconds);
    if (!merged) {
      byPeriod.set(window.periodSeconds, { ...window });
      continue;
    }
    merged.limit += window.limit;
    merged.remaining += window.remaining;
    merged.used += window.used;
    merged.unlimited = merged.unlimited || window.unlimited;
    if (window.resetsAt && (!merged.resetsAt || window.resetsAt < merged.resetsAt)) {
      merged.resetsAt = window.resetsAt;
    }
  }
  return [...byPeriod.values()].sort((a, b) => a.periodSeconds - b.periodSeconds);
};

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

const minRemaining = (windows: SubsidyWindow[]) =>
  cappedWindows(windows).reduce((min, window) => Math.min(min, window.remaining), Infinity);

const uniquePayments = (payments: SubsidyPayment[]): SubsidyPayment[] => [...new Set(payments)].sort();

/** `null` when the provider can't subsidize a job. Providers that do both pay up front. */
const loadSubsidyPayment = async (address: string): Promise<SubsidyPayment | null> => {
  const view = getView(address);
  const [isLockProvider, hasModeConfig] = await Promise.all([view.isSubsidyLockProvider(), view.isSubsidyModeConfig()]);
  const modeConfig = hasModeConfig ? await view.subsidyModeConfig() : SubsidyModeConfig.BOTH;
  if (isLockProvider) {
    return modeConfig === SubsidyModeConfig.REFUND_ONLY ? 'postpaid' : 'prepaid';
  }
  return modeConfig === SubsidyModeConfig.PREPAID_ONLY ? null : 'postpaid';
};

type ProgramEntry = { address: string; payment: SubsidyPayment; percent: number } & (
  { credit: number; kind: SubsidyKind.ONE_TIME } | { kind: SubsidyKind.ROLLING_WINDOW; windows: SubsidyWindow[] }
);

const loadProgramEntry = async (address: string): Promise<ProgramEntry | null> => {
  const payment = await loadSubsidyPayment(address);
  if (!payment) {
    return null;
  }
  const kind = await getView(address).subsidyKind();
  if (kind === SubsidyKind.ONE_TIME) {
    const config = await new OneTimeSubsidyProvider(getReadSigner(), address, CHAIN_ID).getTokenConfig(
      USDC.address,
      USDC.decimals
    );
    if (!config.enabled) {
      return null;
    }
    return { address, credit: Number(config.defaultCredit), kind, payment, percent: Number(config.pctBps) / 100 };
  }
  if (kind === SubsidyKind.ROLLING_WINDOW) {
    const limits = await new OPFSubsidyProvider(getReadSigner(), address, CHAIN_ID).getTokenLimits(
      USDC.address,
      USDC.decimals
    );
    if (!limits.enabled) {
      return null;
    }
    const windows = [
      toLimitWindow(DAY_SECONDS, limits.daily),
      toLimitWindow(WEEK_SECONDS, limits.weekly),
      toLimitWindow(ROLLING_MONTH_SECONDS, limits.monthly),
    ];
    return { address, kind, payment, percent: Number(limits.pctBps) / 100, windows };
  }
  return null;
};

export const loadSubsidyProgram = async (
  addresses: string[] = getSubsidyProviderAddresses()
): Promise<SubsidyProgram | null> => {
  const results = await Promise.allSettled(addresses.map(loadProgramEntry));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(`Failed to read subsidy provider ${addresses[index]}`, result.reason);
    }
  });
  if (results.length > 0 && results.every((result) => result.status === 'rejected')) {
    throw new Error('Failed to read subsidy providers');
  }
  const entries = results.map((result) => (result.status === 'fulfilled' ? result.value : null));
  const oneTimes = entries.filter(
    (entry): entry is Extract<ProgramEntry, { kind: SubsidyKind.ONE_TIME }> => entry?.kind === SubsidyKind.ONE_TIME
  );
  const discounts = entries.filter(
    (entry): entry is Extract<ProgramEntry, { kind: SubsidyKind.ROLLING_WINDOW }> =>
      entry?.kind === SubsidyKind.ROLLING_WINDOW
  );
  if (oneTimes.length === 0 && discounts.length === 0) {
    return null;
  }
  return {
    discount:
      discounts.length > 0
        ? {
            addresses: discounts.map((entry) => entry.address),
            payments: uniquePayments(discounts.map((entry) => entry.payment)),
            percent: Math.max(...discounts.map((entry) => entry.percent)),
            windows: mergeWindows(discounts.map((entry) => entry.windows)),
          }
        : null,
    oneTime:
      oneTimes.length > 0
        ? {
            addresses: oneTimes.map((entry) => entry.address),
            credit: sum(oneTimes.map((entry) => entry.credit)),
            payments: uniquePayments(oneTimes.map((entry) => entry.payment)),
            percent: Math.max(...oneTimes.map((entry) => entry.percent)),
          }
        : null,
    providers: [...oneTimes, ...discounts].map((entry) => entry.address),
  };
};

/** Throws a readable error when the address can't be used as a custom subsidy. */
export const loadCustomSubsidyProgram = async (address: string): Promise<SubsidyProgram> => {
  if ((await getReadSigner().provider!.getCode(address)) === '0x') {
    throw new Error('No contract found at this address');
  }
  if (!(await getView(address).isSubsidyView())) {
    throw new Error("This contract isn't a subsidy");
  }
  const program = await loadSubsidyProgram([address]);
  if (!program) {
    throw new Error(`This subsidy can't pay for jobs in ${USDC.symbol}`);
  }
  return program;
};

export const isOpfSubsidyProvider = (address: string) =>
  getSubsidyProviderAddresses().some((provider) => provider.toLowerCase() === address.toLowerCase());

/** Stored addresses minus ON providers, which never count as custom. */
export const getCustomSubsidyAddresses = (payer: string): string[] =>
  recallCustomSubsidies(payer).filter((address) => !isOpfSubsidyProvider(address));

const loadCustomSubsidyProviders = async (payer: string): Promise<string[]> => {
  const addresses = getCustomSubsidyAddresses(payer);
  const entries = await Promise.allSettled(addresses.map(loadProgramEntry));
  return addresses.filter((_, index) => {
    const entry = entries[index];
    return entry.status === 'fulfilled' && !!entry.value;
  });
};

/** A balance that can't be read counts as funded. */
const loadIsOutOfFunds = async (address: string): Promise<boolean> => {
  try {
    return Number(await getView(address).availableBalance(USDC.address, USDC.decimals)) <= 0;
  } catch (error) {
    console.error(`Failed to read the balance of subsidy provider ${address}`, error);
    return false;
  }
};

export const loadSubsidyUsage = async (program: SubsidyProgram, payer: string): Promise<SubsidyUsage> => {
  const readReports = (addresses: string[]) =>
    Promise.all(
      addresses.map(async (address) => {
        const [report, outOfFunds] = await Promise.all([
          getView(address).subsidyBuckets(payer, USDC.address, USDC.decimals),
          loadIsOutOfFunds(address),
        ]);
        return { ...report, outOfFunds };
      })
    );
  const [oneTimeReports, discountReports] = await Promise.all([
    readReports(program.oneTime?.addresses ?? []),
    readReports(program.discount?.addresses ?? []),
  ]);
  const reports = [...oneTimeReports, ...discountReports];
  const oneTimeBuckets = oneTimeReports.flatMap((report) => report.buckets.slice(0, 1));
  const discountWindowSets = discountReports.map((report) => report.buckets.map(toWindow));
  const discount =
    discountReports.length > 0
      ? {
          outOfFunds: discountReports.every((report) => report.outOfFunds),
          remaining: sum(discountWindowSets.map(minRemaining)),
          windows: mergeWindows(discountWindowSets),
        }
      : null;
  const oneTime =
    oneTimeBuckets.length > 0
      ? {
          limit: sum(oneTimeBuckets.map((bucket) => Number(bucket.limit))),
          outOfFunds: oneTimeReports.every((report) => report.outOfFunds),
          remaining: sum(oneTimeBuckets.map((bucket) => Number(bucket.remaining))),
          used: sum(oneTimeBuckets.map((bucket) => Number(bucket.used))),
        }
      : null;
  const providerRemaining = [
    ...oneTimeReports.map((report) => Number(report.buckets[0]?.remaining ?? 0)),
    ...discountWindowSets.map(minRemaining),
  ];
  const drawable = reports.filter((_, index) => providerRemaining[index] > 0);
  return {
    discount,
    oneTime,
    outOfFunds: drawable.length > 0 && drawable.every((report) => report.outOfFunds),
    paused: reports.length > 0 && reports.every((report) => report.paused || !report.tokenEnabled),
    userAllowed: reports.some((report) => report.userAllowed),
  };
};

export const isNodeSubsidized = async (program: SubsidyProgram, nodeAddress: string): Promise<boolean> => {
  const allowed = await Promise.all(program.providers.map((address) => getView(address).isNodeAllowed(nodeAddress)));
  return allowed.some(Boolean);
};

const NODE_STATUS_TIMEOUT_MS = 15_000;

/** `null` for a node that reports no subsidy rules: it predates provider lists and ignores the one it is sent. */
export const loadNodeSubsidyPolicy = async (nodeUri: NodeUri): Promise<NodeSubsidyPolicy | null> => {
  const status = await withTimeout((signal) => getNodeStatus(nodeUri, signal), NODE_STATUS_TIMEOUT_MS, 'Node status');
  if (!status.subsidyProviders) {
    return null;
  }
  const providers = status.subsidyProviders[String(CHAIN_ID)];
  return {
    allowedImages: status.subsidyProviderAllowedImages ?? {},
    filter: status.subsidyProviderFilter ?? false,
    providers: Array.isArray(providers) ? providers : [],
  };
};

/** Works for start params and for a running service alike. */
export const serviceWorkload = (
  spec: Pick<ServiceContainerSpec, 'checksum' | 'dockerCmd' | 'dockerEntrypoint' | 'dockerfile' | 'image' | 'tag'>
): SubsidyWorkload => ({
  container: { checksum: spec.checksum, dockerfile: spec.dockerfile, image: spec.image, tag: spec.tag },
  hasCustomEntrypoint: isNonEmpty(spec.dockerEntrypoint) || isNonEmpty(spec.dockerCmd),
});

/** An algorithm the caller supplies counts as a custom entrypoint: the image runs whatever it is handed. */
export const computeWorkload = (algorithm: ComputeAlgorithm): SubsidyWorkload => ({
  container: algorithm.meta?.container ?? {},
  hasCustomEntrypoint:
    isNonEmpty(algorithm.meta?.container?.entrypoint) ||
    isNonEmpty(algorithm.meta?.rawcode) ||
    algorithm.fileObject != null ||
    isNonEmpty(algorithm.documentId) ||
    isNonEmpty(algorithm.serviceId),
});

/**
 * A compute job whose algorithm isn't written yet. The dashboard always sends an entrypoint with the algorithm, which
 * no provider with image rules accepts, so the image doesn't matter.
 */
export const COMPUTE_WORKLOAD: SubsidyWorkload = { container: {}, hasCustomEntrypoint: true };

/**
 * Mirrors what the node does with a provider list: it rejects the request when its filter is on and a provider is
 * outside its own set, and silently leaves out a provider whose image rules the job doesn't meet.
 * Without a policy nothing is dropped. Without a workload, every provider with image rules is.
 */
export const gateSubsidyProviders = ({
  addresses,
  policy,
  workload,
}: {
  addresses: string[];
  policy: NodeSubsidyPolicy | null;
  workload: SubsidyWorkload | null;
}): { dropped: { address: string; reason: SubsidyGateReason }[]; kept: string[] } => {
  if (!policy) {
    return { dropped: [], kept: addresses };
  }
  const nodeSet = new Set(policy.providers.map((address) => address.toLowerCase()));
  const isAccepted = (address: string) => !policy.filter || nodeSet.has(address.toLowerCase());
  const image = filterSubsidyByAllowedImages(
    addresses.filter(isAccepted),
    workload?.container,
    workload?.hasCustomEntrypoint ?? false,
    policy.allowedImages
  );
  return {
    dropped: [
      ...addresses
        .filter((address) => !isAccepted(address))
        .map((address) => ({ address, reason: 'outside_node_set' as const })),
      ...image.dropped.map((address) => ({ address, reason: 'image_not_allowed' as const })),
    ],
    kept: image.kept,
  };
};

/**
 * Prepaid providers cover the job at lock, postpaid ones refund part of what the payer locked at claim.
 * Each provider sees what the previous ones left uncovered.
 * Order: custom prepaid, custom postpaid, ON prepaid, ON postpaid; custom ones keep the order added.
 * A custom provider that fails to quote is skipped. Providers the node wouldn't apply are not quoted (`gated`).
 */
export const quoteSubsidy = async ({
  cost,
  customProviders = [],
  jobType,
  nodeAddress,
  payer,
  policy,
  program,
  workload,
}: {
  cost: number;
  customProviders?: string[];
  jobType: SubsidyJobType;
  nodeAddress: string;
  payer: string;
  policy: NodeSubsidyPolicy | null;
  program: SubsidyProgram | null;
  workload: SubsidyWorkload | null;
}): Promise<SubsidyQuote> => {
  const amount = cost.toFixed(USDC.decimals);
  const programAddresses = new Set(program?.providers.map((address) => address.toLowerCase()));
  const gate = gateSubsidyProviders({
    addresses: [
      ...customProviders.filter((address) => !programAddresses.has(address.toLowerCase())),
      ...(program?.providers ?? []),
    ],
    policy,
    workload,
  });
  const programProviders = gate.kept.filter((address) => programAddresses.has(address.toLowerCase()));
  const custom = gate.kept.filter((address) => !programAddresses.has(address.toLowerCase()));
  const discountAddresses = new Set(program?.discount?.addresses);
  const oneTimeAddresses = new Set(program?.oneTime?.addresses);
  const kindOf = (address: string): SubsidyLineKind =>
    oneTimeAddresses.has(address) ? 'one_time' : discountAddresses.has(address) ? 'discount' : 'custom';

  const withCustomFallback = async <T>(address: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (error) {
      if (!custom.includes(address)) {
        throw error;
      }
      console.error(`Failed to quote custom subsidy ${address}`, error);
      return null;
    }
  };

  const paymentList = await Promise.all(
    [...custom, ...programProviders].map(async (address) => {
      const [payment, outOfFunds] = await Promise.all([
        withCustomFallback(address, () => loadSubsidyPayment(address)),
        loadIsOutOfFunds(address),
      ]);
      return { address, outOfFunds, payment };
    })
  );
  const payments: Record<string, SubsidyPayment> = {};
  for (const { address, outOfFunds, payment } of paymentList) {
    if (payment && !outOfFunds) {
      payments[address] = payment;
    }
  }
  const byPayment = (addresses: string[]) =>
    (['prepaid', 'postpaid'] as const).flatMap((payment) =>
      addresses.filter((address) => payments[address] === payment)
    );
  const order = [...byPayment(custom), ...byPayment(programProviders)];

  const quoteProvider = async (address: string, subsidyNeeded: number) => {
    const view = getView(address);
    const args = [nodeAddress, payer, jobType, USDC.address, amount, subsidyNeeded.toFixed(USDC.decimals)] as const;
    if (payments[address] === 'postpaid' && !(await view.isSubsidyViewV2())) {
      return Number((await view.quoteSubsidy(...args, USDC.decimals)).subsidy);
    }
    const mode = payments[address] === 'prepaid' ? SubsidyMode.PREFUNDED : SubsidyMode.REIMBURSEMENT;
    return Number((await view.quoteSubsidyByMode(...args, mode, USDC.decimals)).subsidy);
  };

  let remaining = cost;
  let discountBase: number | null = null;
  const covered: Record<string, number> = {};
  const quotedProviders: string[] = [];
  const prepaidCount = () => Object.keys(covered).filter((address) => payments[address] === 'prepaid').length;
  for (const address of order) {
    if (remaining <= 0) {
      break;
    }
    if (payments[address] === 'prepaid' && prepaidCount() >= MAX_SPONSORS_PER_LOCK) {
      continue;
    }
    if (discountAddresses.has(address) && discountBase === null) {
      discountBase = remaining;
    }
    quotedProviders.push(address);
    const quoted = await withCustomFallback(address, () => quoteProvider(address, remaining));
    const subsidy = Math.min(quoted ?? 0, remaining);
    if (subsidy > 0) {
      covered[address] = subsidy;
      remaining -= subsidy;
    }
  }
  const coveredBy = (addresses: string[] = []) => sum(addresses.map((address) => covered[address] ?? 0));
  const oneTime = coveredBy(program?.oneTime?.addresses);
  const discount = coveredBy(program?.discount?.addresses);
  const customCovered = custom
    .filter((address) => covered[address] > 0)
    .map((address) => ({ address, amount: covered[address], payment: payments[address] }));
  const providers = order.filter((address) => covered[address] > 0);
  const isDiscountQuoted = programProviders.some((address) => discountAddresses.has(address));
  return {
    custom: customCovered,
    discount,
    gated: gate.dropped.map(({ address, reason }) => ({ address, kind: kindOf(address), reason })),
    lines: providers.map((address) => ({
      address,
      amount: covered[address],
      kind: kindOf(address),
      payment: payments[address],
    })),
    oneTime,
    opfPayments: uniquePayments(
      providers.filter((address) => programAddresses.has(address.toLowerCase())).map((address) => payments[address])
    ),
    postpaid: coveredBy(providers.filter((address) => payments[address] === 'postpaid')),
    providers,
    quotedProviders,
    total: sum(Object.values(covered)),
    uncappedDiscount:
      program?.discount && isDiscountQuoted ? ((discountBase ?? remaining) * program.discount.percent) / 100 : 0,
  };
};

export const getProgramPayments = (program: SubsidyProgram): SubsidyPayment[] =>
  uniquePayments([...(program.oneTime?.payments ?? []), ...(program.discount?.payments ?? [])]);

export const getUpfrontCost = (cost: number, quote: SubsidyQuote | undefined) =>
  Math.max(0, cost - (quote ? quote.total - quote.postpaid : 0));

/** Why `resolveJobSubsidy` did or didn't name providers for a job. */
export type JobSubsidyStatus = 'covered' | 'error' | 'no_providers' | 'not_covered' | 'zero_cost';

export type JobSubsidy = {
  /** Set when `status` is `error`. */
  error?: string;
  /**
   * Sent to the node as is. `undefined` leaves the choice to the node, which then uses its own configured providers;
   * an empty list tells it to apply no subsidy.
   */
  providers: string[] | undefined;
  /** `null` when nothing was quoted (`zero_cost`, `no_providers`, `error`). */
  quote: SubsidyQuote | null;
  status: JobSubsidyStatus;
};

/**
 * Quotes the subsidy for a job about to start. Never throws.
 * When nothing is quoted, a job the ON subsidy covers leaves the choice to the node. Any other job only gets custom
 * providers, and tells the node to apply no subsidy instead of falling back to its choice.
 * The node's rules are read fresh, so the providers sent are the ones it accepts now.
 */
export const resolveJobSubsidy = async ({
  cost,
  isOpfEligible,
  jobType,
  nodeAddress,
  nodeUri,
  payer,
  workload,
}: {
  cost: number;
  isOpfEligible: boolean;
  jobType: SubsidyJobType;
  nodeAddress: string;
  nodeUri: NodeUri;
  payer: string;
  workload: SubsidyWorkload | null;
}): Promise<JobSubsidy> => {
  const fallback = isOpfEligible ? undefined : [];
  if (cost <= 0) {
    return { providers: fallback, quote: null, status: 'zero_cost' };
  }
  try {
    const [program, customProviders] = await Promise.all([
      isOpfEligible ? loadSubsidyProgram() : null,
      loadCustomSubsidyProviders(payer),
    ]);
    if (!program && customProviders.length === 0) {
      return { providers: fallback, quote: null, status: 'no_providers' };
    }
    const policy = await loadNodeSubsidyPolicy(nodeUri);
    const quote = await quoteSubsidy({ cost, customProviders, jobType, nodeAddress, payer, policy, program, workload });
    return quote.providers.length > 0
      ? { providers: quote.providers, quote, status: 'covered' }
      : { providers: fallback, quote, status: 'not_covered' };
  } catch (error) {
    console.error('Failed to resolve subsidy providers for job', error);
    return {
      error: error instanceof Error ? error.message : String(error),
      providers: fallback,
      quote: null,
      status: 'error',
    };
  }
};

export type SubsidyHistoryEntry = {
  /** What the job or service cost in total, before the subsidy. */
  cost: number;
  custom: number;
  date: Date | null;
  discount: number;
  id: string;
  job: EscrowJobRef | null;
  jobId: string;
  node: string;
  oneTime: number;
  paid: number;
  status: EscrowLockStatus;
  total: number;
};

/**
 * Newest first. Canceled locks are dropped: their subsidy went back to the program.
 * Providers no longer in the program or the custom list count as discount.
 */
export const buildSubsidyHistory = (
  program: SubsidyProgram | null,
  customProviders: string[],
  cycles: EscrowLockCycle[]
): SubsidyHistoryEntry[] => {
  const oneTimeAddresses = new Set(program?.oneTime?.addresses.map((address) => address.toLowerCase()));
  const customAddresses = new Set(customProviders.map((address) => address.toLowerCase()));
  const sumProviders = (cycle: EscrowLockCycle, isIncluded: (provider: string) => boolean) =>
    toTokenAmount(
      [...cycle.subsidyByProvider]
        .filter(([provider]) => isIncluded(provider))
        .reduce((total, [, amount]) => total + amount, BigInt(0)),
      cycle.token
    );
  return cycles
    .filter((cycle) => cycle.status !== 'canceled')
    .map((cycle) => {
      const oneTime = sumProviders(cycle, (provider) => oneTimeAddresses.has(provider));
      const custom = sumProviders(cycle, (provider) => customAddresses.has(provider));
      const total = sumProviders(cycle, () => true);
      const discount = total - oneTime - custom;
      return {
        cost: cycle.cost,
        custom,
        date: cycle.timestamp ? new Date(cycle.timestamp * 1000) : null,
        discount,
        id: cycle.id,
        job: cycle.job,
        jobId: cycle.jobId,
        node: cycle.payee,
        oneTime,
        paid: Math.max(0, cycle.cost - total),
        status: cycle.status,
        total,
      };
    })
    .filter((entry) => entry.total > 0)
    .reverse();
};

const PERIOD_LABELS: Record<number, string> = {
  [DAY_SECONDS]: 'day',
  [WEEK_SECONDS]: 'week',
};

export const formatSubsidyPeriod = (periodSeconds: number): string => {
  if (PERIOD_LABELS[periodSeconds]) {
    return PERIOD_LABELS[periodSeconds];
  }
  const days = Math.round(periodSeconds / DAY_SECONDS);
  return days === 1 ? 'day' : `${days} days`;
};

export const formatSubsidyReset = (resetsAt: Date): string => {
  const day = resetsAt.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
  const time = resetsAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `${day}, ${time}`;
};

const SHORTFALL_PATTERN = /does not have enough funds|Exceeds maxLockedAmount/i;

/** Replaces an escrow-shortfall lock revert with a readable error. */
export const startWithSubsidy = async <T>(start: () => Promise<T>) => {
  try {
    return await start();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (SHORTFALL_PATTERN.test(message)) {
      throw new Error(
        "Your job didn't start: your escrow funds or authorization don't cover your share of the cost. Nothing was charged. Check your escrow and try again."
      );
    }
    throw error;
  }
};
