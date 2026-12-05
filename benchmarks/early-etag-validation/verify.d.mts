import type { Spec } from "./fixtures.js";
export function verifyObservation(row:unknown,arm:"baseline"|"candidate"):true;
export function verifySemanticPair(baseline:unknown,candidate:unknown):true;
export function normalised(row:unknown):unknown;
export function correspondence(row:unknown):unknown;
export function desired(row:unknown):boolean;
export function specifications():Spec[];
export function buildApi(commit:string|null):Promise<{api:typeof import("../../src/index.js");executable:{code:string;sha256:string;loaded:Array<{path:string;sha256:string}>}}>;
export function buildFixture(commit:string|null):Promise<{code:string;sha256:string;loaded:Array<{path:string;sha256:string}>}>;
