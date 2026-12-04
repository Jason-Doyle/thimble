import type { Spec } from "./fixtures.js";

export function specifications(): Spec[];
export function expectedOutcomes(spec: Spec): unknown[];
export function normalised(row: unknown): unknown;
export function verifyObservation(row: unknown, arm: "baseline" | "candidate"): true;
export function nativeGraph(observations: unknown[]): string;
