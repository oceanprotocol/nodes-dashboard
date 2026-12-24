import styles from '@/components/run-job/payment-summary.module.css';
import { BASE_CHAIN_ID, CHAIN_ID } from '@/constants/chains';
import { USDC } from '@/constants/tokens';
import { missingUnits, type FundingFrame } from '@/lib/session-funding';
import { computeEscrowRequirement, type PaymentInfoSnapshot } from '@/lib/use-payment-info';
import { useState } from 'react';
import { toast } from 'react-toastify';
import { isAddress } from 'viem';

type Props = {
  consumer: string;
  checkingSubsidy: boolean;
  payerCost: number;
  walletBalance: number;
  escrowBalance: number;
  loadPaymentInfo: () => Promise<PaymentInfoSnapshot | null>;
};

export default function SessionTopup({
  consumer,
  checkingSubsidy,
  payerCost,
  walletBalance,
  escrowBalance,
  loadPaymentInfo,
}: Props) {
  const [open, setOpen] = useState(false);
  // Privy stores its session per origin. A second React tree alone would share Ocean's session.
  if (
    CHAIN_ID !== BASE_CHAIN_ID ||
    !isAddress(consumer) ||
    typeof window === 'undefined' ||
    !('credentialless' in HTMLIFrameElement.prototype)
  )
    return null;

  const shortfall = (snapshot: PaymentInfoSnapshot) => {
    const { depositAmount } = computeEscrowRequirement({ snapshot, totalCost: payerCost, requiredLockSeconds: 0 });
    return missingUnits(depositAmount, snapshot.walletBalance, USDC.decimals);
  };
  const amount = shortfall({ walletBalance, escrowBalance, authorizations: null });
  if (amount <= BigInt(0) || (checkingSubsidy && !open)) return null;

  const close = () => setOpen(false);
  const attach = (frame: FundingFrame | null) => {
    if (!frame) return;
    // The frame outlives background subsidy reads. Check the latest state at confirmation.
    frame.checkingSubsidy = checkingSubsidy;
    frame.funding = {
      amount,
      consumer,
      close,
      beforeSubmit: async () => {
        if (!frame.isConnected || frame.checkingSubsidy) throw new Error('Wait for the subsidy check to finish.');
        const fresh = await loadPaymentInfo();
        if (!frame.isConnected || frame.checkingSubsidy || !fresh || shortfall(fresh) !== amount) {
          throw new Error('Your funding details changed. Review the current shortfall.');
        }
      },
      onArrived: async () => {
        if (!frame.isConnected) return;
        const fresh = await loadPaymentInfo();
        if (!fresh || shortfall(fresh) > BigInt(0)) throw new Error('Waiting for your USDC balance to update.');
        close();
        toast.success('USDC received in your wallet. Review the session to continue.');
      },
    };
  };

  return (
    <>
      <button className={styles.linkButton} type="button" disabled={open} onClick={() => setOpen(true)}>
        Top up from another chain
      </button>
      {open && (
        <dialog
          className={styles.fundingDialog}
          ref={(dialog) => {
            if (dialog && !dialog.open) dialog.showModal();
          }}
          onCancel={close}
        >
          <iframe {...{ credentialless: '' }} ref={attach} title="Top up with Spice Flow" src="/inference/funding" />
          <button type="button" onClick={close}>
            Close
          </button>
        </dialog>
      )}
    </>
  );
}
