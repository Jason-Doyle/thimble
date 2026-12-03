import {
  MemoryObjectCache, NamespacedPersistentObjectCache, TieredObjectCache,
  type CachedJsonObject, type PersistentObjectCache,
} from "../../src/browser/cache.js";

export const scenarios = [
  "concurrent-distinct-sets", "concurrent-distinct-deletes", "late-set-delete",
  "late-delete-set", "late-set-clear", "late-set-destroy", "late-clear-set",
  "late-destroy-set", "cross-wrapper-barrier-chain", "independent-key-progress",
  "foreign-namespace-progress", "sequential-reuse", "registry-failure",
  "payload-failure", "cleanup-failure", "split-delegate-control",
] as const;
export type Scenario = typeof scenarios[number];
export type Policy = "content" | "locations";
export type Shape = "head" | "branch";
export type Runtime = {
  Wrapper: typeof NamespacedPersistentObjectCache;
  Memory: typeof MemoryObjectCache;
  Tiered: typeof TieredObjectCache;
};
export const currentRuntime: Runtime = {
  Wrapper: NamespacedPersistentObjectCache, Memory: MemoryObjectCache, Tiered: TieredObjectCache,
};
export type Backend = {
  read(key: string): CachedJsonObject | null | Promise<CachedJsonObject | null>;
  write(entry: CachedJsonObject): void | Promise<void>;
  remove(key: string): void | Promise<void>;
  snapshot(): CachedJsonObject[] | Promise<CachedJsonObject[]>;
};
type Kind = "set" | "delete" | "clear" | "destroy";
type Failure = "registry" | "payload" | "cleanup";
type Action = {
  id: number; actor: number; namespace: string; kind: Kind; key?: string;
  entry?: CachedJsonObject; fail?: Failure; admitted?: boolean; settled: boolean;
  outcome?: string; originalReason?: boolean;
};
type Event = {
  event: string; phase: string; id?: number; action?: number; actor?: number;
  kind?: string; key?: string; entry?: CachedJsonObject | null; error?: string;
};
type Options = {
  backend?: Backend; key?: string; afterCommit?: boolean; synchronousCleanupThrow?: boolean;
  disabledPolicy?: boolean; memoryOnly?: boolean; malformedRegistry?: boolean;
};
const copy = globalThis.structuredClone.bind(globalThis);
const clock = 1_700_000_000_000, owner = "p16", foreign = "p16:other";
export const scoped = (namespace: string, key: string) => `${namespace.length}:${namespace}:${key}`;
export const registryKey = (namespace: string) => scoped(namespace, "__thimbledb_cache_keys__");
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]),
  );
  return value;
}
export const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const ordered = (values: CachedJsonObject[]) => [...values].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const keysOf = (entry?: CachedJsonObject | null) => new Set(
  entry && Array.isArray(entry.value) && entry.value.every(key => typeof key === "string")
    ? entry.value as string[] : [],
);
const marker = (namespace: string, keys: Set<string>): CachedJsonObject => ({
  key: registryKey(namespace), etag: "", value: [...keys].sort(), cachedAt: clock, checkedAt: clock, immutable: false,
});
export function entry(shape: Shape, version: number, key: string): CachedJsonObject {
  return {
    key, etag: shape === "head" ? `version-${version}` : "immutable-content",
    value: shape === "head" ? { revision: version, rootHash: `root-${version}` }
      : { kind: "branch", children: { a: "immutable-child" } },
    cachedAt: version * 100, checkedAt: version * 100, immutable: shape === "branch",
  };
}
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
export async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} stalled`)), 5_000);
    })]);
  } finally { clearTimeout(timer); }
}
export async function flush() { for (let turn = 0; turn < 128; turn++) await Promise.resolve(); }
export class MapBackend implements Backend {
  readonly entries = new Map<string, CachedJsonObject>();
  read(key: string) { return copy(this.entries.get(key) ?? null); }
  write(value: CachedJsonObject) { this.entries.set(value.key, copy(value)); }
  remove(key: string) { this.entries.delete(key); }
  snapshot() { return ordered([...this.entries.values()].map(value => copy(value))); }
}
function thenable<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value && typeof (value as Promise<T>).then === "function");
}

export async function runTrial(
  runtime: Runtime, scenario: Scenario, policy: Policy = "content", shape: Shape = "head",
  callers: 2 | 4 = 2, options: Options = {},
) {
  const backend = options.backend ?? new MapBackend(), expected = new Map<string, CachedJsonObject>();
  const suffix = shape === "head" ? "HEAD.json" : "branch.json";
  const key = options.key ?? `item-0/${suffix}`, otherKey = (index: number) => index === 0 ? key : `item-${index}/${suffix}`;
  const keepKey = `kept/${suffix}`, failKey = `${options.synchronousCleanupThrow ? "z-failure" : "failure"}/${suffix}`, heldKey = `held/${suffix}`;
  const actions: Action[] = [];
  const add = (kind: Kind, actor: number, logicalKey = key, fail?: Failure, namespace = owner) => {
    const id = actions.length;
    actions.push({ id, actor, namespace, kind, settled: false, ...(fail ? { fail } : {}),
      ...(kind === "set" || kind === "delete" ? { key: logicalKey } : {}),
      ...(kind === "set" ? { entry: entry(shape, id + 1, logicalKey) } : {}) });
  };
  if (scenario === "concurrent-distinct-sets" || scenario === "split-delegate-control") {
    for (let actor = 0; actor < callers; actor++) add("set", actor, otherKey(actor));
  } else if (scenario === "concurrent-distinct-deletes") {
    for (let actor = 0; actor < callers; actor++) add("delete", actor, otherKey(actor));
  } else if (scenario === "late-set-delete") { add("set", 0); add("delete", 1); }
  else if (scenario === "late-delete-set") { add("delete", 0); add("set", 1); }
  else if (scenario === "late-set-clear" || scenario === "late-set-destroy") {
    add("set", 0); add(scenario === "late-set-clear" ? "clear" : "destroy", 1);
  } else if (scenario === "late-clear-set" || scenario === "late-destroy-set") {
    add(scenario === "late-clear-set" ? "clear" : "destroy", 0); add("set", 1);
  } else if (scenario === "cross-wrapper-barrier-chain") {
    add("set", 0); add("clear", 1); add("set", 2 % callers); add("destroy", 3 % callers); add("set", 0);
  } else if (scenario === "independent-key-progress" || scenario === "foreign-namespace-progress") {
    add("set", 0);
    for (let actor = 1; actor < callers; actor++) add("set", actor, otherKey(actor), undefined,
      scenario === "foreign-namespace-progress" ? foreign : owner);
  } else if (scenario === "sequential-reuse") {
    add("set", 0); add("set", 1); add("delete", 0); add("clear", 1); add("destroy", 0); add("set", 1, otherKey(1));
  } else if (scenario === "registry-failure" || scenario === "payload-failure") {
    add("set", 0, key, scenario === "registry-failure" ? "registry" : "payload"); add("set", 1, otherKey(1));
  } else { add("destroy", 0, key, "cleanup"); add("set", 1, heldKey); }
  const seed = async (value: CachedJsonObject) => { await backend.write(value); expected.set(value.key, copy(value)); };
  const seedNamespace = async (namespace: string, values: CachedJsonObject[]) => {
    for (const value of values) await seed({ ...value, key: scoped(namespace, value.key) });
    await seed(marker(namespace, new Set(values.map(value => value.key))));
  };
  const ownSeeds = [entry(shape, 90, keepKey)];
  if (scenario === "concurrent-distinct-deletes") {
    for (let actor = 0; actor < callers; actor++) ownSeeds.push(entry(shape, 0, otherKey(actor)));
  } else if (["late-delete-set", "late-clear-set", "late-destroy-set"].includes(scenario)) ownSeeds.push(entry(shape, 0, key));
  else if (scenario === "cleanup-failure") ownSeeds.push(entry(shape, 0, failKey), entry(shape, 0, heldKey));
  await seedNamespace(owner, ownSeeds);
  await seedNamespace(foreign, [entry(shape, 99, key)]);
  await seed(entry(shape, 777, "unrelated/raw-object"));
  if (options.malformedRegistry) await seed({ ...marker(owner, new Set()), value: { malformed: true } });
  const initial = ordered([...expected.values()].map(value => copy(value)));
  const gate = { entered: deferred(), released: deferred(), used: false, id: -1 };
  const gatedSet = scenario.startsWith("late-set-") || ["cross-wrapper-barrier-chain", "independent-key-progress", "foreign-namespace-progress"].includes(scenario);
  const gatedDelete = scenario === "late-delete-set" || scenario === "late-clear-set" || scenario === "late-destroy-set" || scenario === "cleanup-failure";
  const hasGate = gatedSet || gatedDelete;
  const gateKey = scenario === "cleanup-failure" ? heldKey : key;
  const failure = new Error(`Injected ${scenario} failure`), events: Event[] = [];
  const started: Promise<unknown>[] = [], pending: Promise<void>[] = [];
  let phase = "work", nextId = 0, failureUsed = false, auxiliaryOutstanding = 0;
  const emit = (event: Omit<Event, "phase">) => { events.push({ ...event, phase }); observe(); };
  const active = new Map<number, number>();
  const coordinator: Array<{ phase: string; event: string; namespaces: number; keys: number; barriers: number; active: number; outstanding: number }> = [];
  const delegates: PersistentObjectCache[] = [];
  const observe = () => {
    const states = (runtime.Wrapper as unknown as {
      mutations?: WeakMap<PersistentObjectCache, Map<string, { pending: Map<string, unknown>; barrier?: unknown; active: number }>>;
    }).mutations;
    let namespaces = 0, keys = 0, barriers = 0, count = 0;
    for (const delegate of delegates) for (const state of states?.get(delegate)?.values() ?? []) {
      namespaces++; keys += state.pending.size; barriers += Number(Boolean(state.barrier)); count += state.active;
    }
    coordinator.push({ phase, event: events.at(-1)?.event ?? "checkpoint", namespaces, keys, barriers,
      active: count, outstanding: actions.filter(action => action.admitted && !action.settled).length + auxiliaryOutstanding });
  };
  const track = <T>(promise: Promise<T>) => { started.push(promise.catch(() => undefined)); return promise; };
  class RecordingDelegate implements PersistentObjectCache {
    async get(logicalKey: string) {
      const id = nextId++; emit({ event: "start", id, kind: "get", key: logicalKey });
      try {
        const request = backend.read(logicalKey), value = thenable(request) ? await request : request;
        emit({ event: "read", id, entry: copy(value) }); return copy(value);
      } finally { emit({ event: "finish", id }); }
    }
    set(value: CachedJsonObject) { return track(this.write("set", value.key, value)); }
    delete(logicalKey: string) {
      if (options.synchronousCleanupThrow && scenario === "cleanup-failure" && logicalKey === scoped(owner, failKey) && !failureUsed) {
        failureUsed = true;
        const id = nextId++; emit({ event: "start", id, kind: "delete", key: logicalKey });
        emit({ event: "failure", id, error: failure.message }); emit({ event: "finish", id }); throw failure;
      }
      return track(this.write("delete", logicalKey));
    }
    async clear() { throw new Error("A namespace wrapper must not clear its whole delegate"); }
    async destroy() { throw new Error("A namespace wrapper must not destroy its whole delegate"); }
    private async write(kind: "set" | "delete", logicalKey: string, value?: CachedJsonObject) {
      const id = nextId++; emit({ event: "start", id, kind, key: logicalKey, ...(value ? { entry: copy(value) } : {}) });
      const selectedGate = !gate.used && hasGate && logicalKey === scoped(owner, gateKey) &&
        (gatedSet ? kind === "set" && value?.cachedAt === 100 : kind === "delete");
      if (selectedGate) { gate.used = true; gate.id = id; }
      const wait = async () => {
        emit({ event: "gate", id }); gate.entered.resolve(); await gate.released.promise; emit({ event: "released", id });
      };
      try {
        if (selectedGate && !options.afterCommit) await wait();
        const selectedFailure = !failureUsed && (
          scenario === "registry-failure" && kind === "set" && logicalKey === registryKey(owner) &&
            Array.isArray(value?.value) && value.value.includes(key) ||
          scenario === "payload-failure" && kind === "set" && logicalKey === scoped(owner, key) ||
          scenario === "cleanup-failure" && kind === "delete" && logicalKey === scoped(owner, failKey)
        );
        if (selectedFailure) { failureUsed = true; throw failure; }
        const request = kind === "set" ? backend.write(value!) : backend.remove(logicalKey);
        if (thenable(request)) await request;
        emit({ event: "commit", id });
        if (selectedGate && options.afterCommit) await wait();
      } catch (error) {
        emit({ event: "failure", id, error: error instanceof Error ? error.message : String(error) }); throw error;
      } finally { emit({ event: "finish", id }); }
    }
  }
  const effectivePolicy = options.disabledPolicy ? "none" : policy;
  class RecordingMemory extends runtime.Memory {
    readonly operations: Array<{ kind: string; key?: string }> = [];
    override get(logicalKey: string) { this.operations.push({ kind: "get", key: logicalKey }); return super.get(logicalKey); }
    override set(value: CachedJsonObject) { this.operations.push({ kind: "set", key: value.key }); super.set(value); }
    override delete(logicalKey: string) { this.operations.push({ kind: "delete", key: logicalKey }); super.delete(logicalKey); }
    override clear() { this.operations.push({ kind: "clear" }); super.clear(); }
    values() {
      return ordered([...(this as unknown as { entries: Map<string, { entry: CachedJsonObject }> }).entries.values()].map(value => copy(value.entry)));
    }
  }
  const memories: RecordingMemory[] = [], wrappers: PersistentObjectCache[] = [], caches: TieredObjectCache[] = [];
  const expectedMemory = Array.from({ length: callers }, () => new Map<string, CachedJsonObject>());
  const expectedErrors = Array.from({ length: callers }, () => 0);
  const makeWrapper = (namespace: string, delegate: PersistentObjectCache, actor: number) => {
    const wrapper = new runtime.Wrapper(namespace, delegate);
    const inspectable = wrapper as unknown as { registry(): Promise<Set<string>> };
    const registry = inspectable.registry.bind(wrapper);
    inspectable.registry = () => {
      emit({ event: "namespace-io", actor, ...(active.has(actor) ? { action: active.get(actor)! } : {}) });
      return registry();
    };
    for (const kind of ["set", "delete", "clear", "destroy"] as const) {
      const method = wrapper[kind].bind(wrapper) as (...args: unknown[]) => Promise<void>;
      (wrapper[kind] as unknown) = (...args: unknown[]) => {
        const action = actions.find(item => item.actor === actor && !item.settled && item.admitted &&
          ![...active.values()].includes(item.id) && item.kind === kind &&
          (kind !== "set" || item.entry?.cachedAt === (args[0] as CachedJsonObject).cachedAt));
        if (action) active.set(actor, action.id);
        return method(...args).finally(() => { if (active.get(actor) === action?.id) active.delete(actor); });
      };
    }
    return wrapper;
  };
  delegates.push(new RecordingDelegate());
  for (let actor = 0; actor < callers; actor++) {
    if (scenario === "split-delegate-control" && actor > 0) delegates.push(new RecordingDelegate());
    const namespace = scenario === "foreign-namespace-progress" && actor > 0 ? foreign : owner;
    const wrapper = makeWrapper(namespace, delegates[scenario === "split-delegate-control" ? actor : 0]!, actor);
    const memory = new RecordingMemory(64, 1_048_576);
    wrappers.push(wrapper); memories.push(memory);
    caches.push(new runtime.Tiered(memory, options.memoryOnly ? false : wrapper, effectivePolicy));
  }
  const apply = (action: Action) => {
    if (!action.admitted) return;
    const registry = registryKey(action.namespace), keys = keysOf(expected.get(registry));
    if (action.kind === "set") {
      if (action.fail === "registry") return;
      keys.add(action.key!); expected.set(registry, marker(action.namespace, keys));
      if (action.fail !== "payload") expected.set(scoped(action.namespace, action.key!), { ...copy(action.entry!), key: scoped(action.namespace, action.key!) });
    } else if (action.kind === "delete") {
      expected.delete(scoped(action.namespace, action.key!)); keys.delete(action.key!);
      expected.set(registry, marker(action.namespace, keys));
    } else {
      for (const logicalKey of keys) {
        if (action.fail === "cleanup" && logicalKey === failKey) {
          if (options.synchronousCleanupThrow) break;
        } else expected.delete(scoped(action.namespace, logicalKey));
      }
      if (!action.fail) expected.delete(registry);
    }
  };
  let cloneCalls = 0, cloneInputBytes = 0;
  const previousClone = globalThis.structuredClone, previousNow = Date.now;
  globalThis.structuredClone = ((value: unknown, cloneOptions?: StructuredSerializeOptions) => {
    const result = copy(value, cloneOptions);
    if (phase === "work") { cloneCalls++; cloneInputBytes += new TextEncoder().encode(JSON.stringify(value)).byteLength; }
    return result;
  }) as typeof structuredClone;
  Date.now = () => clock;
  const submit = (action: Action) => {
    const cache = caches[action.actor]!;
    action.admitted = !options.memoryOnly && (action.kind === "destroy" ||
      cache.metrics().persistentAvailable && (action.kind !== "set" || effectivePolicy !== "none"));
    emit({ event: "admit", action: action.id, actor: action.actor, kind: action.kind, ...(action.key !== undefined ? { key: action.key } : {}) });
    const memory = expectedMemory[action.actor]!;
    if (action.kind === "set" && effectivePolicy !== "none") memory.set(action.key!, copy(action.entry!));
    else if (action.kind === "delete") memory.delete(action.key!);
    else if (action.kind === "clear" || action.kind === "destroy") memory.clear();
    apply(action);
    if (action.admitted && action.fail) expectedErrors[action.actor] = expectedErrors[action.actor]! + 1;
    const request = action.kind === "set" ? cache.set(action.entry!) : action.kind === "delete" ? cache.delete(action.key!)
      : action.kind === "clear" ? cache.clearAll() : cache.destroy();
    const observed = request.then(() => {
      action.outcome = "fulfilled"; action.settled = true; emit({ event: "settle", action: action.id });
    }, reason => {
      action.outcome = reason instanceof Error ? reason.message : String(reason);
      action.originalReason = reason === failure; action.settled = true; emit({ event: "settle", action: action.id });
    });
    pending.push(observed); return observed;
  };
  try {
    let progress = true, conflictingBlocked = true;
    if (hasGate && !options.disabledPolicy && !options.memoryOnly) {
      submit(actions[0]!);
      await bounded(gate.entered.promise, "Held namespace primitive");
      for (const action of actions.slice(1)) {
        const request = submit(action);
        if (scenario === "independent-key-progress" || scenario === "foreign-namespace-progress") await bounded(request, "Independent payload progress");
      }
      await flush();
      progress = scenario !== "independent-key-progress" && scenario !== "foreign-namespace-progress" ||
        actions.slice(1).every(action => action.settled);
      if (!["independent-key-progress", "foreign-namespace-progress"].includes(scenario)) {
        conflictingBlocked = !events.some(event => event.event === "namespace-io" && (event.action ?? 0) > 0) &&
          !(scenario === "late-set-delete" && events.some(event => event.event === "start" &&
            event.kind === "delete" && event.key === scoped(owner, key)));
      }
      emit({ event: "checkpoint", kind: "before-release" }); gate.released.resolve();
    } else {
      for (const action of actions) {
        const request = submit(action);
        if (scenario === "sequential-reuse") await bounded(request, "Sequential namespace operation");
      }
    }
    await bounded(Promise.all(pending), "Logical namespace settlement");
    await bounded(Promise.all(started), "Started primitive settlement");
    await flush(); emit({ event: "quiescent" });
    if (scenario === "split-delegate-control") {
      expected.set(registryKey(owner), marker(owner, new Set([keepKey, otherKey(callers - 1)])));
    }
    const actual = ordered(await backend.snapshot()), wanted = ordered([...expected.values()].map(value => copy(value)));
    const memory = memories.map(value => ({ operations: copy(value.operations), values: value.values() }));
    const metrics = caches.map(cache => cache.metrics());
    const memoryCorrect = memory.every((value, actor) => equal(value.values, ordered([...expectedMemory[actor]!.values()])));
    const metricsCorrect = metrics.every((value, actor) => value.persistentErrors === expectedErrors[actor] &&
      value.persistentAvailable === (!options.memoryOnly && expectedErrors[actor] === 0) &&
      value.writes === actions.filter(action => action.actor === actor && action.kind === "set" && effectivePolicy !== "none").length);
    const outcomesCorrect = actions.every(action => action.outcome === (action.admitted && action.fail && action.kind === "destroy"
      ? failure.message : "fulfilled") && (!(action.admitted && action.fail && action.kind === "destroy") || action.originalReason));
    const workClones = { calls: cloneCalls, inputBytes: cloneInputBytes };
    const resourcesClean = coordinator.at(-1)!.namespaces === 0 && coordinator.at(-1)!.active === 0;
    const resourcesBound = coordinator.every(value => value.active <= value.outstanding && value.keys <= value.active && value.namespaces <= value.active);
    const coldKeys = [...new Set([keepKey, key, ...actions.flatMap(action => action.key === undefined ? [] : [action.key])])].sort();
    const cold = async (expectedStore: Map<string, CachedJsonObject>) => {
      const wrapper = makeWrapper(owner, delegates[0]!, callers + 1);
      const cache = new runtime.Tiered(new runtime.Memory(64, 1_048_576), options.memoryOnly ? false : wrapper, effectivePolicy);
      const returned: Array<CachedJsonObject | null> = [], expectedReturned: Array<CachedJsonObject | null> = [];
      for (const logicalKey of coldKeys) {
        returned.push(await cache.get(logicalKey));
        const value = expectedStore.get(scoped(owner, logicalKey));
        expectedReturned.push(effectivePolicy === "none" || options.memoryOnly || !value ? null : { ...copy(value), key: logicalKey });
      }
      return { keys: coldKeys, returned, expected: expectedReturned, correct: equal(returned, expectedReturned) };
    };
    phase = "cold";
    const beforePurge = await bounded(cold(expected), "Cold namespace reads");
    let purge: { actual: CachedJsonObject[]; expected: CachedJsonObject[]; cold: Awaited<ReturnType<typeof cold>> } | null = null;
    if (scenario === "concurrent-distinct-sets" || scenario === "split-delegate-control") {
      phase = "purge";
      auxiliaryOutstanding++;
      try { await bounded(makeWrapper(owner, delegates[0]!, callers + 2).clear(), "Fresh-wrapper namespace clear"); }
      finally { auxiliaryOutstanding--; observe(); }
      const keys = keysOf(expected.get(registryKey(owner)));
      for (const logicalKey of keys) expected.delete(scoped(owner, logicalKey));
      expected.delete(registryKey(owner));
      phase = "post-purge-cold";
      purge = { actual: ordered(await backend.snapshot()), expected: ordered([...expected.values()].map(value => copy(value))), cold: await cold(expected) };
    }
    const stateCorrect = equal(actual, wanted) && (!purge || equal(purge.actual, purge.expected));
    const coldCorrect = beforePurge.correct && (!purge || purge.cold.correct);
    return {
      scenario, policy, effectivePolicy, shape, callers,
      options: { ...(options.key !== undefined ? { key: options.key } : {}), ...(options.afterCommit ? { afterCommit: true } : {}),
        ...(options.synchronousCleanupThrow ? { synchronousCleanupThrow: true } : {}), ...(options.disabledPolicy ? { disabledPolicy: true } : {}),
        ...(options.memoryOnly ? { memoryOnly: true } : {}), ...(options.malformedRegistry ? { malformedRegistry: true } : {}) },
      correct: stateCorrect && coldCorrect && memoryCorrect && metricsCorrect && outcomesCorrect && progress &&
        conflictingBlocked && resourcesClean && resourcesBound,
      stateCorrect, coldCorrect, memoryCorrect, metricsCorrect, outcomesCorrect, progress, conflictingBlocked, resourcesClean, resourcesBound,
      initial, actual, expected: wanted, beforePurge, purge, actions: copy(actions),
      memory, metrics, workClones, events: copy(events), coordinator: copy(coordinator), gateUsed: gate.used,
      failureUsed, scopedProtection: scenario !== "split-delegate-control",
    };
  } finally {
    gate.released.resolve();
    try { await bounded(Promise.all(pending), "Final logical cleanup"); await bounded(Promise.all(started), "Final primitive cleanup"); }
    finally { globalThis.structuredClone = previousClone; Date.now = previousNow; }
  }
}
