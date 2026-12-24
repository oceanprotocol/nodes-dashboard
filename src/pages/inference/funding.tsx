import { BASE_CHAIN_ID, CHAIN_ID } from '@/constants/chains';
import type { FundingFrame } from '@/lib/session-funding';
import dynamic from 'next/dynamic';

const Funding = dynamic(() => import('@/components/inference/spice-funding'), { ssr: false });

export default function FundingPage() {
  // No address, amount, or calls from a URL or a message. Only the live dashboard
  // in the same origin can supply the frame element and its current payment.
  if (
    typeof window === 'undefined' ||
    CHAIN_ID !== BASE_CHAIN_ID ||
    !('credentialless' in window && window.credentialless === true) ||
    window.parent !== window.top
  )
    return null;
  const frame = window.frameElement as FundingFrame | null;
  return frame?.funding ? <Funding funding={frame.funding} /> : null;
}
