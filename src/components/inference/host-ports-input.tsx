import Input from '@/components/input/input';
import type { HostPortErrors, HostPortInputs, HostPortRange, HostPortStatus } from '@/utils/host-ports';
import { pickFreeHostPort } from '@/utils/host-ports';

export type HostPortsInputProps = {
  containerPorts: readonly number[];
  values: HostPortInputs;
  range: HostPortRange;
  errors?: HostPortErrors;
  sectionError?: string | null;
  onChange: (values: HostPortInputs) => void;
  /** Per-container-port availability, from getHostPortAvailability. null = no badge. */
  statuses?: Record<string, HostPortStatus | null>;
  /** The node's daemon-wide used host ports. Present (incl. []) means availability is known: enables the
   * "Pick a free port" action. Undefined = no serviceOnDemand, so the action is hidden. */
  usedHostPorts?: readonly number[];
};

const STATUS_BADGE: Record<HostPortStatus, { label: string; className: string }> = {
  available: { label: 'Available', className: 'chip chipSuccess' },
  'in-use': { label: 'In use', className: 'chip chipError' },
  current: { label: 'Current', className: 'chip chipGlass' },
  unknown: { label: "Can't check", className: 'chip chipGlass' },
};

export default function HostPortsInput({
  containerPorts,
  values,
  range,
  errors = {},
  sectionError,
  onChange,
  statuses = {},
  usedHostPorts,
}: HostPortsInputProps) {
  if (!containerPorts.length) return null;
  const canPick = usedHostPorts !== undefined;
  const pick = (containerPort: number) => {
    // Ports already typed into the OTHER fields are taken too, so the suggestion never collides.
    const alsoTaken = containerPorts
      .filter((other) => other !== containerPort)
      .map((other) => Number((values[other] ?? '').trim()))
      .filter((port) => Number.isSafeInteger(port));
    const free = pickFreeHostPort(range, usedHostPorts, alsoTaken);
    if (free !== null) onChange({ ...values, [containerPort]: String(free) });
  };
  return (
    <div className="pageContentWrapper">
      <h3>Host ports</h3>
      <div className="textSecondary">Optional. Leave empty to assign automatically.</div>
      {sectionError && (
        <div role="alert" className="textAccent1">
          {sectionError}
        </div>
      )}
      {containerPorts.map((port) => {
        const status = statuses[port];
        const badge = status ? STATUS_BADGE[status] : null;
        return (
          <div key={port}>
            <Input
              name={`host-port-${port}`}
              label={`Host port (container port ${port})`}
              type="text"
              placeholder="Auto"
              value={values[port] ?? ''}
              errorText={errors[port]}
              onChange={(event) => onChange({ ...values, [port]: event.target.value })}
            />
            <div className="actionsGroupMdBetween">
              <div className="textSecondary">
                Allowed: {range[0]}–{range[1]}
              </div>
              <div className="actionsGroupMdEnd">
                {badge && <span className={badge.className}>{badge.label}</span>}
                {/* Hidden when availability is unknown (no serviceOnDemand): we can't suggest a free port. */}
                {canPick && status !== 'unknown' && (
                  <button className="chip chipGlass" onClick={() => pick(port)} type="button">
                    Pick a free port
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
