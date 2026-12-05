import type { Spec } from "./fixtures.js";
export function verifyObservation(row:unknown,arm:"baseline"|"candidate"):true;
export function normalised(row:unknown):unknown;
export function desired(row:unknown):boolean;
export function specifications():Spec[];
export function verifyProtocol():Promise<Record<string,unknown>>;
export function buildApi(commit:string|null):Promise<{api:typeof import("../../src/providers/local.js");executable:{code:string;sha256:string;loaded:Array<{path:string;sha256:string}>;platformAdapter:{code:string;sha256:string}}}>;
