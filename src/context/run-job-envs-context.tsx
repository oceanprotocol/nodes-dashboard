import { getApiRoute } from '@/config';
import { CHAIN_ID } from '@/constants/chains';
import { isInferenceNode, ON_INFERENCE_NODES } from '@/constants/nodes';
import { USDC } from '@/constants/tokens';
import { directNodeCommandJson } from '@/lib/direct-node-command';
import { withTimeout } from '@/lib/with-timeout';
import { ApiPaginationResponse } from '@/types/api';
import { NodeEnvironments } from '@/types/environments';
import { EnvironmentsFilters } from '@/types/filters';
import { GPUPopularityDisplay, GPUPopularityStats } from '@/types/nodes';
import { PROTOCOL_COMMANDS } from '@oceanprotocol/lib';
import axios from 'axios';
import { createContext, ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';

const INITIAL_PAGE = 1;
// Server page size. Consumers filter each page client-side (service-on-demand support, USDC fee), so
// a server page can contribute zero visible rows.
const PAGE_SIZE = 20;
// The monitor stamps `computeEnvironments.timestamp` every time it reaches a node (every few minutes),
// so an older snapshot means the node stopped answering. 6h outlasts the monitor's first suspension
// (4h after 3 failed checks), so a node that just came back isn't dropped.
const OFFLINE_AFTER_MS = 6 * 60 * 60 * 1000;
// Live nodes answer the gateway in ~1.5s, dead ones get a 404 in ~3.5s.
const PING_TIMEOUT_MS = 5_000;
// One page holding every row, so Ocean's own nodes can be pinned on top: `/envs` only sorts by score or
// price and has no node-id filter (same over-fetch as use-template-envs).
const ALL_ENVS_PAGE_SIZE = 1000;

// Offline nodes keep their last benchmark score, so without this they top the "Best score" ranking.
const isNodeOnline = (node: NodeEnvironments) => Date.now() - node.computeEnvironments.timestamp < OFFLINE_AFTER_MS;

// Live double check: one gateway status call per node (`/envs` returns one row per env). No multiaddrs:
// advertised ones can be stale, and the gateway's own peer lookup reaches nodes they don't.
const keepReachable = async (envs: NodeEnvironments[]) => {
  const ids = [...new Set(envs.map((node) => node.id))];
  const pings = await Promise.allSettled(
    ids.map((peerId) =>
      withTimeout(
        (signal) => directNodeCommandJson({ command: PROTOCOL_COMMANDS.STATUS, label: 'Node ping', peerId, signal }),
        PING_TIMEOUT_MS,
        'Node ping'
      )
    )
  );
  const reachable = ids.filter((_, i) => pings[i].status === 'fulfilled');
  return envs.filter((node) => reachable.includes(node.id));
};

export type RawFilters = {
  free?: boolean;
  network?: string;
  fromMaxJobDuration?: number;
  gpuName?: string[];
  minimumCPU?: number;
  minimumRAM?: number;
  minimumStorage?: number;
};

export const DEFAULT_FILTERS: RawFilters = {
  network: String(CHAIN_ID),
};

/** Client-side visibility test a consumer applies to each env (service-on-demand, fee token, …).
 *  Passed to `loadMoreEnvs` so the fetch loop can tell a page that contributes nothing visible from
 *  one that does, and keep paging instead of stopping on a page that would render empty.
 *
 *  The owning node comes through as the second argument so a consumer can also gate on node identity
 *  (the inference picker allows only ON_INFERENCE_NODES) — without it, a page holding only
 *  disallowed nodes reads as "gained visible" and the loop stops on a list that renders empty. */
export type EnvVisibilityFilter = (
  env: NodeEnvironments['computeEnvironments']['environments'][number],
  node: NodeEnvironments
) => boolean;

type RunJobEnvsContextType = {
  fetchGpus: () => Promise<void>;
  filters: RawFilters;
  filtersUnmetFallback: boolean;
  gpus: GPUPopularityDisplay;
  loading: boolean;
  /** Pages forward until at least one env passing `isVisible` is found, or the last page is reached.
   *  Omit `isVisible` to advance exactly one page. */
  loadMoreEnvs: (isVisible?: EnvVisibilityFilter) => Promise<void>;
  nodeEnvs: NodeEnvironments[];
  paginationResponse: ApiPaginationResponse | null;
  setFilters: (filters: RawFilters) => void;
  setSort: (sort: string) => void;
  sort: string | null;
};

const RunJobEnvsContext = createContext<RunJobEnvsContextType | undefined>(undefined);

export const RunJobEnvsProvider = ({ children }: { children: ReactNode }) => {
  const [crtPage, setCrtPage] = useState(INITIAL_PAGE);
  // Mirrors crtPage for the multi-page load loop, which advances faster than state settles.
  const pageRef = useRef(INITIAL_PAGE);
  // Bumped by every new search. The ping wait lets an older search finish after a newer one, so a fetch
  // only commits (and clears loading) while its search is still the current one.
  const searchRef = useRef(0);
  const [filters, setFilters] = useState<RawFilters>(DEFAULT_FILTERS);
  const [filtersUnmetFallback, setFiltersUnmetFallback] = useState(false);
  const [gpus, setGpus] = useState<GPUPopularityDisplay>([]);
  const [loading, setLoading] = useState(false);
  const [nodeEnvs, setNodeEnvs] = useState<NodeEnvironments[]>([]);
  const [paginationResponse, setPaginationResponse] = useState<ApiPaginationResponse | null>(null);
  const [sort, setSort] = useState<string>(JSON.stringify({ benchmarkTotalScore: 'desc' }));

  const buildFilterParams = useCallback((rawFilters?: RawFilters) => {
    if (!rawFilters) {
      return undefined;
    }
    const filterParams: EnvironmentsFilters = { feeToken: { operator: 'eq', value: USDC.address } };
    if (rawFilters.network) {
      filterParams.network = { operator: 'eq', value: rawFilters.network };
    }
    if (rawFilters.fromMaxJobDuration || rawFilters.fromMaxJobDuration === 0) {
      filterParams.fromMaxJobDuration = { operator: 'gte', value: rawFilters.fromMaxJobDuration };
    }
    if (rawFilters.gpuName && rawFilters.gpuName.length > 0) {
      filterParams.gpuName = { operator: 'in', value: JSON.stringify(rawFilters.gpuName) };
    }
    if (rawFilters.minimumCPU || rawFilters.minimumCPU === 0) {
      filterParams.minimumCPU = { operator: 'gte', value: rawFilters.minimumCPU };
    }
    if (rawFilters.minimumRAM || rawFilters.minimumRAM === 0) {
      filterParams.minimumRAM = { operator: 'gte', value: rawFilters.minimumRAM };
    }
    if (rawFilters.minimumStorage || rawFilters.minimumStorage === 0) {
      filterParams.minimumStorage = { operator: 'gte', value: rawFilters.minimumStorage };
    }
    if (rawFilters.free) {
      filterParams.free = { operator: 'eq', value: rawFilters.free };
    }
    return filterParams;
  }, []);

  const fetchEnvironments = useCallback(
    async ({
      filters,
      operation,
      pageNumber,
      pageSize,
      sort,
    }: {
      filters?: RawFilters;
      operation: 'new-search' | 'load-more';
      pageNumber: number;
      pageSize: number;
      sort: string | null;
    }): Promise<{ envs: NodeEnvironments[]; pagination: ApiPaginationResponse } | null> => {
      const search = operation === 'new-search' ? ++searchRef.current : searchRef.current;
      setLoading(true);
      try {
        const getEnvs = (page: number, size: number) =>
          axios.get<{
            envs: NodeEnvironments[];
            fallback?: boolean;
            pagination: ApiPaginationResponse;
          }>(getApiRoute('environments'), {
            params: {
              filters: JSON.stringify(buildFilterParams(filters)),
              page,
              pageSize: size,
              sort,
            },
          });
        const [response, all] = await Promise.all([
          getEnvs(pageNumber, pageSize),
          operation === 'new-search' ? getEnvs(INITIAL_PAGE, ALL_ENVS_PAGE_SIZE) : null,
        ]);
        if (response.data) {
          // Ocean's own nodes go first, in ON_INFERENCE_NODES order, and are dropped from the pages.
          const pinned = (all?.data.envs ?? [])
            .filter((node) => isInferenceNode(node.id))
            .sort((a, b) => ON_INFERENCE_NODES.indexOf(a.id) - ON_INFERENCE_NODES.indexOf(b.id));
          const paged = response.data.envs.filter((node) => !isInferenceNode(node.id));
          const envs = await keepReachable([...pinned, ...paged].filter(isNodeOnline));
          // A newer search started meanwhile: drop these results (null also stops the load-more loop).
          if (search !== searchRef.current) {
            return null;
          }
          setFiltersUnmetFallback(response.data.fallback ?? false);
          setPaginationResponse(response.data.pagination);
          if (operation === 'load-more') {
            setNodeEnvs((prev) => [...prev, ...envs]);
          } else {
            setNodeEnvs(envs);
          }
          return { envs, pagination: response.data.pagination };
        }
        return null;
      } catch (error) {
        console.error('Failed to fetch environments:', error);
        return null;
      } finally {
        if (search === searchRef.current) {
          setLoading(false);
        }
      }
    },
    [buildFilterParams]
  );

  // Page forward until a page contributes at least one env the caller can actually show, or we hit
  // the last page. Without this, a page whose envs are all filtered out client-side renders as an
  // empty list even though later pages hold matches. The page cursor is tracked in a ref because the
  // loop advances several pages within a single call, faster than state would settle.
  const loadMoreEnvs = useCallback(
    async (isVisible?: EnvVisibilityFilter) => {
      let page = pageRef.current;
      for (;;) {
        page += 1;
        pageRef.current = page;
        setCrtPage(page);
        const result = await fetchEnvironments({
          filters,
          operation: 'load-more',
          pageNumber: page,
          pageSize: PAGE_SIZE,
          sort,
        });
        // Request failed — stop rather than hammering the API; the button stays for a manual retry.
        if (!result) {
          return;
        }
        // No filter supplied: caller just wants the next page.
        if (!isVisible) {
          return;
        }
        const gainedVisible = result.envs.some((node) =>
          node.computeEnvironments.environments.some((env) => isVisible(env, node))
        );
        if (gainedVisible || page >= result.pagination.totalPages) {
          return;
        }
      }
    },
    [fetchEnvironments, filters, sort]
  );

  useEffect(() => {
    setCrtPage(INITIAL_PAGE);
    pageRef.current = INITIAL_PAGE;
    fetchEnvironments({
      filters,
      operation: 'new-search',
      pageNumber: INITIAL_PAGE,
      pageSize: PAGE_SIZE,
      sort,
    });
  }, [fetchEnvironments, filters, sort]);

  const fetchGpus = useCallback(async () => {
    try {
      const response = await axios.get<GPUPopularityStats>(getApiRoute('gpuPopularity'));
      const res: GPUPopularityDisplay = response.data
        .map((gpu) => ({
          // Use the raw `name` only: the /envs gpuName filter matches against the
          // environment resource's `name` field (e.g. "NVIDIA H200"), not vendor + name.
          gpuName: gpu.name,
          popularity: gpu.popularity,
        }))
        .sort((a, b) => b.popularity - a.popularity);
      setGpus(res);
    } catch (error) {
      console.error('Failed to fetch GPUs:', error);
    }
  }, []);

  return (
    <RunJobEnvsContext.Provider
      value={{
        fetchGpus,
        filters,
        filtersUnmetFallback,
        gpus,
        loading,
        loadMoreEnvs,
        nodeEnvs,
        paginationResponse,
        setFilters,
        setSort,
        sort,
      }}
    >
      {children}
    </RunJobEnvsContext.Provider>
  );
};

export const useRunJobEnvsContext = () => {
  const context = useContext(RunJobEnvsContext);
  if (!context) {
    throw new Error('useRunJobEnvsContext must be used within a RunJobEnvsProvider');
  }
  return context;
};
