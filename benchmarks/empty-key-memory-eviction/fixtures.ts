import * as currentRuntime from "../../src/browser/cache.js";
import type { CachedJsonObject } from "../../src/browser/cache.js";

export { currentRuntime };
export type Runtime = Pick<typeof currentRuntime, "MemoryObjectCache" | "NamespacedMemoryObjectCache">;
export type Pressure = "entries" | "bytes";
export type Payload = "ascii" | "multibyte";
export type Target = "root" | "one" | "two";
export const scenarios = [
  "empty-oldest-pressure", "empty-oldest-burst", "empty-becomes-oldest",
  "empty-hit-then-pressure", "empty-replacement-then-pressure",
  "shared-namespaces-pressure", "namespace-clear-reuse",
  "oversized-replacement", "ordinary-oldest-pressure", "empty-without-pressure",
  "delete-empty-before-pressure", "clear-reuse", "oversized-new",
  "exact-byte-fit", "same-key-replacement", "namespaced-empty-logical-key",
] as const;
export type Scenario = typeof scenarios[number];
export type Command =
  | { kind: "set"; target: Target; entry: CachedJsonObject }
  | { kind: "get" | "delete"; target: Target; key: string }
  | { kind: "clear"; target: Target };
type Method = "set" | "get" | "delete" | "clear";
export type Event = {
  event: "call" | "return" | "clone"; method: Method;
  key?: string; entry?: CachedJsonObject; returned?: CachedJsonObject | null; inputBytes?: number;
};
export type Snapshot = { entries: CachedJsonObject[]; stats: { entries: number; bytes: number; evictions: number } };
const copy = globalThis.structuredClone.bind(globalThis);
const encoder = new TextEncoder();
export const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
export const prefix = (namespace: string) => `${namespace.length}:${namespace}:`;
export const physicalKey = (target: Target, key: string) => target === "root" ? key : `${prefix(target)}${key}`;
export const inputBytes = (entry: CachedJsonObject) => encoder.encode(JSON.stringify(entry)).byteLength;
export const accountedBytes = (entry: CachedJsonObject) =>
  encoder.encode(JSON.stringify(entry.value)).byteLength + entry.key.length + entry.etag.length + 48;
export function limits(pressure: Pressure, capacity: number) {
  return pressure === "entries" ? { maxEntries: capacity, maxBytes: 16_384 }
    : { maxEntries: 128, maxBytes: capacity * 256 };
}
export function sizedEntry(key: string, bytes = 256, payload: Payload = "ascii", revision = 0): CachedJsonObject {
  const value = { kind: "branch", revision, payload: "" };
  const entry = { key, etag: `v${revision}`, value, cachedAt: revision, checkedAt: revision, immutable: false };
  const remaining = bytes - accountedBytes(entry);
  if (remaining < 0) throw new Error("Entry metadata exceeds its declared size");
  const character = payload === "ascii" ? "x" : "\ud83d\udca1";
  const width = encoder.encode(character).byteLength;
  value.payload = character.repeat(Math.floor(remaining / width)) + "x".repeat(remaining % width);
  if (accountedBytes(entry) !== bytes) throw new Error("Inexact entry fixture");
  return entry;
}
export function recipe(scenario: Scenario, pressure: Pressure, payload: Payload, capacity: number): Command[] {
  const commands: Command[] = [], bound = limits(pressure, capacity);
  let revision = 0;
  const set = (key: string, target: Target = "root", bytes = 256) => {
    const entry = sizedEntry(physicalKey(target, key), bytes, payload, revision++);
    commands.push({ kind: "set", target, entry: { ...entry, key } });
  };
  const get = (key: string, target: Target = "root") => commands.push({ kind: "get", target, key });
  const remove = (key: string) => commands.push({ kind: "delete", target: "root", key });
  const clear = (target: Target = "root") => commands.push({ kind: "clear", target });
  const fill = (count: number, label = "incoming", target: Target = "root") => {
    for (let index = 0; index < count; index++) set(`${label}-${index}/HEAD.json`, target);
  };
  const seed = () => { set(""); fill(capacity - 1, "seed"); };
  switch (scenario) {
    case "empty-oldest-pressure": seed(); set("incoming/HEAD.json"); break;
    case "empty-oldest-burst": set(""); fill(4 * capacity, "burst"); break;
    case "empty-becomes-oldest":
      fill(capacity - 1, "seed"); set("");
      for (let index = 0; index < capacity - 1; index++) get(`seed-${index}/HEAD.json`);
      set("incoming/HEAD.json"); break;
    case "empty-hit-then-pressure": seed(); get(""); fill(capacity); break;
    case "empty-replacement-then-pressure": seed(); set(""); fill(capacity); break;
    case "shared-namespaces-pressure":
      set("");
      for (let index = 0; index < capacity + 2; index++) set(`shared-${index}/HEAD.json`, index % 2 ? "two" : "one");
      break;
    case "namespace-clear-reuse":
      set(""); set("foreign/HEAD.json", "two"); fill(capacity + 1, "clear", "one");
      clear("one"); fill(capacity + 1, "reuse", "two"); break;
    case "oversized-replacement":
      seed(); set("", "root", bound.maxBytes + 1); fill(capacity + 1); break;
    case "ordinary-oldest-pressure": set("0"); fill(capacity + 1); break;
    case "empty-without-pressure": seed(); get(""); break;
    case "delete-empty-before-pressure": seed(); remove(""); fill(capacity + 1); break;
    case "clear-reuse": seed(); clear(); fill(capacity + 1); break;
    case "oversized-new": seed(); set("oversized/HEAD.json", "root", bound.maxBytes + 1); break;
    case "exact-byte-fit": set("", "root", bound.maxBytes); get(""); break;
    case "same-key-replacement": set(""); set(""); set(""); get(""); break;
    case "namespaced-empty-logical-key":
      set("", "one"); set("", "two"); fill(capacity + 1, "encoded", "one"); break;
  }
  return commands;
}

export class LruReference {
  private entries: CachedJsonObject[] = [];
  private evictions = 0;
  constructor(readonly bound: { maxEntries: number; maxBytes: number }) {}
  apply(command: Command) {
    const clones: Event[] = [];
    let returned: CachedJsonObject | null = null;
    if (command.kind === "clear") {
      this.entries = command.target === "root" ? [] : this.entries.filter(entry => !entry.key.startsWith(prefix(command.target)));
    } else {
      const key = physicalKey(command.target, command.kind === "set" ? command.entry.key : command.key);
      const index = this.entries.findIndex(entry => entry.key === key);
      const previous = index < 0 ? undefined : this.entries[index];
      if (command.kind === "get") {
        if (previous) {
          this.entries.splice(index, 1); this.entries.push(previous);
          clones.push({ event: "clone", method: "get", entry: copy(previous), inputBytes: inputBytes(previous) });
          returned = { ...copy(previous), key: command.key };
        }
      } else {
        if (index >= 0) this.entries.splice(index, 1);
        if (command.kind === "set") {
          const entry = { ...command.entry, key };
          if (accountedBytes(entry) <= this.bound.maxBytes) {
            this.entries.push(copy(entry));
            clones.push({ event: "clone", method: "set", entry: copy(entry), inputBytes: inputBytes(entry) });
            while (this.entries.length > this.bound.maxEntries || this.bytes() > this.bound.maxBytes) {
              this.entries.shift(); this.evictions++;
            }
          }
        }
      }
    }
    return { returned, clones, snapshot: this.snapshot() };
  }
  private bytes() { return this.entries.reduce((sum, entry) => sum + accountedBytes(entry), 0); }
  snapshot(): Snapshot {
    return { entries: copy(this.entries), stats: { entries: this.entries.length, bytes: this.bytes(), evictions: this.evictions } };
  }
}
export function snapshot(memory: InstanceType<Runtime["MemoryObjectCache"]>): Snapshot {
  const internal = memory as unknown as { entries: Map<string, { entry: CachedJsonObject; bytes: number }> };
  return { entries: copy([...internal.entries.values()].map(item => item.entry)), stats: memory.stats() };
}
export function runTrial(runtime: Runtime, scenario: Scenario, pressure: Pressure, payload: Payload, capacity: number) {
  const bound = limits(pressure, capacity);
  const root = new runtime.MemoryObjectCache(bound.maxEntries, bound.maxBytes);
  const targets = { root, one: new runtime.NamespacedMemoryObjectCache("one", root), two: new runtime.NamespacedMemoryObjectCache("two", root) };
  const model = new LruReference(bound), stack: Method[] = [];
  let events: Event[] = [];
  const invoke = <T>(method: Method, fields: { key?: string; entry?: CachedJsonObject }, operation: () => T): T => {
    events.push({ event: "call", method, ...copy(fields) }); stack.push(method);
    try {
      const returned = operation();
      events.push({ event: "return", method, returned: method === "get" ? copy(returned as CachedJsonObject | null) : null });
      return returned;
    } finally { stack.pop(); }
  };
  const original = { get: root.get.bind(root), set: root.set.bind(root), delete: root.delete.bind(root), clear: root.clear.bind(root) };
  root.get = key => invoke("get", { key }, () => original.get(key));
  root.set = entry => invoke("set", { entry }, () => original.set(entry));
  root.delete = key => invoke("delete", { key }, () => original.delete(key));
  root.clear = () => invoke("clear", {}, () => original.clear());
  const previousClone = globalThis.structuredClone;
  globalThis.structuredClone = ((value: CachedJsonObject, options?: StructuredSerializeOptions) => {
    const result = previousClone(value, options), method = stack.at(-1);
    if (method !== "set" && method !== "get") throw new Error("Clone outside a memory set/get");
    events.push({ event: "clone", method, entry: copy(value), inputBytes: inputBytes(value) });
    return result;
  }) as typeof structuredClone;
  const phase = (commands: Command[]) => {
    const steps = commands.map(command => {
      events = [];
      const expected = model.apply(command), target = targets[command.target];
      let returned: CachedJsonObject | null = null;
      if (command.kind === "set") target.set(command.entry);
      else if (command.kind === "get") returned = target.get(command.key);
      else if (command.kind === "delete") target.delete(command.key);
      else target.clear();
      const actual = snapshot(root);
      const clones = events.filter(event => event.event === "clone");
      return {
        command, events, actual, expected: expected.snapshot, returned, expectedReturned: expected.returned,
        expectedClones: expected.clones, cloneWorkPass: equal(clones, expected.clones),
        correct: equal(actual, expected.snapshot) && equal(returned, expected.returned) && equal(clones, expected.clones),
        budgetPass: actual.stats.entries <= bound.maxEntries && actual.stats.bytes <= bound.maxBytes,
      };
    });
    const tape = steps.flatMap(step => step.events), clones = tape.filter(event => event.event === "clone");
    return {
      steps, correct: steps.every(step => step.correct), budgetPass: steps.every(step => step.budgetPass),
      cloneWorkPass: steps.every(step => step.cloneWorkPass),
      clones: { calls: clones.length, inputBytes: clones.reduce((sum, event) => sum + event.inputBytes!, 0) },
      rootCalls: tape.filter(event => event.event === "call").length,
      peakEntries: Math.max(0, ...steps.map(step => step.actual.stats.entries)),
      peakBytes: Math.max(0, ...steps.map(step => step.actual.stats.bytes)),
    };
  };
  try {
    const commands = recipe(scenario, pressure, payload, capacity), work = phase(commands);
    const seen = new Set<string>(), probes: Command[] = [];
    for (const command of commands) if (command.kind === "set") {
      const id = JSON.stringify([command.target, command.entry.key]);
      if (!seen.has(id)) { seen.add(id); probes.push({ kind: "get", target: command.target, key: command.entry.key }); }
    }
    const verification = phase(probes);
    return { scenario, pressure, payload, capacity, limits: bound, work, verification, correct: work.correct && verification.correct };
  } finally { globalThis.structuredClone = previousClone; }
}
