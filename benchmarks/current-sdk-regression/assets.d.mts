export type Bundle={code:string;sha256:string;loaded:Array<{path:string;sha256:string}>;externalImports:string[]};
export const root:string;
export function sha(body:Buffer|string):string;
export function norm(body:Buffer|string):string;
export function currentAssets():Promise<{api:Bundle;driver:Bundle;ordinaryTest:{path:string;sha256:string};contract:{path:string;sha256:string}}>;
export function ordinaryImportGraph():Promise<{sha256:string;loaded:Array<{path:string;sha256:string}>;externalImports:string[];historyFree:boolean;savedSdkAssetFree:boolean;currentSdkIncluded:boolean}>;
