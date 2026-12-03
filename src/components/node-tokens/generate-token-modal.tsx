'use client';

import Button from '@/components/button/button';
import Input from '@/components/input/input';
import Modal from '@/components/modal/modal';
import { AUTH_TOKEN_VALIDITY_MS } from '@/constants/auth-token';
import { useNodeTokensContext } from '@/context/node-tokens';
import { useOceanAccount } from '@/lib/use-ocean-account';
import { createAuthToken } from '@/services/nodeService';
import { DURATION_UNIT_OPTIONS, type DurationUnit, fromSeconds, toSeconds } from '@/utils/duration';
import { useFormik } from 'formik';
import posthog from 'posthog-js';
import { toast } from 'react-toastify';
import * as Yup from 'yup';
import styles from './generate-token-modal.module.css';

type GenerateTokenModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onTokenGenerated?: (token: string) => void;
};

type FormValues = {
  nodeId: string;
  expiryValue: number | '';
  expiryUnit: DurationUnit;
};

const GenerateTokenModal: React.FC<GenerateTokenModalProps> = ({ isOpen, onClose, onTokenGenerated }) => {
  const { account, signMessage } = useOceanAccount();
  const { addNodeToken } = useNodeTokensContext();

  const formik = useFormik<FormValues>({
    initialValues: {
      nodeId: '',
      expiryValue: fromSeconds(AUTH_TOKEN_VALIDITY_MS / 1000, 'hours'),
      expiryUnit: 'hours',
    },
    validationSchema: Yup.object({
      nodeId: Yup.string().required('Node ID is required'),
      expiryValue: Yup.number()
        .transform((_, orig) => (orig === '' ? undefined : Number(orig)))
        .typeError('Must be a number')
        .required('Expiration is required')
        .moreThan(0, 'Must be greater than 0'),
    }),
    onSubmit: async (values, { resetForm }) => {
      if (!account.address) {
        return;
      }
      try {
        const { token: generatedToken, validUntil } = await createAuthToken({
          consumerAddress: account.address,
          nodeUri: values.nodeId,
          signMessage,
          validUntil: Date.now() + toSeconds(Number(values.expiryValue), values.expiryUnit) * 1000,
        });
        addNodeToken({
          createdAt: Date.now(),
          expiryTimestamp: validUntil,
          nodeId: values.nodeId,
          nodeUri: values.nodeId,
          token: generatedToken,
        });
        posthog.capture('authToken_generated', { nodeId: values.nodeId });
        toast.success('Auth token generated');
        resetForm();
        onTokenGenerated?.(generatedToken);
        onClose();
      } catch (error) {
        console.error('Failed to generate auth token:', error);
        toast.error('Failed to generate auth token');
      }
    },
  });

  const handleClose = () => {
    if (formik.isSubmitting) {
      return;
    }
    formik.resetForm();
    onClose();
  };

  const expiryError = formik.touched.expiryValue && formik.errors.expiryValue ? formik.errors.expiryValue : undefined;

  return (
    <Modal
      hideCloseButton={formik.isSubmitting}
      isOpen={isOpen}
      onClose={handleClose}
      title="Generate auth token"
      width="sm"
    >
      <form className={styles.form} onSubmit={formik.handleSubmit}>
        <Input
          errorText={formik.touched.nodeId && formik.errors.nodeId ? formik.errors.nodeId : undefined}
          label="Node ID"
          name="nodeId"
          onBlur={formik.handleBlur}
          onChange={formik.handleChange}
          placeholder="Enter node peer ID"
          type="text"
          value={formik.values.nodeId}
        />
        <Input
          endAdornment={
            <div className={styles.expiryControls}>
              <select
                aria-label="Expiration unit"
                className={styles.unitSelect}
                name="expiryUnit"
                onBlur={formik.handleBlur}
                onChange={formik.handleChange}
                value={formik.values.expiryUnit}
              >
                {DURATION_UNIT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          }
          errorText={expiryError}
          label="Token expiration"
          min={0}
          name="expiryValue"
          onBlur={formik.handleBlur}
          onChange={(e) => {
            if (e.target.value === '') {
              formik.setFieldValue('expiryValue', '');
              return;
            }
            formik.setFieldValue('expiryValue', Math.max(0, Number(e.target.value)));
          }}
          type="number"
          value={formik.values.expiryValue}
        />
        <div className="actionsGroupMdEnd">
          <Button
            color="accent1"
            disabled={formik.isSubmitting}
            onClick={handleClose}
            size="md"
            type="button"
            variant="outlined"
          >
            Cancel
          </Button>
          <Button color="accent1" disabled={!formik.isValid} loading={formik.isSubmitting} size="md" type="submit">
            Generate
          </Button>
        </div>
      </form>
    </Modal>
  );
};

export default GenerateTokenModal;
