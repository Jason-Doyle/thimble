import type { Spec } from "./fixtures.js";

export function specifications(): Spec[];
export function expectedOutcomes(spec: Spec, arm: "baseline" | "candidate"): unknown[];
export function normalised(row: unknown, scope?: "all" | "io"): unknown;
export function verifyObservation(row: unknown, arm: "baseline" | "candidate"): true;
