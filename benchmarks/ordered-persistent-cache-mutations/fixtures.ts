import type {
  CachedJsonObject, PersistentObjectCache, TieredObjectCache,
} from "../../src/browser/cache.js";
import { MemoryObjectCache } from "../../src/browser/cache.js";

export const scenarios = [
  "late-set-newer-set", "late-set-delete", "late-set-clear", "late-set-destroy",
  "late-delete-set", "late-clear-set", "late-destroy-set", "cascading-sets",
  "multi-key-clear", "barrier-chain", "unrelated-overlap", "sequential-lifecycle",
  "disabled-policy", "write-failure", "destroy-failure", "memory-only",
] as const;
export type Scenario = typeof scenarios[number];
export type Shape = "head" | "branch";
export type Policy = "content" | "locations";
export type ReleaseOrder = "oldest-ready-first" | "newest-ready-first";
export type CacheClass = typeof TieredObjectCache;
type Kind = "set" | "delete" | "clear" | "destroy";
type Mutation = {
  id: number; kind: Kind; key?: string; entry?: CachedJsonObject; fail: boolean;
  admitted?: boolean; started: boolean; settled: boolean; outcome?: string;
};
const copy = globalThis.structuredClone.bind(globalThis);
const encoder = new TextEncoder();
const equal = (first: unknown, second: unknown) => JSON.stringify(first) === JSON.stringify(second);
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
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
export async function flush() { for (let index = 0; index < 12; index += 1) await Promise.resolve(); }
export function entry(shape: Shape, version: number, key?: string): CachedJsonObject {
  return {
    key: key ?? (shape === "head" ? "notes/HEAD.json" : "notes/branch.json"),
    etag: shape === "head" ? `revision-${version}` : "immutable-content",
    value: shape === "head" ? { revision: version, rootHash: `root-${version}` }
      : { kind: "branch", children: { a: "immutable-child" } },
    cachedAt: version * 100, checkedAt: version * 100, immutable: shape !== "head",
  };
}
export async function digest(value: unknown): Promise<string> {
  const result = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return [...new Uint8Array(result)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
export async function describe(entries: CachedJsonObject[]) {
  return Promise.all([...entries].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .map(async ({ value, ...metadata }) => ({ ...metadata, valueSha256: await digest(value) })));
}

class RecordingMemory extends MemoryObjectCache {
  readonly operations: Array<{ kind: string; key?: string }> = [];
  override get(key: string) { this.operations.push({ kind: "get", key }); return super.get(key); }
  override set(value: CachedJsonObject) { this.operations.push({ kind: "set", key: value.key }); super.set(value); }
  override delete(key: string) { this.operations.push({ kind: "delete", key }); super.delete(key); }
  override clear() { this.operations.push({ kind: "clear" }); super.clear(); }
  values() {
    return [...(this as unknown as {
      entries: Map<string, { entry: CachedJsonObject }>;
    }).entries.values()].map(({ entry }) => copy(entry));
  }
}

class GatedPersistent implements PersistentObjectCache {
  readonly entries = new Map<string, CachedJsonObject>();
  readonly events: Array<{ event: string; id?: number; kind?: string; key?: string }> = [];
  readonly running: Array<{ mutation: Mutation; gate: ReturnType<typeof deferred>; done: ReturnType<typeof deferred>; released: boolean; finished: boolean }> = [];
  reads = 0;
  peakActive = 0;
  observe?: (event: string) => void;
  private arrival = deferred();
  private automatic = false;
  constructor(readonly mutations: Mutation[], private readonly delegate?: PersistentObjectCache) {}
  get changed() { return this.arrival.promise; }
  private signal() { this.arrival.resolve(); this.arrival = deferred(); }
  async seed(value: CachedJsonObject) {
    await this.delegate?.set(value);
    this.entries.set(value.key, copy(value));
  }
  async get(key: string) {
    this.reads += 1;
    return this.delegate ? this.delegate.get(key) : copy(this.entries.get(key) ?? null);
  }
  set(value: CachedJsonObject) { return this.mutate("set", value.key, value); }
  delete(key: string) { return this.mutate("delete", key); }
  clear() { return this.mutate("clear"); }
  destroy() { return this.mutate("destroy"); }
  releaseAll() {
    this.automatic = true;
    for (const action of this.running) { action.released = true; action.gate.resolve(); }
  }
  private async mutate(kind: Kind, key?: string, value?: CachedJsonObject): Promise<void> {
    const mutation = this.mutations.find((operation) => !operation.started &&
      operation.kind === kind && operation.key === key &&
      (kind !== "set" || operation.entry?.checkedAt === value?.checkedAt));
    if (!mutation) throw new Error(`Unexpected adapter ${kind}/${key}`);
    mutation.started = true;
    const action = { mutation, gate: deferred(), done: deferred(), released: this.automatic, finished: false };
    this.running.push(action);
    this.peakActive = Math.max(this.peakActive, this.running.filter((operation) => !operation.finished).length);
    this.events.push({ event: "start", id: mutation.id, kind, ...(key === undefined ? {} : { key }) });
    this.observe?.("start");
    this.signal();
    if (this.automatic) action.gate.resolve();
    await action.gate.promise;
    try {
      if (mutation.fail) throw new Error(`Injected persistent ${kind} failure`);
      if (kind === "set" && value) {
        await this.delegate?.set(value);
        this.entries.set(value.key, copy(value));
      } else if (kind === "delete" && key !== undefined) {
        await this.delegate?.delete(key);
        this.entries.delete(key);
      } else if (kind === "clear" || kind === "destroy") {
        await this.delegate?.[kind]();
        this.entries.clear();
      }
      this.events.push({ event: "commit", id: mutation.id });
    } catch (error) {
      this.events.push({ event: "failure", id: mutation.id });
      throw error;
    } finally {
      action.finished = true;
      this.events.push({ event: "finish", id: mutation.id });
      this.observe?.("finish");
      action.done.resolve();
      this.signal();
    }
  }
}

export async function runTrial(
  Cache: CacheClass, scenario: Scenario, policy: Policy = "content",
  shape: Shape = "head", releaseOrder: ReleaseOrder = "newest-ready-first",
  options: { delegate?: PersistentObjectCache; key?: string } = {},
) {
  const original = entry(shape, 1, options.key), mutations: Mutation[] = [];
  const add = (kind: Kind, version = 1, key = original.key, fail = false) => {
    mutations.push({
      id: mutations.length, kind, ...(kind === "set" || kind === "delete" ? { key } : {}),
      ...(kind === "set" ? { entry: entry(shape, version, key) } : {}), fail,
      started: false, settled: false,
    });
  };
  if (scenario.startsWith("late-set-")) {
    add("set");
    const later = scenario === "late-set-newer-set" ? "set" : scenario.slice("late-set-".length) as Kind;
    add(later, 2);
  } else if (scenario === "late-delete-set" || scenario === "late-clear-set" || scenario === "late-destroy-set") {
    add(scenario.slice(5, -4) as Kind); add("set", 2);
  } else if (scenario === "cascading-sets") {
    add("set"); add("set", 2); add("set", 3);
  } else if (scenario === "multi-key-clear") {
    for (let index = 0; index < 4; index += 1) add("set", 1, `other-${index}/${shape === "head" ? "HEAD" : "branch"}.json`);
    add("clear"); add("set", 2);
  } else if (scenario === "barrier-chain") {
    add("set"); add("clear"); add("set", 2); add("destroy"); add("set", 3);
  } else if (scenario === "unrelated-overlap") {
    add("set");
    for (let index = 0; index < 4; index += 1) add("set", 2, `other-${index}/${shape === "head" ? "HEAD" : "branch"}.json`);
  } else if (scenario === "sequential-lifecycle") {
    add("set"); add("set", 2); add("delete"); add("clear"); add("destroy"); add("set", 3);
  } else if (scenario === "disabled-policy" || scenario === "memory-only") {
    add("set"); add("set", 2); add("delete"); add("clear"); add("destroy");
  } else {
    add(scenario === "write-failure" ? "set" : "destroy", 1, original.key, true);
    add("set", 2);
  }
  const effectivePolicy = scenario === "disabled-policy" ? "none" : policy;
  const persistent = new GatedPersistent(mutations, options.delegate);
  const memory = new RecordingMemory(64, 1048576);
  const cache = new Cache(memory, scenario === "memory-only" ? false : persistent, effectivePolicy);
  const expectedPersistent = new Map<string, CachedJsonObject>();
  const expectedMemory = new Map<string, CachedJsonObject>();
  if (scenario === "late-delete-set" || scenario === "late-clear-set" || scenario === "late-destroy-set") {
    const seed = entry(shape, 0, original.key);
    await persistent.seed(seed); memory.set(seed);
    expectedPersistent.set(seed.key, seed); expectedMemory.set(seed.key, seed);
  }
  memory.operations.length = 0;
  const queueObservations: Array<{ event: string; keys: number; barrier: boolean; outstanding: number }> = [];
  const observe = (event: string) => {
    const state = cache as unknown as {
      pendingMutations?: Map<string, Promise<void>>; persistentBarrier?: Promise<void>;
    };
    queueObservations.push({
      event, keys: state.pendingMutations?.size ?? 0, barrier: Boolean(state.persistentBarrier),
      outstanding: mutations.filter((operation) => operation.admitted && !operation.settled).length,
    });
  };
  persistent.observe = observe;
  const pending: Promise<void>[] = [];
  let cloneCalls = 0, cloneInputBytes = 0;
  const previousClone = globalThis.structuredClone;
  globalThis.structuredClone = ((value: unknown, cloneOptions?: StructuredSerializeOptions) => {
    const result = copy(value, cloneOptions);
    cloneCalls += 1; cloneInputBytes += encoder.encode(JSON.stringify(value)).byteLength;
    return result;
  }) as typeof structuredClone;
  const submit = (operation: Mutation) => {
    operation.admitted = scenario !== "memory-only" && (
      operation.kind === "destroy" || (cache.metrics().persistentAvailable &&
        (operation.kind !== "set" || effectivePolicy !== "none"))
    );
    persistent.events.push({ event: "admit", id: operation.id, kind: operation.kind });
    if (operation.kind === "set" && effectivePolicy !== "none") {
      expectedMemory.set(operation.key!, operation.entry!);
    } else if (operation.kind === "delete") expectedMemory.delete(operation.key!);
    else if (operation.kind === "clear" || operation.kind === "destroy") expectedMemory.clear();
    if (operation.admitted && !operation.fail) {
      if (operation.kind === "set") expectedPersistent.set(operation.key!, operation.entry!);
      else if (operation.kind === "delete") expectedPersistent.delete(operation.key!);
      else expectedPersistent.clear();
    }
    const request = operation.kind === "set" ? cache.set(operation.entry!)
      : operation.kind === "delete" ? cache.delete(operation.key!)
      : operation.kind === "clear" ? cache.clearAll() : cache.destroy();
    pending.push(request.then(() => {
      operation.settled = true; operation.outcome = "fulfilled";
      persistent.events.push({ event: "settle", id: operation.id }); observe("settle");
    }, (error) => {
      operation.settled = true; operation.outcome = String(error);
      persistent.events.push({ event: "settle", id: operation.id }); observe("settle");
    }));
    observe("admit");
  };
  const drain = async () => {
    await flush();
    while (mutations.some((operation) => operation.admitted !== undefined && !operation.settled)) {
      const changed = persistent.changed;
      const ready = persistent.running.filter((operation) => !operation.released && !operation.finished)
        .sort((a, b) => a.mutation.id - b.mutation.id);
      const selected = releaseOrder === "oldest-ready-first" ? ready[0] : ready.at(-1);
      if (selected) {
        selected.released = true; selected.gate.resolve();
        await bounded(selected.done.promise, "Adapter completion");
      } else {
        await flush();
        if (mutations.every((operation) => operation.admitted === undefined || operation.settled)) break;
        if (!persistent.running.some((operation) => !operation.released && !operation.finished)) {
          await bounded(changed, "Adapter arrival");
        }
      }
      await flush();
    }
    await Promise.all(pending);
    await flush();
  };
  try {
    for (const operation of mutations) {
      submit(operation);
      if (scenario === "sequential-lifecycle") await drain();
    }
    await flush();
    const startedAtFinalDrain = persistent.running.length;
    await drain(); observe("quiescent");
    const action = {
      memory: copy(memory.operations), memoryTraceSha256: await digest(memory.operations),
      cloneCalls, cloneInputBytes, metrics: cache.metrics(),
    };
    const actualMemory = await describe(memory.values());
    const expectedMemoryState = await describe([...expectedMemory.values()]);
    const actualPersistent = await describe([...persistent.entries.values()]);
    const expectedPersistentState = await describe([...expectedPersistent.values()]);
    const admitted = mutations.filter((operation) => operation.admitted);
    const failures = admitted.filter((operation) => operation.fail);
    const expectedAvailable = scenario !== "memory-only" && failures.length === 0;
    const expectedReturned = effectivePolicy === "none" || !expectedAvailable
      ? null : expectedPersistent.get(original.key) ?? null;
    const expectedErrors = failures.length;
    const expectedWrites = effectivePolicy === "none" ? 0 : mutations.filter((operation) => operation.kind === "set").length;
    const expectedOutcomes = mutations.every((operation) =>
      operation.outcome === (operation.admitted && operation.fail && operation.kind === "destroy"
        ? "Error: Injected persistent destroy failure" : "fulfilled"));
    const events = persistent.events;
    const ordered = admitted.every((operation) => admitted.filter((previous) =>
      previous.id < operation.id && (previous.key === undefined || operation.key === undefined || previous.key === operation.key))
      .every((previous) => events.findIndex((event) => event.event === "finish" && event.id === previous.id) <
        events.findIndex((event) => event.event === "start" && event.id === operation.id)));
    const resourcesClean = queueObservations.at(-1)!.keys === 0 && !queueObservations.at(-1)!.barrier;
    const resourceBound = queueObservations.every((snapshot) => snapshot.keys <= snapshot.outstanding);
    const overlap = scenario !== "unrelated-overlap" || startedAtFinalDrain === 5;
    const attemptsCorrect = mutations.every((operation) => operation.started === operation.admitted);
    const memoryCorrect = equal(actualMemory, expectedMemoryState);
    const persistentCorrect = equal(actualPersistent, expectedPersistentState);
    const metricsCorrect = action.metrics.writes === expectedWrites &&
      action.metrics.persistentErrors === expectedErrors && action.metrics.persistentAvailable === expectedAvailable;
    const verificationStart = memory.operations.length, verificationClones = cloneCalls;
    cache.clearMemory();
    const returned = await cache.get(original.key);
    const returnedState = returned ? (await describe([returned]))[0]! : null;
    const expectedReturnedState = expectedReturned ? (await describe([expectedReturned]))[0]! : null;
    const returnCorrect = equal(returnedState, expectedReturnedState);
    return {
      scenario, policy, effectivePolicy, shape, releaseOrder, key: original.key,
      correct: memoryCorrect && persistentCorrect && returnCorrect && metricsCorrect &&
        expectedOutcomes && resourcesClean && resourceBound && overlap && attemptsCorrect,
      memoryCorrect, persistentCorrect, returnCorrect, metricsCorrect, expectedOutcomes,
      ordered, resourcesClean, resourceBound, overlap, attemptsCorrect,
      submissions: copy(mutations), events: copy(events),
      actualMemory, expectedMemory: expectedMemoryState,
      actualPersistent, expectedPersistent: expectedPersistentState,
      returned: returnedState, expectedReturned: expectedReturnedState,
      action, startedAtFinalDrain, peakActive: persistent.peakActive, queueObservations,
      adapterCounts: {
        set: persistent.running.filter((operation) => operation.mutation.kind === "set").length,
        delete: persistent.running.filter((operation) => operation.mutation.kind === "delete").length,
        clear: persistent.running.filter((operation) => operation.mutation.kind === "clear").length,
        destroy: persistent.running.filter((operation) => operation.mutation.kind === "destroy").length,
      },
      verification: {
        gets: persistent.reads, memory: copy(memory.operations.slice(verificationStart)),
        cloneCalls: cloneCalls - verificationClones,
      },
    };
  } finally {
    persistent.releaseAll(); globalThis.structuredClone = previousClone;
    await bounded(Promise.all(pending), "Fixture cleanup");
  }
}
