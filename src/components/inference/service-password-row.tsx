import Button from '@/components/button/button';
import CopyButton from '@/components/button/copy-button';
import Card from '@/components/card/card';
import { forgetSavedServicePassword, readSavedServicePassword } from '@/services/service-password-memory';
import VisibilityOffOutlinedIcon from '@mui/icons-material/VisibilityOffOutlined';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import { Fragment, useEffect, useState } from 'react';
import styles from './manage-service-page.module.css';

const MASK = '•'.repeat(16);

// `code` spans in the help text become <code>.
const renderHelp = (help: string) =>
  help.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : <Fragment key={i}>{part}</Fragment>));

type ServicePasswordRowProps = {
  canEdit: boolean;
  help: string;
  onEdit: () => void;
  serviceId: string;
};

/**
 * The "Password" row of How to use. Shows the password when the user kept it in this tab at launch;
 * otherwise only says how to use it, and links to the page's Edit (which sets a new one).
 */
const ServicePasswordRow: React.FC<ServicePasswordRowProps> = ({ canEdit, help, onEdit, serviceId }) => {
  const [password, setPassword] = useState('');
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    setPassword(readSavedServicePassword(serviceId));
    setRevealed(false);
  }, [serviceId]);

  const forget = () => {
    forgetSavedServicePassword(serviceId);
    setPassword('');
  };

  if (!password) {
    return (
      <Card className={styles.endpoint} innerShadow="black" padding="xs" radius="lg" variant="glass">
        <div className={`chip chipGlass ${styles.endpointChip}`}>Password</div>
        <span className={styles.passwordInfo}>{renderHelp(help)}</span>
        <span className={`${styles.endpointAction} ${styles.passwordHelp}`}>
          Lost it? Set a new one with{' '}
          <button className={styles.editLink} disabled={!canEdit} onClick={onEdit} type="button">
            Edit
          </button>
        </span>
      </Card>
    );
  }

  return (
    <Card
      className={`${styles.endpoint} ${styles.passwordSaved}`}
      innerShadow="black"
      padding="xs"
      radius="lg"
      variant="glass"
    >
      <div className={`chip chipGlass ${styles.endpointChip}`}>Password</div>
      <span
        aria-label={revealed ? undefined : 'Password hidden'}
        className={`${styles.passwordValue} ${revealed ? '' : styles.passwordMasked} ph-no-capture`}
      >
        {revealed ? password : MASK}
      </span>
      <span className={`${styles.endpointAction} ${styles.passwordActions}`}>
        <Button
          aria-pressed={revealed}
          color="primary"
          contentBefore={
            revealed ? <VisibilityOffOutlinedIcon fontSize="small" /> : <VisibilityOutlinedIcon fontSize="small" />
          }
          onClick={() => setRevealed((value) => !value)}
          size="sm"
          variant="outlined"
        >
          {revealed ? 'Hide' : 'Show'}
        </Button>
        <CopyButton color="accent2" contentToCopy={password} variant="filled" />
      </span>
      <span className={styles.passwordUsage}>{renderHelp(help)}</span>
      <span className={`${styles.passwordHelp} ${styles.passwordNote}`}>
        Kept in this browser tab until you close it.{' '}
        <button className={styles.editLink} onClick={forget} type="button">
          Forget it
        </button>
      </span>
    </Card>
  );
};

export default ServicePasswordRow;
