import { useEffect, useState } from 'react';

import Button from '@/components/button/button';
import Card from '@/components/card/card';
import TransferModal from '@/components/profile/transfer-modal';
import { BASE_CHAIN_ID, CHAIN_ID, getExplorerUrl } from '@/constants/chains';
import { isUsdc } from '@/constants/tokens';
import { useOceanAccount } from '@/lib/use-ocean-account';
import { useTransferHistory } from '@/lib/use-transfer-history';
import { DEFAULT_TOPUP_EUR, useCardTopup } from '@/lib/use-usdc-topup';
import { useWalletBalances } from '@/lib/use-wallet-balances';
import { formatNumber, formatWalletAddress } from '@/utils/formatters';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import CreditCardIcon from '@mui/icons-material/CreditCard';
import SendIcon from '@mui/icons-material/Send';
import { CircularProgress } from '@mui/material';
import { toast } from 'react-toastify';
import styles from './consumer-balance.module.css';

const copyToClipboard = (text: string) => {
  navigator.clipboard.writeText(text);
  toast.success('Copied to clipboard');
};

const PAGE_SIZE = 5;

const ConsumerBalance = () => {
  const { account, ocean, user } = useOceanAccount();
  const {
    balances,
    hasZeroNativeBalance,
    balanceReadFailed,
    loading: loadingBalances,
    refetch: refetchBalances,
  } = useWalletBalances();
  const { transfers, loading: loadingHistory, refetch: refetchHistory } = useTransferHistory();
  const [isTransferModalOpen, setIsTransferModalOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [page, setPage] = useState(0);

  // Card top-up (Privy fiat on-ramp): USDC on Base, delivered straight to the smart account.
  const { canTopup, isToppingUp, startTopup, waitingForUsdc } = useCardTopup({
    source: 'profile',
    onArrived: () => {
      refetchBalances();
      refetchHistory();
    },
  });

  useEffect(() => {
    setMounted(true);
  }, []);

  const isConnected = mounted && !!ocean;
  const canCheckGas =
    process.env.NEXT_PUBLIC_BASE_GAS_BRIDGE === 'bitpont' &&
    CHAIN_ID === BASE_CHAIN_ID &&
    isConnected &&
    account.isConnected &&
    user?.type === 'eoa' &&
    user.address === account.address &&
    !loadingBalances &&
    !isTransferModalOpen;
  const showGasHelp =
    canCheckGas && hasZeroNativeBalance && balances.some((balance) => isUsdc(balance.address) && balance.amount > 0);

  const explorerUrl = getExplorerUrl();

  return (
    <Card direction="column" padding="md" radius="lg" shadow="black" spacing="md" variant="glass-shaded">
      <div className={styles.header}>
        <h3>Account balance</h3>
        <div className={styles.headerActions}>
          {isConnected && canTopup && (
            <Button
              color="accent1"
              contentBefore={isToppingUp ? null : <CreditCardIcon />}
              loading={isToppingUp}
              onClick={() => startTopup(DEFAULT_TOPUP_EUR)}
              size="md"
              variant="outlined"
            >
              Top up
            </Button>
          )}
          {isConnected && balances.length > 0 && (
            <Button
              color="accent1"
              contentBefore={<SendIcon />}
              onClick={() => setIsTransferModalOpen(true)}
              size="md"
              variant="outlined"
            >
              Transfer
            </Button>
          )}
        </div>
      </div>

      {waitingForUsdc && <p className={styles.topupHint}>Waiting for your USDC to arrive on Base…</p>}

      <div className={styles.balanceList}>
        {!isConnected ? (
          <div className={styles.emptyState}>Log in to see your balance</div>
        ) : loadingBalances ? (
          <CircularProgress className="alignSelfCenter" size={27} />
        ) : balances.length > 0 ? (
          balances.map((balance) => (
            <div className={styles.balanceItem} key={balance.token}>
              <div>{balance.token}</div>
              <strong>{formatNumber(balance.amount)}</strong>
            </div>
          ))
        ) : (
          <div className={styles.emptyState}>{balanceReadFailed ? 'Balances unavailable' : 'No tokens found'}</div>
        )}
      </div>

      {canCheckGas && balanceReadFailed && (
        <div className={styles.headerActions}>
          <span role="status">Could not refresh this wallet’s balances.</span>
          <Button color="accent1" onClick={() => refetchBalances()} size="sm" type="button" variant="outlined">
            Retry balance check
          </Button>
        </div>
      )}

      {showGasHelp && (
        <details className={styles.gasHelp} key={account.address}>
          <summary>Have USDC but no ETH for Base gas?</summary>
          <p>
            Send ETH to this wallet on Base or bridge USDC from another network using Bitpont. You need gas on the
            sending network. Check the recipient, fees and minimum ETH before confirming in the new tab.
          </p>
          <div className={styles.headerActions}>
            <a
              href="https://www.bitpont.com/bridge/polygon/usdc/base/eth/#bridgeTicket"
              rel="noopener noreferrer"
              target="_blank"
            >
              Polygon USDC to Base ETH
            </a>
            <a
              href="https://www.bitpont.com/bridge/arbitrum/usdc/base/eth/#bridgeTicket"
              rel="noopener noreferrer"
              target="_blank"
            >
              Arbitrum USDC to Base ETH
            </a>
          </div>
          <Button color="accent1" onClick={() => refetchBalances()} size="sm" type="button" variant="outlined">
            Refresh balance
          </Button>
        </details>
      )}

      {isConnected && (
        <div className={styles.historySection}>
          <h3>Tokens transfer history</h3>
          {loadingHistory ? (
            <CircularProgress className="alignSelfCenter" size={27} />
          ) : transfers.length > 0 ? (
            <>
              <div className={styles.historyTable}>
                <div className={styles.historyHeader}>
                  <span>Token</span>
                  <span>From</span>
                  <span>To</span>
                  <span>Amount</span>
                  <span>Tx</span>
                </div>
                {transfers.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((transfer, index) => (
                  <div className={styles.historyRow} key={`${transfer.txHash}-${index}`}>
                    <span>{transfer.tokenSymbol}</span>
                    <span className={styles.addressCell} title={transfer.from}>
                      {transfer.from.toLowerCase() === account.address?.toLowerCase()
                        ? 'You'
                        : formatWalletAddress(transfer.from)}
                      <button
                        className={styles.copyButton}
                        onClick={() => copyToClipboard(transfer.from)}
                        type="button"
                        aria-label="Copy from address"
                      >
                        <ContentCopyIcon className={styles.copyIcon} />
                      </button>
                    </span>
                    <span className={styles.addressCell} title={transfer.to}>
                      {transfer.to.toLowerCase() === account.address?.toLowerCase()
                        ? 'You'
                        : formatWalletAddress(transfer.to)}
                      <button
                        className={styles.copyButton}
                        onClick={() => copyToClipboard(transfer.to)}
                        type="button"
                        aria-label="Copy to address"
                      >
                        <ContentCopyIcon className={styles.copyIcon} />
                      </button>
                    </span>
                    <span>{transfer.amount}</span>
                    <a
                      className={styles.txLink}
                      href={`${explorerUrl}/tx/${transfer.txHash}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {formatWalletAddress(transfer.txHash)}
                    </a>
                  </div>
                ))}
              </div>
              {transfers.length > PAGE_SIZE && (
                <div className={styles.pagination}>
                  <Button
                    color="accent1"
                    contentBefore={<ChevronLeftIcon />}
                    disabled={page === 0}
                    onClick={() => setPage((p) => p - 1)}
                    size="sm"
                    variant="outlined"
                  >
                    Prev
                  </Button>
                  <span className={styles.pageInfo}>
                    {page + 1} / {Math.ceil(transfers.length / PAGE_SIZE)}
                  </span>
                  <Button
                    color="accent1"
                    contentAfter={<ChevronRightIcon />}
                    disabled={(page + 1) * PAGE_SIZE >= transfers.length}
                    onClick={() => setPage((p) => p + 1)}
                    size="sm"
                    variant="outlined"
                  >
                    Next
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className={styles.emptyState}>No transfers found</div>
          )}
        </div>
      )}

      {isConnected && (
        <TransferModal
          balances={balances}
          isOpen={isTransferModalOpen}
          onClose={() => {
            setIsTransferModalOpen(false);
            refetchBalances();
            refetchHistory();
          }}
        />
      )}
    </Card>
  );
};

export default ConsumerBalance;
