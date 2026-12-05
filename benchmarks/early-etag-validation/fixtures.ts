import type * as PublicApi from "../../src/index.js";
type Api = typeof PublicApi;
export type Reader = "bytes" | "json";
export type Header = "absent" | "empty" | "strong" | "weak" | "whitespace" | "quoted-empty";
export type Spec = {
  reader: Reader; status: number; header: Header; body: "closed" | "gated" | "error" | "null";
  cancel?: "reject" | "pending" | "throw" | "locked"; lateHeader?: string;
};
export const headerValue = (header: Header): string | null => ({ absent: null, empty: "", strong: '"etag-new"', weak: 'W/"etag-new"', whitespace: "", "quoted-empty": '""' })[header];
export const recordValue = () => ({ id: "record", label: "kept", nested: { ok: true } });
export const caseId = (s: Spec) => [s.reader, s.status, s.header, s.body, ...(s.cancel ? [s.cancel] : []), ...(s.lateHeader !== undefined ? ["late-header"] : [])].join("/");
export const role = (s: Spec) => s.status !== 200 || (["strong", "weak"].includes(s.header) && s.body === "closed") ? "full-work"
  : ["strong", "weak"].includes(s.header) ? `semantic-${s.body}` : "target";
export const allSpecs = (): Spec[] => (["bytes", "json"] as const).flatMap(reader => [
  ...(["absent", "empty", "strong", "weak"] as const).flatMap(header => (["closed", "gated", "error"] as const).map(body => ({ reader, status: 200, header, body }))),
  ...[304, 404, 503].flatMap(status => (["absent", "strong"] as const).map(header => ({ reader, status, header, body: status === 304 ? "null" as const : "closed" as const }))),
  ...(["absent", "empty"] as const).map(header => ({ reader, status: 200, header, body: "null" as const })),
]);
const stringify = JSON.stringify.bind(JSON);
export const json = <T>(value: T): T => JSON.parse(stringify(value, (_key, v: unknown) => v instanceof Uint8Array ? Array.from(v) : v)) as T;
export const canonical = (v: unknown): string => v === null || typeof v !== "object" ? stringify(v) ?? "undefined" : Array.isArray(v)
  ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map(key => `${stringify(key)}:${canonical((v as Record<string, unknown>)[key])}`).join(",")}}`;
type Failure = { name: string; message: string; status: number | null; key: string | null };
type Outcome = { value: unknown; error: Failure | null };
const failure = (error: unknown): Failure => {
  const e = error as { name?: string; message?: string; status?: number; key?: string } | null;
  return { name: e?.name ?? typeof error, message: e?.message ?? String(error), status: e?.status ?? null, key: e?.key ?? null };
};
async function calibrateReadError(): Promise<Failure> {
  const response = new Response(new ReadableStream({ start(controller) { controller.error(new Error("body-read-failed")); } }));
  try { await response.arrayBuffer(); }
  catch (error) { return failure(error); }
  throw new Error("The native errored-body calibration unexpectedly succeeded");
}
export async function runCase(api: Api, spec: Spec) {
  let phase = "setup", fatal: Failure | null = null, cancelled = false, cancellationReleased = spec.cancel !== "pending";
  let settled = false, outcome: Outcome | null = null;
  const events: Array<{ sequence: number; phase: string; op: string; [key: string]: unknown }> = [], unhandled: Failure[] = [];
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, ...json(detail) });
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const drain = async () => { for (let n = 0; n < 2; n++) await new Promise<void>(resolve => realSet(resolve, 0)); };
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = realSet(() => reject(new Error("Driver liveness deadline")), 5000); })]); }
    finally { if (timer !== undefined) realClear(timer); }
  };
  const readErrorBinding = spec.body === "error" ? await bounded(calibrateReadError()) : null;
  const onUnhandled = (reason: unknown) => { unhandled.push(failure(reason)); record("unhandled", { error: failure(reason) }); };
  const onBrowserUnhandled = (event: PromiseRejectionEvent) => { event.preventDefault(); onUnhandled(event.reason); };
  const browser = typeof globalThis.addEventListener === "function";
  if (browser) globalThis.addEventListener("unhandledrejection", onBrowserUnhandled);
  else process.on("unhandledRejection", onUnhandled);
  const payloadText = stringify(recordValue()), payload = new TextEncoder().encode(payloadText);
  let releaseCancellation: () => void = () => undefined;
  const cancellationGate = new Promise<void>(resolve => { releaseCancellation = resolve; });
  let stream: ReadableStream<Uint8Array> | null = null, response: Response | undefined, controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let lock: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const counters = () => ({ headerGets: events.filter(e => e.op === "header-get").length, arrayBuffers: events.filter(e => e.op === "array-buffer").length, cancels: events.filter(e => e.op === "cancel").length, underlying: events.filter(e => e.op === "underlying-cancel").length });
  const snapshot = () => ({ settled, outcome: json(outcome), bodyUsed: response?.bodyUsed ?? false, locked: response?.body?.locked ?? false, ...counters(), pendingCancellation: spec.cancel === "pending" && cancelled && !cancellationReleased });
  let beforeRelease: ReturnType<typeof snapshot> | null = null, afterDelivery: ReturnType<typeof snapshot> | null = null;
  try {
    if (spec.body !== "null") {
      stream = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value; record("stream-start", { payloadBytes: payload.byteLength });
          if (spec.body === "closed") { value.enqueue(payload); record("enqueue", { bytes: payload.byteLength }); value.close(); record("stream-close"); }
          else if (spec.body === "error") { value.error(new Error("body-read-failed")); record("stream-error"); }
        },
        cancel(reason: unknown) {
          cancelled = true; record("underlying-cancel", { reason: reason === undefined ? "undefined" : String(reason) });
          if (spec.cancel === "reject") return Promise.reject(new Error("cancel-failed"));
          if (spec.cancel === "pending") return cancellationGate;
        },
      });
      const cancel = stream.cancel.bind(stream);
      stream.cancel = (reason?: unknown) => { record("cancel", { reason: reason === undefined ? "undefined" : String(reason) }); if (spec.cancel === "throw" && phase === "exercise") throw new Error("cancel-throw"); return cancel(reason); };
    } else record("body-null");
    const headers: Record<string, string> = { "content-type": "application/json" }, value = headerValue(spec.header);
    if (value !== null) headers.etag = spec.header === "whitespace" ? " \t " : value;
    response = new Response(stream, { status: spec.status, headers });
    const getHeader = response.headers.get.bind(response.headers);
    response.headers.get = (name: string) => { const result = getHeader(name); record("header-get", { name: name.toLowerCase(), value: result }); return result; };
    const read = response.arrayBuffer.bind(response);
    response.arrayBuffer = () => { record("array-buffer"); return read(); };
    if (spec.cancel === "locked") { lock = stream!.getReader(); record("lock"); }
    const fetchImplementation = function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      record("fetch", { url: String(input), globalReceiver: this === globalThis, headers: Array.from(new Headers(init?.headers).entries()), credentials: init?.credentials ?? null, cache: init?.cache ?? null }); return Promise.resolve(response!);
    } as typeof fetch;
    const base = "https://objects.example.test/base///?sig=read", origin = "https://app.example.test/view", key = "content-trie/notes/HEAD.json";
    const reader = spec.reader === "bytes" ? new api.HttpByteObjectReader(base, fetchImplementation, origin) : new api.HttpJsonObjectReader(base, fetchImplementation, origin);
    phase = "exercise";
    const pending = reader.get(key, "etag-old").then(value => { settled = true; outcome = { value: json(value), error: null }; record("outcome", outcome); }, error => { settled = true; outcome = { value: null, error: failure(error) }; record("outcome", outcome); });
    if (spec.body !== "gated") await bounded(pending);
    await drain(); beforeRelease = snapshot();
    phase = "delivery";
    if (spec.lateHeader !== undefined) { response.headers.set("etag", spec.lateHeader); record("mutate-header", { value: spec.lateHeader }); }
    if (spec.body === "gated") {
      record("deliver", { accepted: !cancelled, bytes: cancelled ? 0 : payload.byteLength });
      if (!cancelled) { controller!.enqueue(payload); record("enqueue", { bytes: payload.byteLength }); controller!.close(); record("stream-close"); }
    }
    await bounded(pending); await drain(); afterDelivery = snapshot();
  } catch (error) { fatal = failure(error); }
  finally {
    phase = "cleanup";
    if (spec.cancel === "pending") { cancellationReleased = true; record("release-cancel"); releaseCancellation(); }
    if (lock) { lock.releaseLock(); record("unlock"); }
    try { if (stream && !response?.bodyUsed) await bounded(stream.cancel("driver-cleanup")); }
    catch (error) { record("driver-cancel-error", { error: failure(error) }); }
    await drain();
    if (browser) globalThis.removeEventListener("unhandledrejection", onBrowserUnhandled);
    else process.removeListener("unhandledRejection", onUnhandled);
  }
  const cost = (scope?: string) => {
    const selected = events.filter(event => !scope || event.phase === scope), count = (op: string) => selected.filter(event => event.op === op).length;
    return { fetches: count("fetch"), headerGets: count("header-get"), arrayBuffers: count("array-buffer"), cancels: count("cancel"), underlying: count("underlying-cancel"), deliveries: count("deliver"), events: selected.length };
  };
  return { id: caseId(spec), spec, role: role(spec), payloadText, payload: Array.from(payload), readErrorBinding, fatal, beforeRelease, afterDelivery, outcome: outcome as Outcome | null, unhandled, events,
    transportSentinel: JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'),
    work: { setup: cost("setup"), exercise: cost("exercise"), delivery: cost("delivery"), cleanup: cost("cleanup"), all: cost() },
    finalState: { bodyUsed: response?.bodyUsed ?? false, locked: response?.body?.locked ?? false },
    cleanup: { bodyDisturbedOrNull: response?.body === null || response?.bodyUsed === true, listenerRemoved: true, cancellationReleased } };
}
