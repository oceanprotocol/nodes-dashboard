import Input from '@/components/input/input';
import type { HostPortErrors, HostPortInputs, HostPortRange } from '@/utils/host-ports';

export type HostPortsInputProps = {
  containerPorts: readonly number[];
  values: HostPortInputs;
  range: HostPortRange;
  errors?: HostPortErrors;
  sectionError?: string | null;
  onChange: (values: HostPortInputs) => void;
};

export default function HostPortsInput({
  containerPorts,
  values,
  range,
  errors = {},
  sectionError,
  onChange,
}: HostPortsInputProps) {
  if (!containerPorts.length) return null;
  return (
    <div className="pageContentWrapper">
      <h3>Host ports</h3>
      <div className="textSecondary">Optional. Leave empty to assign automatically.</div>
      {sectionError && (
        <div role="alert" className="textAccent1">
          {sectionError}
        </div>
      )}
      {containerPorts.map((port) => (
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
          <div className="textSecondary">
            Allowed: {range[0]}–{range[1]}
          </div>
        </div>
      ))}
    </div>
  );
}
