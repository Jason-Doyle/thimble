import type * as PublicApi from "../../src/index.js";
type Api = typeof PublicApi;
export const MAX = 2_147_483_647, LONG = MAX * 2 + 1000, EPOCH = Date.UTC(2026, 11, 4);
export const scenarios = ["close-before-expiry", "dispose-before-expiry", "logout-before-expiry", "layout-change-before-expiry", "short-expiry", "long-expiry", "no-expiry", "already-expired"] as const;
export type Extra = "invalid-expiry" | "empty-expiry" | "exact-max" | "clock-backward" | "access-forward" | "failed-dispose" | "duplicate-close";
export type Spec = { scenario: typeof scenarios[number] | "host-close" | "host-dispose" | Extra; layout: "trie" | "snapshot"; handle: "zero-number" | "positive-number" | "object" | "native" };
export const allSpecs = (): Spec[] => [
  ...scenarios.flatMap(scenario => (["trie", "snapshot"] as const).flatMap(layout => (["zero-number", "positive-number", "object"] as const).map(handle => ({ scenario, layout, handle })))),
  ...(["host-close", "host-dispose"] as const).flatMap(scenario => (["trie", "snapshot"] as const).map(layout => ({ scenario, layout, handle: "native" as const }))),
];
export const caseId = (s: Spec) => [s.scenario, s.layout, s.handle].join("/");
export const isControl = (s: Spec) => ["short-expiry", "no-expiry", "already-expired"].includes(s.scenario);
const stringify = JSON.stringify.bind(JSON);
export const json = <T>(v: T): T => JSON.parse(stringify(v)) as T;
export const canonical = (v: unknown): string => v === null || typeof v !== "object" ? stringify(v) ?? "undefined" : Array.isArray(v)
  ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map(k => `${stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
type Counts = { cache: number; cacheHook: number; authority: number; logout: number; layout: number; reader: number };
type Failure = { name: string; message: string };
const failure = (e: unknown): Failure => ({ name: e instanceof Error ? e.name : typeof e, message: e instanceof Error ? e.message : String(e) });

export async function runCase(api: Api, spec: Spec) {
  const host = spec.handle === "native", realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout, realNow = Date.now;
  let wall = EPOCH, elapsed = 0, token = 0, phase = "setup", fatal: Failure | null = null, peak = 0;
  const events: Array<{ sequence: number; phase: string; op: string; [key: string]: unknown }> = [];
  const counts: Counts = { cache: 0, cacheHook: 0, authority: 0, logout: 0, layout: 0, reader: 0 };
  const tasks = new Map<unknown, { token: number; callback: () => void; due: number }>();
  const binding: { mode: string; kinds: string[]; requestedDelays: Array<number | string>; expiresAt: string | null } = { mode: host ? "host" : "virtual", kinds: [], requestedDelays: [], expiresAt: null };
  const record = (op: string, detail: Record<string, unknown> = {}) => events.push({ sequence: events.length, phase, op, clock: host ? null : { wall, elapsed }, ...json(detail) });
  const set = (fn: (...args: unknown[]) => unknown, delay?: number, ...args: unknown[]) => {
    if (typeof fn !== "function") throw new Error("The fixture accepts function timers only");
    const n = token++, effective = Number.isFinite(delay) ? Math.max(0, Math.trunc(delay!)) : 0;
    let handle: unknown;
    const callback = () => { const task = tasks.get(handle); if (!task) return; tasks.delete(handle); record("fire", { token: n }); fn(...args); };
    if (host) handle = realSet(callback, delay);
    else handle = spec.handle === "object" ? { token: n } : n + (spec.handle === "positive-number" ? 11 : 0);
    tasks.set(handle, { token: n, callback, due: elapsed + effective }); peak = Math.max(peak, tasks.size);
    binding.kinds.push(typeof handle); binding.requestedDelays.push(Number.isFinite(delay) ? delay! : String(delay));
    record("set", { token: n, ...(host ? {} : { requested: Number.isFinite(delay) ? delay : String(delay), delay: effective, due: elapsed + effective }) });
    return handle;
  };
  const clear = (handle: unknown) => {
    const task = tasks.get(handle); record("clear", { token: task?.token ?? null });
    if (task) { tasks.delete(handle); if (host) realClear(handle as ReturnType<typeof setTimeout>); }
  };
  globalThis.setTimeout = set as unknown as typeof setTimeout;
  globalThis.clearTimeout = clear as typeof clearTimeout;
  if (!host) Date.now = () => wall;
  const duration = host ? 3_600_000 : spec.scenario === "long-expiry" ? LONG : spec.scenario === "already-expired" ? -1 : spec.scenario === "exact-max" ? MAX : 1000;
  const expiresAt = spec.scenario === "no-expiry" ? undefined : spec.scenario === "empty-expiry" ? "" : spec.scenario === "invalid-expiry" ? "not-a-date" : new Date((host ? realNow() : EPOCH) + duration).toISOString();
  binding.expiresAt = expiresAt ?? null;
  let client: InstanceType<Api["ThimbleClient"]> | undefined, cache: InstanceType<Api["TieredObjectCache"]> | undefined;
  const checkpoints: Array<{ label: string; active: boolean; pending: number; counts: Counts }> = [], actions: Array<{ action: string; error: Failure | null }> = [];
  const publicProbes: Array<{ label: string; value: unknown; error: Failure | null }> = [];
  let driverCancelled = 0, sourcePendingBeforeDriver = 0;
  const bounded = async <T>(p: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([p, new Promise<never>((_, reject) => { timer = realSet(() => reject(new Error("Driver liveness deadline")), 10_000); })]); }
    finally { if (timer !== undefined) realClear(timer); }
  };
  const settle = async () => {
    const pending = (client as unknown as { cleanupPromise?: Promise<void> } | undefined)?.cleanupPromise;
    if (pending) await bounded(pending.catch(() => undefined));
    await new Promise<void>(resolve => realSet(resolve, 0));
  };
  const checkpoint = (label: string) => checkpoints.push({ label, active: (client as unknown as { active: boolean }).active, pending: tasks.size, counts: json(counts) });
  const advance = async (delta: number) => {
    wall += delta; elapsed += delta; record("advance", { delta });
    for (let fired = 0; ; fired++) {
      const next = [...tasks.values()].filter(t => t.due <= elapsed).sort((a, b) => a.due - b.due || a.token - b.token)[0];
      if (!next) break;
      if (fired > 10) throw new Error("Unexpected timer rearm loop");
      next.callback(); await settle();
    }
  };
  const action = async (name: "close" | "dispose" | "logout" | "layout") => {
    record("action", { name }); let error: Failure | null = null;
    try {
      if (name === "layout") await bounded(client!.applyBundle({ collection: "notes", id: "record", revision: 1, document: null, layout: spec.layout === "trie" ? "snapshot" : "trie", objects: [] }));
      else if (name === "close") client!.close();
      else await bounded(client![name]());
    } catch (e) { error = failure(e); }
    actions.push({ action: name, error }); await settle();
  };
  const probe = async (label: string) => {
    try { publicProbes.push({ label, value: await bounded(client!.get("notes", "record")), error: null }); }
    catch (e) { publicProbes.push({ label, value: null, error: failure(e) }); }
    await settle();
  };
  try {
    class ObservedCache extends api.TieredObjectCache {
      override async destroy() {
        counts.cache++; record("cache-destroy");
        if (spec.scenario === "failed-dispose" && counts.cache === 1) throw new Error("cleanup-failed");
        await super.destroy();
      }
    }
    cache = new ObservedCache(new api.MemoryObjectCache(), false);
    client = new api.ThimbleClient({ cache, headTtlMs: 1, ...(expiresAt !== undefined ? { keyExpiresAt: expiresAt } : {}),
      scopeId: `p24:${caseId(spec)}`, channelName: `p24:${caseId(spec)}`, collectionLayouts: { notes: spec.layout },
      reader: { async get(key) { counts.reader++; record("reader", { key }); return { status: "missing" as const, key }; } },
      onCacheDestroyed: async () => { counts.cacheHook++; record("cache-hook"); },
      onAuthorityLogout: async () => { counts.authority++; record("authority-hook"); },
      onLogout: error => { counts.logout++; record("logout-hook", { error: error ? failure(error) : null }); },
      onLayoutChange: () => { counts.layout++; record("layout-hook"); },
    });
    await settle(); checkpoint("initial"); phase = "exercise";
    if (spec.scenario.includes("close")) {
      await action("close"); if (spec.scenario === "duplicate-close") await action("close"); checkpoint("after-action");
    } else if (spec.scenario.includes("dispose")) {
      await action("dispose"); if (spec.scenario === "failed-dispose") await action("dispose"); checkpoint("after-action");
    } else if (spec.scenario === "logout-before-expiry") { await action("logout"); checkpoint("after-action"); }
    else if (spec.scenario === "layout-change-before-expiry") { await action("layout"); checkpoint("after-action"); }
    if (!host) {
      if (spec.scenario === "long-expiry") {
        await advance(MAX); checkpoint("chunk-one"); await probe("before-deadline"); checkpoint("after-probe");
        await advance(MAX); checkpoint("chunk-two"); await advance(1000);
      } else if (spec.scenario === "clock-backward") {
        wall -= 100; record("wall-adjust", { delta: -100 }); await advance(1000); checkpoint("early-wall"); await advance(100);
      } else if (spec.scenario === "access-forward") {
        wall += 2000; record("wall-adjust", { delta: 2000 }); await probe("expired-access"); checkpoint("after-access"); await advance(1000);
      } else await advance(spec.scenario === "invalid-expiry" ? 0 : duration > 0 ? duration : 0);
    }
    checkpoint(host ? "host-settled" : "after-deadline");
  } catch (e) { fatal = failure(e); }
  finally {
    phase = "cleanup";
    try { if (client) await bounded(client.dispose()); await settle(); if (client) checkpoint("source-cleanup"); }
    catch (e) { fatal ??= failure(e); }
    sourcePendingBeforeDriver = tasks.size;
    for (const [handle, task] of [...tasks]) { driverCancelled++; record("driver-clear", { token: task.token }); if (host) realClear(handle as ReturnType<typeof setTimeout>); tasks.delete(handle); }
    client?.close();
    globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; Date.now = realNow;
  }
  const cost = (scope?: string) => {
    const selected = events.filter(e => !scope || e.phase === scope);
    return { sets: selected.filter(e => e.op === "set").length, clears: selected.filter(e => e.op === "clear").length, fires: selected.filter(e => e.op === "fire").length,
      cache: selected.filter(e => e.op === "cache-destroy").length, authority: selected.filter(e => e.op === "authority-hook").length,
      notifications: selected.filter(e => e.op === "logout-hook").length, reader: selected.filter(e => e.op === "reader").length, events: selected.length };
  };
  return { id: caseId(spec), spec, binding, duration, transportSentinel: JSON.parse('{"__proto__":{"retained":true},"constructor":"data"}'),
    fatal, checkpoints, actions, publicProbes, counts, peak, sourcePendingBeforeDriver, driverCancelled, events,
    work: { all: cost(), setup: cost("setup"), exercise: cost("exercise"), cleanup: cost("cleanup") },
    cleanup: { empty: tasks.size === 0, restored: globalThis.setTimeout === realSet && globalThis.clearTimeout === realClear && Date.now === realNow } };
}
