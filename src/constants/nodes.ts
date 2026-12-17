/**
 * TODO: remove this allowlist once community nodes are allowed to run inference services. Delete the
 * constant and `isInferenceNode`, then remove every call site — the inference env picker
 * (select-inference-environment `isBookableEnv`), the template and package env resolvers
 * (use-template-envs, use-package-env) and the URL-hydration guard (inference-context `restoreEnv`).
 * The subsidized-node chip (subsidized-node-chip) also uses it to limit the chip to ON nodes, and the env
 * list (run-job-envs-context) to pin ON nodes on top; give them their own ON node list before deleting this one.
 * The remaining per-env checks (`features.services`, benchmark env, supported paid token) are
 * capability tests rather than policy, and must stay.
 */
export const ON_INFERENCE_NODES = [
  '16Uiu2HAmBxtwWEH8m9HLdCJncZGe9Ukj5xLxNhvM5KY17jjz899q',
  '16Uiu2HAmR9z4EhF9zoZcErrdcEJKCjfTpXJfBcmbNppbT3QYtBpi',
  '16Uiu2HAkvFtfjqQQ45FQBBuB6TiFnwPkm8f8qPpts2UNAEe8i8tn',
];

/** Whether a node's peer id is on the inference allowlist. Missing/empty id → not allowed. */
export function isInferenceNode(peerId: string | undefined | null): boolean {
  return !!peerId && ON_INFERENCE_NODES.includes(peerId);
}
