import { canonical, CONTROL_PREFIX, type Arm } from "./scenario.js";

export async function settleAll<T>(tasks: Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(tasks);
  const failure = outcomes.find((outcome) => outcome.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
  return outcomes.map((outcome) => (outcome as PromiseFulfilledResult<T>).value);
}

export function paired<T>(operation: (arm: Arm) => Promise<T>): Promise<T[]> {
  return settleAll((["A", "B"] as const).map((arm) => Promise.resolve().then(() => operation(arm))));
}

export function callersDrained(
  callers: Array<{ region: string; records?: Array<{ kind: string; pending?: Record<string, number> }> }>,
  regions: string[],
): boolean {
  return callers.length === regions.length && regions.every((region) => {
    const matches = callers.filter((caller) => caller.region === region);
    const markers = matches[0]?.records?.filter((record) => record.kind === "caller-drained");
    return matches.length === 1 && markers?.length === 1 &&
      ["requests", "calls", "putBytes"].every((key) => markers[0]!.pending?.[key] === 0);
  });
}

type ReadFailure = { status?: number; name?: string; classification?: string };
export async function pairedRead<T>(
  operation: (arm: Arm) => Promise<T>,
  pending: (attempt: number, failures: ReadFailure[]) => Promise<void>,
  pause: (milliseconds: number) => Promise<unknown>,
): Promise<T[]> {
  for (let attempt = 1; ; attempt += 1) {
    const outcomes = await Promise.allSettled(
      (["A", "B"] as const).map((arm) => Promise.resolve().then(() => operation(arm))),
    );
    const failures = outcomes.filter((outcome) => outcome.status === "rejected")
      .map((outcome) => (outcome as PromiseRejectedResult).reason as ReadFailure);
    if (!failures.length) return outcomes.map((outcome) => (outcome as PromiseFulfilledResult<T>).value);
    const retryable = failures.every((failure) =>
      [429, 502, 503, 504].includes(failure.status ?? 0) ||
      (failure.status === 500 && failure.classification === "storage") ||
      (failure.status === undefined && ["TypeError", "TimeoutError", "AbortError"].includes(failure.name ?? "")));
    if (!retryable || attempt === 3) throw failures[0];
    await pending(attempt, failures);
    await pause(attempt * 500);
  }
}

type RecordValue = { key: string; value: unknown };
type Page = { objects: Array<{ key: string }>; truncated: boolean; cursor?: string };
type Batch = { values: RecordValue[] };
type Read = (arm: Arm, route: string, value?: unknown) => Promise<Page | Batch>;

export async function collectMirrored(
  read: Read,
  captured: Record<Arm, Map<string, unknown>>,
  append: (arm: Arm, records: RecordValue[]) => Promise<void>,
  prefix = CONTROL_PREFIX,
  recover: typeof paired = paired,
) {
  const cursors: Partial<Record<Arm, string>> = {};
  const finished = { A: false, B: false };
  const keys = new Set<string>();
  const scope = prefix === CONTROL_PREFIX ? "" : "scope=shakedown";
  do {
    const pages = await recover((arm) => read(arm,
      `/p7/results?${[scope, cursors[arm] ? `cursor=${encodeURIComponent(cursors[arm]!)}` : ""].filter(Boolean).join("&")}`,
    ) as Promise<Page>);
    for (const [index, arm] of (["A", "B"] as const).entries()) {
      const page = pages[index]!;
      if (!Array.isArray(page.objects) || typeof page.truncated !== "boolean" ||
          (page.truncated && (!page.cursor || page.cursor === cursors[arm]))) {
        throw new Error("Invalid or non-advancing collection page");
      }
      for (const object of page.objects) {
        if (typeof object.key !== "string" || !object.key.startsWith(prefix)) throw new Error("Foreign collection key");
        const suffix = object.key.slice(prefix.length);
        if (/^(frames|done|fatal|claims|intents|drained|qualification)\//.test(suffix)) keys.add(object.key);
      }
      if (!finished[arm]) {
        if (page.truncated) cursors[arm] = page.cursor!;
        else finished[arm] = true;
      }
    }
  } while (!finished.A || !finished.B);
  const missing = [...keys].sort().filter((key) => !captured.A.has(key) || !captured.B.has(key));
  for (let offset = 0; offset < missing.length; offset += 32) {
    const selected = missing.slice(offset, offset + 32);
    const batches = await recover((arm) => read(arm, "/p7/results", { keys: selected }) as Promise<Batch>);
    for (const [index, arm] of (["A", "B"] as const).entries()) {
      const records = batches[index]!.values;
      if (!Array.isArray(records) || records.length !== selected.length ||
          new Set(records.map((record) => record.key)).size !== selected.length ||
          records.some((record) => !selected.includes(record.key))) throw new Error("Invalid collection batch");
      const added: RecordValue[] = [];
      for (const record of records) {
        if (record.value === null) continue;
        if (captured[arm].has(record.key)) {
          if (canonical(captured[arm].get(record.key)) !== canonical(record.value)) {
            throw new Error("An immutable control record changed");
          }
        } else added.push(record);
      }
      await append(arm, added);
      for (const record of added) captured[arm].set(record.key, record.value);
    }
  }
  const unmatched = [...new Set([...captured.A.keys(), ...captured.B.keys()])]
    .filter((key) => !captured.A.has(key) || !captured.B.has(key));
  for (const [key, value] of captured.A) {
    if (captured.B.has(key) && canonical(value) !== canonical(captured.B.get(key))) {
      throw new Error("Mirrored control records differ");
    }
  }
  return { observed: keys.size, unmatched };
}
