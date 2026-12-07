import type { HostPortErrors, HostPortInputs, HostPortRange, HostPortStatus } from '@/utils/host-ports';
import { pickFreeHostPort } from '@/utils/host-ports';
import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import SettingsEthernetIcon from '@mui/icons-material/SettingsEthernet';
import { useEffect, useId, useRef, useState } from 'react';
import styles from './host-ports-input.module.css';

export type HostPortsInputProps = {
  /** The manage page already supplies its own heading and edit button. */
  inline?: boolean;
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
  inline = false,
  containerPorts,
  values,
  range,
  errors,
  sectionError,
  onChange,
  statuses = {},
  usedHostPorts,
}: HostPortsInputProps) {
  const id = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const hasError = Boolean(sectionError) || containerPorts.some((port) => errors?.[port]);
  useEffect(() => {
    if (!hasError || inline) return;
    setExpanded(true);
    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      const target =
        panel.querySelector<HTMLElement>('input[aria-invalid="true"]') ??
        panel.querySelector<HTMLElement>('[role="alert"]');
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [hasError, errors, sectionError, inline]);

  if (!containerPorts.length) return null;
  const open = inline || expanded;
  const assigned = containerPorts.map((port) => values[port]?.trim());
  const summary = assigned.some(Boolean)
    ? assigned.map((host, i) => `${containerPorts[i]} → ${host || 'Auto'}`).join(' · ')
    : 'Assigned automatically';

  return (
    <div className={inline ? undefined : styles.section}>
      {!inline && (
        <button
          aria-controls={id}
          aria-expanded={open}
          className={styles.toggle}
          onClick={() => setExpanded(!open)}
          type="button"
        >
          <span className={styles.icon}>
            <SettingsEthernetIcon fontSize="small" />
          </span>
          <span className={styles.identity}>
            <strong>Host ports</strong>
            <span>{summary}</span>
          </span>
          <ExpandMoreIcon className={styles.chevron} fontSize="small" />
        </button>
      )}
      <div className={styles.panel} hidden={!open} id={id} ref={panelRef}>
        {sectionError && (
          <div role="alert" className={styles.error} tabIndex={-1}>
            {sectionError}
          </div>
        )}
        <div className={styles.head} aria-hidden="true">
          <span>Container port</span>
          <span>Host port</span>
        </div>
        {containerPorts.map((port) => {
          const status = statuses[port];
          const badge = status && !errors?.[port] ? STATUS_BADGE[status] : null;
          const freePort =
            usedHostPorts && status !== 'unknown'
              ? pickFreeHostPort(
                  range,
                  usedHostPorts,
                  containerPorts.filter((p) => p !== port).map((p) => Number(values[p]))
                )
              : undefined;
          const fieldId = `${id}-${port}`;
          return (
            <div className={styles.row} key={port}>
              <span className={styles.source}>
                {port}
                <ArrowForwardIcon />
              </span>
              <div>
                <div className={styles.controls}>
                  <input
                    aria-describedby={`${id}-hint ${fieldId}-feedback`}
                    aria-invalid={Boolean(errors?.[port])}
                    aria-label={`Host port for container port ${port}`}
                    autoComplete="off"
                    className={styles.input}
                    inputMode="numeric"
                    name={`host-port-${port}`}
                    onChange={(event) => onChange({ ...values, [port]: event.target.value })}
                    placeholder="Auto"
                    type="text"
                    value={values[port] ?? ''}
                  />
                  {freePort !== undefined && (
                    <button
                      aria-label={`Pick a free host port for container port ${port}`}
                      className={styles.suggest}
                      disabled={freePort === null}
                      onClick={() => freePort !== null && onChange({ ...values, [port]: String(freePort) })}
                      type="button"
                    >
                      {freePort === null ? 'No free ports' : 'Pick a free port'}
                    </button>
                  )}
                </div>
                <div aria-live="polite" className={styles.feedback} id={`${fieldId}-feedback`}>
                  {errors?.[port] ? (
                    <span className={styles.error}>{errors?.[port]}</span>
                  ) : (
                    badge && <span className={badge.className}>{badge.label}</span>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        <p className={styles.hint} id={`${id}-hint`}>
          Allowed: {range[0]}–{range[1]}. Leave blank for automatic assignment.
        </p>
      </div>
    </div>
  );
}
