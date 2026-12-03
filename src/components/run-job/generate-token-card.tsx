'use client';

import Button from '@/components/button/button';
import Card from '@/components/card/card';
import Input from '@/components/input/input';
import { AUTH_TOKEN_VALIDITY_MS } from '@/constants/auth-token';
import { useNodeTokensContext } from '@/context/node-tokens';
import { captureError } from '@/lib/analytics';
import { useOceanAccount } from '@/lib/use-ocean-account';
import { createAuthToken } from '@/services/nodeService';
import { DURATION_UNIT_OPTIONS, type DurationUnit, fromSeconds, toSeconds } from '@/utils/duration';
import { useFormik } from 'formik';
import posthog from 'posthog-js';
import { toast } from 'react-toastify';
import * as Yup from 'yup';
import styles from './generate-token-card.module.css';

type GenerateTokenCardProps = {
  environmentId: string;
  freeCompute: boolean;
  friendlyNodeName?: string;
  nodeId: string;
  multiaddrsOrPeerId: string[] | string;
  onTokenGenerated: (token: string) => void;
};

type FormValues = {
  expiryValue: number | '';
  expiryUnit: DurationUnit;
};

const GenerateTokenCard: React.FC<GenerateTokenCardProps> = ({
  environmentId,
  freeCompute,
  friendlyNodeName,
  multiaddrsOrPeerId,
  nodeId,
  onTokenGenerated,
}) => {
  const { account, ocean, signMessage } = useOceanAccount();
  const { addNodeToken } = useNodeTokensContext();

  const formik = useFormik<FormValues>({
    initialValues: {
      expiryValue: fromSeconds(AUTH_TOKEN_VALIDITY_MS / 1000, 'hours'),
      expiryUnit: 'hours',
    },
    validationSchema: Yup.object({
      expiryValue: Yup.number()
        .transform((_, orig) => (orig === '' ? undefined : Number(orig)))
        .typeError('Must be a number')
        .required('Expiration is required')
        .moreThan(0, 'Must be greater than 0'),
    }),
    onSubmit: async (values) => {
      if (!account.address || !ocean) {
        return;
      }
      try {
        const { token: generatedToken, validUntil } = await createAuthToken({
          consumerAddress: account.address,
          nodeUri: multiaddrsOrPeerId,
          signMessage,
          validUntil: Date.now() + toSeconds(Number(values.expiryValue), values.expiryUnit) * 1000,
        });
        addNodeToken({
          createdAt: Date.now(),
          expiryTimestamp: validUntil,
          friendlyNodeName,
          nodeId,
          nodeUri: multiaddrsOrPeerId,
          token: generatedToken,
        });
        onTokenGenerated(generatedToken);
        posthog.capture('authToken_generated', {
          nodeId,
          environmentId,
          freeCompute,
        });
      } catch (error) {
        console.error('Failed to generate auth token:', error);
        captureError('authToken_generate_failed', error, {
          stage: 'auth_token_generate',
          node_id: nodeId,
          environment_id: environmentId,
          free_compute: freeCompute,
        });
        toast.error('Failed to generate auth token');
      }
    },
  });

  const expiryError = formik.touched.expiryValue && formik.errors.expiryValue ? formik.errors.expiryValue : undefined;

  return (
    <Card direction="column" innerShadow="black" padding="sm" radius="sm" spacing="sm" variant="glass">
      <h3>Auth token</h3>
      <div>Generate an auth token to allow Ocean Orchestrator to connect to the node</div>
      <form className={styles.form} onSubmit={formik.handleSubmit}>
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
          size="sm"
          type="number"
          value={formik.values.expiryValue}
        />
        <Button loading={formik.isSubmitting} color="accent1" disabled={!formik.isValid} size="md" type="submit">
          Generate auth token
        </Button>
      </form>
    </Card>
  );
};

export default GenerateTokenCard;
