import type * as PublicApi from "../../src/index.js";
type Api = typeof PublicApi;
export type Reader = "bytes" | "json" | "bundle";
export type Body = "open" | "reject" | "pending" | "null" | "closed" | "locked" | "throw" | "read-error";
export type Spec = { reader: Reader; status: number; body: Body; variant?: "malformed-json" | "malformed-bundle" | "missing-etag" };
export const readers = ["bytes", "json", "bundle"] as const;
export const allSpecs = (): Spec[] => readers.flatMap(reader => [
  ...[404, 409, 413, 503].flatMap(status => (["open", "reject", "pending", "null"] as const).map(body => ({ reader, status, body }))),
  { reader, status: 200, body: "closed" }, { reader, status: 304, body: "null" },
]);
export const caseId = (s: Spec) => [s.reader, s.status, s.body, ...(s.variant ? [s.variant] : [])].join("/");
export const isControl = (s: Spec) => s.status === 200 || s.status === 304 || s.body === "null";
export const recordValue = () => ({ id: "record", label: "kept", nested: { ok: true } });
export const bundleValue = () => ({ collection: "notes", id: "record", revision: 1, layout: "trie", document: recordValue(), objects: [] });
const stringify = JSON.stringify.bind(JSON);
export const json = <T>(value: T): T => JSON.parse(stringify(value, (_key, v: unknown) => v instanceof Uint8Array ? Array.from(v) : v)) as T;
export const canonical = (v: unknown): string => v === null || typeof v !== "object" ? stringify(v) ?? "undefined" : Array.isArray(v)
  ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map(key => `${stringify(key)}:${canonical((v as Record<string, unknown>)[key])}`).join(",")}}`;
type Failure = { name: string; message: string; status: number | null; key: string | null };
const failure = (error: unknown): Failure => {
  const e = error as { name?: string; message?: string; status?: number; key?: string } | null;
  return { name: e?.name ?? typeof error, message: e?.message ?? String(error), status: e?.status ?? null, key: e?.key ?? null };
};
type Counts = { fetches: number; arrayBuffers: number; texts: number; cancels: number; underlying: number; releases: number; events: number };

export async function runCase(api: Api, spec: Spec) {
  let phase = "setup", fatal: Failure | null = null, released = spec.body !== "pending";
  const events: Array<{ sequence: number; phase: string; op: string; [key: string]: unknown }> = [];
  const unhandled: Failure[] = [];
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const drain = async () => { for (let n = 0; n < 2; n++) await new Promise<void>(resolve => realSet(resolve, 0)); };
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = realSet(() => reject(new Error("Driver liveness deadline")), 5000); })]); }
    finally { if (timer !== undefined) realClear(timer); }
  };
  const onUnhandled = (reason: unknown) => { unhandled.push(failure(reason)); record("unhandled", { error: failure(reason) }); };
  const onBrowserUnhandled = (event: PromiseRejectionEvent) => { event.preventDefault(); onUnhandled(event.reason); };
  const browser = typeof globalThis.addEventListener === "function";
  if (browser) globalThis.addEventListener("unhandledrejection", onBrowserUnhandled);
  else process.on("unhandledRejection", onUnhandled);

  const payloadText = spec.variant === "malformed-json" ? "{" : spec.variant === "malformed-bundle" ? "{}" : stringify(spec.reader === "bundle" ? bundleValue() : recordValue());
  const payload = new TextEncoder().encode(payloadText);
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { releaseGate = resolve; });
  let stream: ReadableStream<Uint8Array> | null = null, response: Response | undefined;
  let lock: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let sourceState: { bodyUsed: boolean; locked: boolean; cancels: number; underlying: number; pendingCancellation: boolean } | null = null;
  let outcome: { value: unknown; error: Failure | null } = { value: null, error: null };
  try {
    if (spec.body !== "null") {
      stream = new ReadableStream<Uint8Array>({
        start(controller) {
          record("stream-start", { bytes: payload.byteLength });
          if (spec.body === "read-error") { controller.error(new Error("body-read-failed")); record("stream-error"); return; }
          controller.enqueue(payload);
          if (spec.body === "closed") { controller.close(); record("stream-close"); }
        },
        cancel(reason: unknown) {
          record("underlying-cancel", { reason: reason === undefined ? "undefined" : String(reason), behaviour: spec.body });
          if (spec.body === "reject") return Promise.reject(new Error("cancel-failed"));
          if (spec.body === "pending") return gate;
        },
      });
      const cancel = stream.cancel.bind(stream);
      stream.cancel = (reason?: unknown) => {
        record("cancel", { reason: reason === undefined ? "undefined" : String(reason) });
        if (spec.body === "throw" && phase === "exercise") throw new Error("cancel-throw");
        return cancel(reason);
      };
    } else record("body-null");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (spec.variant !== "missing-etag") headers.etag = '"etag-new"';
    response = new Response(stream, { status: spec.status, headers });
    if (spec.body === "locked") { lock = stream!.getReader(); record("lock"); }
    const arrayBuffer = response.arrayBuffer.bind(response), text = response.text.bind(response);
    response.arrayBuffer = () => { record("array-buffer"); return arrayBuffer(); };
    response.text = () => { record("text"); return text(); };
    const fetchImplementation = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      record("fetch", { url: String(input), globalReceiver: this === globalThis, headers: Array.from(new Headers(init?.headers).entries()), credentials: init?.credentials ?? null, cache: init?.cache ?? null });
      return Promise.resolve(response!);
    } as typeof fetch;
    const base = "https://objects.example.test/base///?sig=read", origin = "https://app.example.test/view", key = "content-trie/notes/HEAD.json";
    const get: () => Promise<unknown> = spec.reader === "bundle"
      ? () => new api.HttpPointReadBundleReader(base, "scope:user", fetchImplementation, origin).get("notes", "record")
      : spec.reader === "json"
        ? () => new api.HttpJsonObjectReader(base, fetchImplementation, origin).get(key, "etag-old")
        : () => new api.HttpByteObjectReader(base, fetchImplementation, origin).get(key, "etag-old");
    phase = "exercise";
    try { outcome = { value: json(await bounded(get())), error: null }; }
    catch (error) { outcome = { value: null, error: failure(error) }; }
    record("outcome", outcome);
    await drain();
    const selected = events.filter(event => event.phase === "exercise");
    sourceState = { bodyUsed: response.bodyUsed, locked: response.body?.locked ?? false, cancels: selected.filter(e => e.op === "cancel").length, underlying: selected.filter(e => e.op === "underlying-cancel").length, pendingCancellation: spec.body === "pending" && !released && selected.some(e => e.op === "underlying-cancel") };
  } catch (error) { fatal = failure(error); }
  finally {
    phase = "cleanup";
    if (spec.body === "pending") { released = true; record("release"); releaseGate(); }
    if (lock) { lock.releaseLock(); record("unlock"); }
    try { if (stream && !response?.bodyUsed) await bounded(stream.cancel("driver-cleanup")); }
    catch (error) { record("driver-cancel-error", { error: failure(error) }); }
    await drain();
    if (browser) globalThis.removeEventListener("unhandledrejection", onBrowserUnhandled);
    else process.removeListener("unhandledRejection", onUnhandled);
  }
  const cost = (scope?: string): Counts => {
    const selected = events.filter(event => !scope || event.phase === scope);
    const count = (op: string) => selected.filter(event => event.op === op).length;
    return { fetches: count("fetch"), arrayBuffers: count("array-buffer"), texts: count("text"), cancels: count("cancel"), underlying: count("underlying-cancel"), releases: count("release"), events: selected.length };
  };
  return { id: caseId(spec), spec, payloadText, payload: Array.from(payload), fatal, outcome, sourceState, unhandled, events,
    transportSentinel: JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'),
    work: { setup: cost("setup"), exercise: cost("exercise"), cleanup: cost("cleanup"), all: cost() },
    finalState: { bodyUsed: response?.bodyUsed ?? false, locked: response?.body?.locked ?? false },
    cleanup: { bodyDisturbedOrNull: response?.body === null || response?.bodyUsed === true, listenerRemoved: true, cancellationReleased: released } };
}
