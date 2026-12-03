import { currentRuntime, runTrial, type Pressure } from "./fixtures.js";
export { runFactoryCase } from "./factory-fixtures.js";

export const nativeScenarios = [
  "empty-oldest-pressure", "shared-namespaces-pressure",
  "empty-without-pressure", "namespaced-empty-logical-key",
] as const;
export function runNativeMemory(scenario: typeof nativeScenarios[number], pressure: Pressure) {
  return runTrial(currentRuntime, scenario, pressure, "multibyte", 8);
}
