import Button from '@/components/button/button';
import { BASE_CHAIN_ID } from '@/constants/chains';
import { USDC } from '@/constants/tokens';
import { getRpc } from '@/lib/constants';
import { canFundExternally, confirmTopup, transferToConsumer, type SessionFunding } from '@/lib/session-funding';
import { getEmbeddedConnectedWallet, PrivyProvider, usePrivy, useWallets } from '@privy-io/react-auth';
import {
  getChainConfig,
  getChainIdsByNetwork,
  SpiceFlowProvider,
  SpiceSupply,
  useSpiceAccount,
} from '@spicenet-io/spiceflow-ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createPublicClient, formatUnits, getAddress, http, isAddressEqual } from 'viem';
import { base } from 'viem/chains';
import { createConfig, WagmiProvider } from 'wagmi';

const usdc = { ...USDC, address: getAddress(USDC.address), chainId: BASE_CHAIN_ID };
const rpcOverrides: Record<number, string> = { [BASE_CHAIN_ID]: getRpc() };
const chainIds = getChainIdsByNetwork('mainnet');
const sources = chainIds.filter((id) => id !== BASE_CHAIN_ID);
const chains = chainIds.map((id) => {
  const config = getChainConfig(id)!;
  return { ...config.viemChain, rpcUrls: { default: { http: [rpcOverrides[id] ?? config.rpcUrl] } } };
});

const client = createPublicClient({ chain: base, transport: http(getRpc()) });
const queryClient = new QueryClient();
const wagmi = createConfig({
  chains: [base, ...chains.filter((chain) => chain.id !== BASE_CHAIN_ID)],
  transports: Object.fromEntries(chains.map((chain) => [chain.id, http(chain.rpcUrls.default.http[0])])),
  storage: null,
});

function WalletTopup({ funding }: { funding: SessionFunding }) {
  const { ready, authenticated, login } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { amount, consumer, close } = funding;
  const { externalAddress } = useSpiceAccount();
  const separateWallet = canFundExternally(consumer, externalAddress);
  const paymentAmount = formatUnits(amount, USDC.decimals);

  if (!ready) return <p role="status">Connecting to Spice Flow…</p>;
  if (!authenticated)
    return (
      <div className="flexColumn gapSm">
        <h3>Top up with Spice Flow</h3>
        <p>Receive {paymentAmount} USDC on Base in your Ocean wallet.</p>
        <p>Sign in with your funding wallet to review the available balances and fees.</p>
        <Button color="accent1" onClick={() => login()} type="button">
          Connect funding wallet
        </Button>
      </div>
    );
  const embedded = getEmbeddedConnectedWallet(wallets);
  if (!walletsReady || !embedded) return <p role="status">Preparing your funding wallet…</p>;

  return (
    <SpiceSupply
      isOpen
      title="Top up with Spice Flow"
      subtitle={
        <span style={{ overflowWrap: 'anywhere' }}>
          Receive {paymentAmount} USDC on Base in {consumer}. Pay for the session separately in Ocean.
          {!separateWallet && ' Keep your Ocean wallet on Base. Use your Spicenet balance or another wallet.'}
        </span>
      }
      actionLabel="Confirm top-up"
      amountDirection="output"
      amountInputMode="fixed"
      paymentAmount={paymentAmount}
      destinationToken={usdc}
      sourceChains={sources}
      recipient={consumer}
      includeCrossChainEmbeddedAssets
      includeExternalWalletAssets={separateWallet}
      buildActionCalls={(raw, context) => {
        if (
          raw !== amount ||
          context.chainId !== BASE_CHAIN_ID ||
          !isAddressEqual(context.destinationToken, usdc.address) ||
          !isAddressEqual(context.userAddress, consumer)
        )
          throw new Error('Review the updated top-up.');
        return [transferToConsumer(usdc.address, consumer, raw)];
      }}
      beforeSubmit={async ({ selectedAsset }) => {
        const asset = selectedAsset?.asset;
        if (!asset || (asset.location === 'external' && !canFundExternally(consumer, asset.owner))) {
          throw new Error('Choose a funding wallet separate from your Ocean wallet.');
        }
        await funding.beforeSubmit();
      }}
      onClose={close}
      onSuccess={(hash) =>
        confirmTopup(funding, usdc.address, hash, async (txHash) => {
          if ((await client.getChainId()) !== BASE_CHAIN_ID) throw new Error('Cannot confirm the top-up outside Base.');
          return client.waitForTransactionReceipt({ hash: txHash, checkReplacement: false, timeout: 60000 });
        })
      }
    />
  );
}

export default function SpiceFunding({ funding }: { funding: SessionFunding }) {
  return (
    <WagmiProvider config={wagmi} reconnectOnMount={false}>
      <QueryClientProvider client={queryClient}>
        <PrivyProvider
          appId="cmltzt02300i20cl8zqgzgho8"
          config={{
            loginMethods: ['wallet'],
            defaultChain: chains.find((chain) => chain.id === BASE_CHAIN_ID),
            supportedChains: chains,
            embeddedWallets: { ethereum: { createOnLogin: 'all-users' } },
          }}
        >
          <SpiceFlowProvider
            apiUrl="https://tx-submission-api.spicenet.io"
            mode="7702"
            network="mainnet"
            rpcOverrides={rpcOverrides}
            theme={{ primaryColor: '#d54335', dark: false }}
          >
            <WalletTopup funding={funding} />
          </SpiceFlowProvider>
        </PrivyProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
