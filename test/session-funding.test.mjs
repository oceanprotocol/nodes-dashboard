// Run with the Node version in .nvmrc: node --test test/session-funding.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeFunctionData, encodeEventTopics, erc20Abi, numberToHex } from 'viem';
import { canFundExternally, confirmTopup, missingUnits, transferToConsumer } from '../src/lib/session-funding.ts';

const token = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const consumer = '0x1111111111111111111111111111111111111111';
const executor = '0x2222222222222222222222222222222222222222';
const hash = '0x' + 'ab'.repeat(32);
const amount = 100001n;

function transfer(from = executor, to = consumer) {
  return {
    address: token,
    data: numberToHex(amount, { size: 32 }),
    topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from, to } }),
    removed: false,
  };
}

const receipt = { transactionHash: hash, status: 'success', logs: [transfer()] };

test('the post-credit deposit minus wallet funds is exact, including a single micro-USDC', () => {
  assert.equal(missingUnits(0.7, 0.6, 6), 100000n);
  assert.equal(missingUnits(1.000001, 1, 6), 1n);
  assert.equal(missingUnits(1.100001, 1, 6), amount);
  assert.equal(missingUnits(0, 0, 6), 0n);
  assert.ok(missingUnits(0.9, 1, 6) < 0n);
});

test('only a separate external wallet can switch to the funding network', () => {
  assert.equal(canFundExternally(consumer, consumer), false);
  assert.equal(canFundExternally(consumer, undefined), false);
  assert.equal(canFundExternally(consumer, executor), true);
});

test('the only destination call is the exact USDC transfer to the Ocean account', () => {
  const { to, value, data } = transferToConsumer(token, consumer, amount);
  assert.equal(to, token);
  assert.equal(value, 0n);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data }), {
    functionName: 'transfer',
    args: [consumer, amount],
  });
});

test('reverted, unrelated, removed and incorrect transfers cannot refresh the wallet as funded', async () => {
  const funding = { consumer, amount, onArrived: () => assert.fail('unexpected refresh') };
  for (const changes of [
    { status: 'reverted' },
    { transactionHash: '0x' + 'cd'.repeat(32) },
    { logs: [] },
    { logs: [transfer(consumer, consumer)] },
    { logs: [transfer(consumer, executor)] },
    { logs: [{ ...transfer(), address: executor }] },
    { logs: [{ ...transfer(), removed: true }] },
    { logs: [{ ...transfer(), data: numberToHex(amount - 1n, { size: 32 }) }] },
  ]) {
    await assert.rejects(
      confirmTopup(funding, token, hash, async () => ({ ...receipt, ...changes })),
      /verify/
    );
  }
  await assert.rejects(
    confirmTopup(funding, token, 'action-id', () => assert.fail('unexpected RPC')),
    /hash/
  );
});

test('waits for a verified receipt and a fresh Ocean balance, propagating refresh failure for SDK retry', async () => {
  let refreshed = false;
  const funding = {
    consumer,
    amount,
    onArrived: async () => {
      throw new Error('unavailable');
    },
  };
  const readReceipt = async (requested) => {
    assert.equal(requested, hash);
    return receipt;
  };
  await assert.rejects(confirmTopup(funding, token, hash, readReceipt), /unavailable/);
  funding.onArrived = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    refreshed = true;
  };
  await confirmTopup(funding, token, hash, readReceipt);
  assert.equal(refreshed, true);
});
