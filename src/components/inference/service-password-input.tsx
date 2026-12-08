import Button from '@/components/button/button';
import CopyButton from '@/components/button/copy-button';
import Checkbox from '@/components/checkbox/checkbox';
import Input from '@/components/input/input';
import { useInferenceContext } from '@/context/inference-context';
import { generateServicePassword, SERVICE_PASSWORD_LABEL, SERVICE_PASSWORD_OWN_HINT } from '@/lib/service-password';
import AutorenewIcon from '@mui/icons-material/Autorenew';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import { Tooltip } from '@mui/material';
import classNames from 'classnames';
import styles from './service-password-input.module.css';

type ServicePasswordInputProps = {
  errorText?: string;
  hint?: React.ReactNode;
  name: string;
  onChange: (value: string) => void;
  tooltip?: string;
  value: string;
};

// Always visible: unless the user keeps it in this tab, this is their one chance to copy it.
const ServicePasswordInput: React.FC<ServicePasswordInputProps> = ({
  errorText,
  hint = SERVICE_PASSWORD_OWN_HINT,
  name,
  onChange,
  tooltip,
  value,
}) => {
  const { rememberServicePassword, setRememberServicePassword } = useInferenceContext();

  return (
    <div className={`ph-no-capture ${styles.root}`}>
      <Input
        ariaLabel={SERVICE_PASSWORD_LABEL}
        className={styles.input}
        endAdornment={
          <div className={styles.actions}>
            <Tooltip title="Generate a new password">
              <span>
                <Button
                  aria-label="Generate a new password"
                  color="accent1"
                  contentBefore={<AutorenewIcon fontSize="small" />}
                  onClick={() => onChange(generateServicePassword())}
                  size="sm-const"
                  variant="transparent"
                />
              </span>
            </Tooltip>
            <CopyButton color="accent1" contentToCopy={value} size="sm" variant="outlined" />
          </div>
        }
        errorText={errorText}
        hint={hint}
        label={
          tooltip ? (
            <span className={styles.label}>
              {SERVICE_PASSWORD_LABEL}
              <Tooltip title={tooltip}>
                <InfoOutlinedIcon className="textAccent1" fontSize="small" />
              </Tooltip>
            </span>
          ) : (
            SERVICE_PASSWORD_LABEL
          )
        }
        name={name}
        onChange={(e) => onChange(e.target.value)}
        size="md"
        type="text"
        value={value}
      />
      <div className={classNames(styles.remember, { [styles.rememberOff]: !rememberServicePassword })}>
        <Checkbox
          checked={rememberServicePassword}
          className={styles.rememberControl}
          label={
            <span className={styles.rememberText}>
              <span className={styles.rememberTitle}>Remember in this browser tab</span>
              {rememberServicePassword ? (
                <span>Shows it on the service page until you close this tab. Keep your own copy as well.</span>
              ) : (
                <span>
                  Copy it now and keep it safe. You need it to open the app and call its API, and the dashboard
                  can&apos;t show it again.
                </span>
              )}
            </span>
          }
          name={`${name}-remember`}
          onChange={(e) => setRememberServicePassword(e.target.checked)}
          type="multiple"
        />
      </div>
    </div>
  );
};

export default ServicePasswordInput;
