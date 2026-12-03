import { IndexedDbObjectCache } from "../../src/browser/cache.js";
import { runTrial, type Policy } from "./fixtures.js";

export const encryptedScenarios = [
  "replaced-set", "same-metadata-replacement", "same-iv-new-ciphertext",
  "peer-replacement", "two-failed-readers", "unchanged-corrupt",
  "destroy-recreate", "successful-read",
] as const;
export function runEncryptedScenario(scenario: typeof encryptedScenarios[number], policy: Policy) {
  const limit = encryptedScenarios.indexOf(scenario) % 2 === 0 ? "bounded" : "unbounded";
  return runTrial(IndexedDbObjectCache, scenario, policy, limit);
}
export function runAtomicCleanup(policy: Policy) {
  return runTrial(IndexedDbObjectCache, "unchanged-corrupt", policy,
    policy === "content" ? "bounded" : "unbounded", "head", { atomic: true });
}
export function runReopenedConnection(policy: Policy, limit: "bounded" | "unbounded") {
  return runTrial(IndexedDbObjectCache, "replaced-set", policy, limit, "head",
    { closeDuringRead: true });
}
