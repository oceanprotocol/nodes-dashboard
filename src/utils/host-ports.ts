import type {
  ComputeEnvironmentServiceOnDemand,
  ServiceJobEndpoint,
  ServicePortRequest,
  ServiceRestartParams,
} from '@oceanprotocol/lib';

export type HostPortRange = readonly [number, number];
/** Inputs and errors are keyed by the read-only container port. Empty input means auto. */
export type HostPortInputs = Record<string, string>;
export type HostPortErrors = Record<string, string>;
export const DEFAULT_HOST_PORT_RANGE: HostPortRange = [30000, 32767];

export function getHostPortRange(env?: { serviceOnDemand?: ComputeEnvironmentServiceOnDemand } | null): HostPortRange {
  return env?.serviceOnDemand?.hostPortRange ?? DEFAULT_HOST_PORT_RANGE;
}

export function validateHostPorts(entries: HostPortInputs, range: HostPortRange): HostPortErrors {
  const errors: HostPortErrors = {};
  const pinned = new Map<number, string[]>();
  for (const [key, input] of Object.entries(entries)) {
    const value = input.trim();
    if (!value) continue;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      errors[key] = 'Enter a whole number.';
      continue;
    }
    const port = Number(value);
    if (port < range[0] || port > range[1]) errors[key] = `Allowed: ${range[0]}–${range[1]}`;
    pinned.set(port, [...(pinned.get(port) ?? []), key]);
  }
  for (const keys of pinned.values()) {
    if (keys.length > 1)
      keys.forEach((key) => {
        errors[key] = 'Host ports must be unique.';
      });
  }
  return errors;
}

/** Ignore inputs left over from a different template or engine. */
export function selectHostPortInputs(containerPorts: readonly number[], inputs: HostPortInputs): HostPortInputs {
  return Object.fromEntries(containerPorts.map((port) => [String(port), inputs[port] ?? '']));
}

export function buildPortsRequest(
  containerPorts: readonly number[],
  hostPortInputs: HostPortInputs
): ServicePortRequest[] {
  return containerPorts.map((containerPort) => {
    const input = hostPortInputs[containerPort]?.trim();
    return { containerPort, ...(input ? { hostPort: Number(input) } : {}) };
  });
}

export class HostPortsValidationError extends Error {
  constructor(public readonly errors: HostPortErrors) {
    super('Fix the highlighted host ports. No charge was made.');
    this.name = 'HostPortsValidationError';
  }
}

export function assertHostPorts(inputs: HostPortInputs, range: HostPortRange): void {
  const errors = validateHostPorts(inputs, range);
  if (Object.keys(errors).length) throw new HostPortsValidationError(errors);
}

/** The host port the running service currently serves on each container port, read off its endpoints. */
export function currentHostPorts(endpoints: readonly Pick<ServiceJobEndpoint, 'containerPort' | 'hostPort'>[]): HostPortInputs {
  return Object.fromEntries(endpoints.map((endpoint) => [String(endpoint.containerPort), String(endpoint.hostPort)]));
}

/**
 * Serialize the current host ports for the Edit flow's query string: `containerPort-hostPort` pairs,
 * `_`-separated (e.g. `8000-30001_8080-30002`). The Edit steps read it back to prefill the inputs and
 * to measure a change against — the node never echoes a service's ports except via its live endpoints,
 * which only the manage page holds.
 */
export function serializeHostPortsParam(current: HostPortInputs): string {
  return Object.entries(current)
    .filter(([, value]) => value.trim() !== '')
    .map(([containerPort, hostPort]) => `${containerPort}-${hostPort}`)
    .join('_');
}

/** Parse the `hostPorts` query param back into a container-port → host-port input map. */
export function parseHostPortsParam(raw: string | string[] | undefined): HostPortInputs {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return {};
  const inputs: HostPortInputs = {};
  for (const pair of value.split('_')) {
    const [containerPort, hostPort] = pair.split('-');
    if (/^\d+$/.test(containerPort ?? '') && /^\d+$/.test(hostPort ?? '')) inputs[containerPort] = hostPort;
  }
  return inputs;
}

/**
 * Whether the edited inputs differ from the ports the service runs on now. Compared as numbers, not
 * raw strings (so "30000" vs " 30000 " is no change), and clearing a pinned field to auto counts as a
 * change: empty normalizes to '' which never equals a concrete current port.
 */
export function hostPortsChanged(
  containerPorts: readonly number[],
  current: HostPortInputs,
  inputs: HostPortInputs
): boolean {
  const normalize = (raw: string | undefined): string => {
    const value = (raw ?? '').trim();
    return value && /^\d+$/.test(value) ? String(Number(value)) : value;
  };
  return containerPorts.some((port) => normalize(current[port]) !== normalize(inputs[port]));
}

/**
 * Build a serviceRestart spec that ONLY remaps host ports. It carries no image/tag/checksum, so the
 * node does NOT treat it as a RESPEC (the container keeps its image; only the port mapping changes) —
 * a port edit is independent of the RESPEC rule. Returns `{}` when nothing changed vs the current
 * ports, so the caller sends no `ports` and the node keeps the service's existing ports. Validates
 * first (throws HostPortsValidationError on a bad/duplicate/out-of-range input). Never emits `[]`:
 * when ports did change the request has one entry per container port (hostPort omitted = auto).
 */
export function buildHostPortsRestartSpec(
  containerPorts: readonly number[],
  current: HostPortInputs,
  inputs: HostPortInputs,
  range: HostPortRange
): ServiceRestartParams {
  const scoped = selectHostPortInputs(containerPorts, inputs);
  assertHostPorts(scoped, range);
  if (!containerPorts.length || !hostPortsChanged(containerPorts, current, scoped)) return {};
  return { ports: buildPortsRequest(containerPorts, scoped) };
}

export type HostPortStatus = 'available' | 'in-use' | 'current' | 'unknown';

type EnvWithServiceOnDemand = { serviceOnDemand?: ComputeEnvironmentServiceOnDemand } | null | undefined;

function parsePort(raw: string | undefined, range: HostPortRange): number | null {
  const value = (raw ?? '').trim();
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
  const port = Number(value);
  return port < range[0] || port > range[1] ? null : port;
}

/**
 * Per-container-port availability of the typed host port, from the env's live `serviceOnDemand` block:
 * - empty input (auto) or an invalid/out-of-range value → null (no badge; the field error covers a bad value)
 * - equals one of the service's OWN current host ports (Edit) → 'current' — those sit in `usedHostPorts`
 *   too, so they must be excluded before the in-use check or an unchanged Edit would read as red
 * - listed in `usedHostPorts` → 'in-use'
 * - env has no `serviceOnDemand` / no `usedHostPorts` → 'unknown' (can't check)
 * - otherwise → 'available'
 */
export function getHostPortAvailability(
  env: EnvWithServiceOnDemand,
  inputs: HostPortInputs,
  opts: { containerPorts: readonly number[]; ownCurrentPorts?: HostPortInputs }
): Record<string, HostPortStatus | null> {
  const sod = env?.serviceOnDemand;
  const range = getHostPortRange(env);
  const used = sod?.usedHostPorts;
  const ownPorts = new Set(
    Object.values(opts.ownCurrentPorts ?? {})
      .map((value) => parsePort(value, range))
      .filter((port): port is number => port !== null)
  );
  const result: Record<string, HostPortStatus | null> = {};
  for (const containerPort of opts.containerPorts) {
    const key = String(containerPort);
    const port = parsePort(inputs[key], range);
    if (port === null) {
      result[key] = null;
    } else if (ownPorts.has(port)) {
      result[key] = 'current';
    } else if (!sod || !used) {
      result[key] = 'unknown';
    } else {
      result[key] = used.includes(port) ? 'in-use' : 'available';
    }
  }
  return result;
}

/** Field errors for every typed host port the node already has in use (own current ports excluded). */
export function hostPortsInUseErrors(
  env: EnvWithServiceOnDemand,
  inputs: HostPortInputs,
  opts: { containerPorts: readonly number[]; ownCurrentPorts?: HostPortInputs }
): HostPortErrors {
  const availability = getHostPortAvailability(env, inputs, opts);
  const errors: HostPortErrors = {};
  for (const [key, status] of Object.entries(availability)) {
    if (status === 'in-use') errors[key] = `Port ${(inputs[key] ?? '').trim()} is already in use on this node.`;
  }
  return errors;
}

/** The lowest host port in range that is neither daemon-used nor already typed into another field. */
export function pickFreeHostPort(
  range: HostPortRange,
  usedHostPorts: readonly number[] | undefined,
  alsoTaken: readonly number[]
): number | null {
  const taken = new Set<number>([...(usedHostPorts ?? []), ...alsoTaken]);
  for (let port = range[0]; port <= range[1]; port++) {
    if (!taken.has(port)) return port;
  }
  return null;
}

/**
 * `maxPortsPerService` if the requested container-port count exceeds what the node allows per service,
 * else null (no cap advertised, or within it). Callers show a section error and block submit.
 */
export function exceedsMaxPortsPerService(env: EnvWithServiceOnDemand, containerPortCount: number): number | null {
  const max = env?.serviceOnDemand?.maxPortsPerService;
  return typeof max === 'number' && max > 0 && containerPortCount > max ? max : null;
}

export function isHostPortError(message: string): boolean {
  return (
    /\bports?\b/i.test(message) &&
    /outside the allowed range|not free|already (?:in use|allocated)|unavailable|address already in use|allocat.*fail|fail.*allocat|bind.*fail|fail.*bind|EADDRINUSE/i.test(
      message
    )
  );
}

export function mapHostPortError(message: string, inputs: HostPortInputs): HostPortErrors {
  const numbers = new Set(message.match(/\b\d+\b/g) ?? []);
  return Object.fromEntries(
    Object.entries(inputs)
      .filter(
        ([containerPort, value]) =>
          (value.trim() !== '' && numbers.has(String(Number(value)))) || numbers.has(containerPort)
      )
      .map(([containerPort]) => [containerPort, message])
  );
}
