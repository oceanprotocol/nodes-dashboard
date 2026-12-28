import { DISPLAY_TOKENS } from '@/constants/tokens';
import { alchemyClient } from '@/lib/alchemy-client';
import { OceanProvider } from '@/lib/ocean-provider';
import { useOceanAccount } from '@/lib/use-ocean-account';
import { NodeBalance } from '@/types/nodes';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'react-toastify';

export interface UseWalletBalancesReturn {
  balances: NodeBalance[];
  hasZeroNativeBalance: boolean;
  balanceReadFailed: boolean;
  loading: boolean;
  refetch: () => Promise<void>;
}

export const useWalletBalances = (): UseWalletBalancesReturn => {
  const { account, ocean } = useOceanAccount();

  const [snapshot, setSnapshot] = useState<{ address: string; balances: NodeBalance[] }>();
  const [loading, setLoading] = useState<boolean>(false);
  const [zeroNativeOwner, setZeroNativeOwner] = useState<string>();
  const [failedOwner, setFailedOwner] = useState<string>();
  const latestRead = useRef(0);

  const loadBalances = useCallback(async () => {
    const read = ++latestRead.current;
    setSnapshot(undefined);
    setZeroNativeOwner(undefined);
    setFailedOwner(undefined);
    if (!ocean || !account?.address) {
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      const displayTokens = Object.entries(DISPLAY_TOKENS);
      const erc20Addresses = displayTokens.filter(([, token]) => !token.isNative).map(([, token]) => token.address);

      const [nativeBalance, erc20Data] = await Promise.all([
        alchemyClient.core.getBalance(account.address),
        erc20Addresses.length > 0
          ? alchemyClient.core.getTokenBalances(account.address, erc20Addresses)
          : Promise.resolve({ address: account.address, tokenBalances: [] }),
      ]);

      if (read !== latestRead.current) return;
      if (erc20Data.address.toLowerCase() !== account.address.toLowerCase()) {
        throw new Error('Token balance response belongs to a different wallet');
      }

      // Alchemy can resolve a batch with a failed entry. Only publish a complete snapshot.
      const erc20ByAddress = new Map<string, string>();
      for (const { contractAddress, tokenBalance, error } of erc20Data.tokenBalances) {
        const key = contractAddress.toLowerCase();
        if (
          error != null ||
          erc20ByAddress.has(key) ||
          typeof tokenBalance !== 'string' ||
          !/^0x[0-9a-f]{1,64}$/i.test(tokenBalance)
        ) {
          throw new Error('Invalid token balance response');
        }
        erc20ByAddress.set(key, tokenBalance);
      }

      const walletBalances: NodeBalance[] = displayTokens.map(([symbol, token]) => {
        const rawBalance = token.isNative ? nativeBalance.toString() : erc20ByAddress.get(token.address.toLowerCase());
        if (rawBalance === undefined) throw new Error('Missing token balance');
        const amount = Number(OceanProvider.denominateNumber(BigInt(rawBalance).toString(), token.decimals));

        return {
          token: symbol,
          address: token.address,
          amount,
          isNative: token.isNative,
        };
      });

      setSnapshot({ address: account.address, balances: walletBalances });
      // Check raw wei. Even a positive balance can round to zero for display.
      if (nativeBalance.toString() === '0') setZeroNativeOwner(account.address);
    } catch (error) {
      if (read !== latestRead.current) return;
      setFailedOwner(account.address);
      toast.error('Error loading wallet balances');
      console.error('Error loading wallet balances:', error);
    } finally {
      if (read === latestRead.current) setLoading(false);
    }
  }, [ocean, account?.address]);

  useEffect(() => {
    loadBalances();
  }, [loadBalances]);

  return {
    // A wallet switch renders before its read starts, and the new read can fail.
    balances: ocean && snapshot && snapshot.address === account?.address ? snapshot.balances : [],
    hasZeroNativeBalance: !!account?.address && account.address === zeroNativeOwner,
    balanceReadFailed: !!account?.address && account.address === failedOwner,
    loading,
    refetch: loadBalances,
  };
};
