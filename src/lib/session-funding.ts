import {
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  isHash,
  parseEventLogs,
  parseUnits,
  type Address,
  type Hash,
  type TransactionReceipt,
} from 'viem';

export type SessionFunding = {
  consumer: Address;
  amount: bigint;
  beforeSubmit: () => Promise<void>;
  onArrived: () => Promise<void>;
  close: () => void;
};

export type FundingFrame = HTMLIFrameElement & { funding?: SessionFunding; checkingSubsidy?: boolean };

// Ocean has already rounded the required deposit up and the wallet balance down.
// Subtract in token units so a floating-point remainder never adds a micro-USDC.
export function missingUnits(deposit: number, balance: number, decimals: number) {
  return parseUnits(deposit.toFixed(decimals), decimals) - parseUnits(balance.toFixed(decimals), decimals);
}

// Switching Ocean's own injected wallet off Base would disconnect the payment screen.
export function canFundExternally(consumer: Address, external?: Address) {
  return !!external && !isAddressEqual(external, consumer);
}

export function transferToConsumer(token: Address, consumer: Address, amount: bigint) {
  return {
    to: token,
    value: BigInt(0),
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [consumer, amount] }),
  };
}

export async function confirmTopup(
  funding: SessionFunding,
  token: Address,
  hash: string,
  readReceipt: (hash: Hash) => Promise<Pick<TransactionReceipt, 'status' | 'transactionHash' | 'logs'>>
) {
  if (!isHash(hash)) throw new Error('Waiting for the Base transaction hash.');
  const receipt = await readReceipt(hash);
  const delivered =
    receipt.status === 'success' &&
    receipt.transactionHash === hash &&
    parseEventLogs({ abi: erc20Abi, logs: receipt.logs, eventName: 'Transfer' }).some(
      ({ address, args, removed }) =>
        !removed &&
        isAddressEqual(address, token) &&
        isAddressEqual(args.to, funding.consumer) &&
        !isAddressEqual(args.from, funding.consumer) &&
        args.value === funding.amount
    );
  if (!delivered) throw new Error('Could not verify the USDC top-up on Base.');
  await funding.onArrived();
}
