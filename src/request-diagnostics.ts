import type {
  ObjectStore,
  StoredObject,
} from "./core.js";
import { isPreconditionFailure } from "./shared-utils.js";

type DiagnosticMethod =
  | "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"
  | "OPTIONS" | "CONNECT" | "TRACE" | "_OTHER";
type DiagnosticRoute =
  | "health" | "auth" | "config" | "objects" | "read-bundles"
  | "mutation-batches" | "collections" | "studio" | "maintenance" | "other";
type DiagnosticError =
  | "none" | "authentication" | "authorization" | "not-found"
  | "conflict" | "limit" | "client" | "storage" | "internal";
type Operation = "get" | "put" | "delete" | "list";
type StoreDomain = "data" | "auth";
type Phase =
  | "stateLoad" | "objectPreparation" | "immutableUpload"
  | "headPublication" | "responsePreparation";

export type RequestOperationDiagnostics = Readonly<{
  count: number;
  bytes: number;
  durationMs: number;
  errors: number;
}>;

export type RequestStoreDiagnostics = Readonly<{
  get: RequestOperationDiagnostics;
  put: RequestOperationDiagnostics;
  delete: RequestOperationDiagnostics;
  list: RequestOperationDiagnostics;
  preconditionFailures: number;
  inFlight: number;
}>;

export type RequestPhaseDiagnostics = Readonly<{
  count: number;
  durationMs: number;
  inFlight: number;
}>;

export type AuthorityRequestDiagnostics = Readonly<{
  schemaVersion: 1;
  method: DiagnosticMethod;
  route: DiagnosticRoute;
  status: number;
  errorCategory: DiagnosticError;
  durationMs: number;
  stores: Readonly<Record<StoreDomain, RequestStoreDiagnostics>>;
  phases: Readonly<Record<Phase, RequestPhaseDiagnostics>>;
  commit: Readonly<{
    casAttempts: number;
    casConflicts: number;
    casRetries: number;
  }>;
}>;

export type RequestDiagnosticsHandler = (
  diagnostics: AuthorityRequestDiagnostics,
) => void | Promise<void>;

export type RequestDiagnosticsExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
};

export interface RequestPhaseObserver {
  startPreparation(): () => void;
  startStateLoad(): () => void;
  recordCasRetry(): void;
}

const DIAGNOSTIC_KEEPALIVE_MS = 1_000;

function operationMetric() {
  return { count: 0, bytes: 0, durationMs: 0, errors: 0 };
}

function storeMetrics() {
  return {
    get: operationMetric(),
    put: operationMetric(),
    delete: operationMetric(),
    list: operationMetric(),
    preconditionFailures: 0,
    inFlight: 0,
  };
}

function phaseMetric() {
  return { count: 0, durationMs: 0, inFlight: 0, startedAt: 0 };
}

export class RequestDiagnosticsRecorder implements RequestPhaseObserver {
  private readonly startedAt: number;
  private readonly method: DiagnosticMethod;
  private readonly route: DiagnosticRoute;
  private readonly stores = { data: storeMetrics(), auth: storeMetrics() };
  private readonly phases = {
    stateLoad: phaseMetric(),
    objectPreparation: phaseMetric(),
    immutableUpload: phaseMetric(),
    headPublication: phaseMetric(),
    responsePreparation: phaseMetric(),
  };
  private casAttempts = 0;
  private casConflicts = 0;
  private casRetries = 0;
  private finished = false;

  constructor(
    method: string | undefined,
    target: string,
    private readonly sink: RequestDiagnosticsHandler,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.startedAt = now();
    this.method = diagnosticMethod(method);
    this.route = diagnosticRoute(target);
  }

  recordCasRetry(): void {
    this.casRetries += 1;
  }

  observeStore(store: ObjectStore, domain: StoreDomain): ObjectStore {
    const metrics = this.stores[domain];
    const run = async <T>(
      operation: Operation,
      bytes: number,
      action: () => Promise<T>,
      phase?: Phase,
      resultBytes?: (result: T) => number,
    ): Promise<T> => {
      const metric = metrics[operation];
      const startedAt = this.now();
      const endPhase = phase ? this.startPhase(phase) : undefined;
      metric.count += 1;
      metric.bytes += bytes;
      metrics.inFlight += 1;
      if (phase === "headPublication") this.casAttempts += 1;
      try {
        const result = await action();
        metric.bytes += resultBytes?.(result) ?? 0;
        return result;
      } catch (error) {
        metric.errors += 1;
        if (isPreconditionFailure(error)) {
          metrics.preconditionFailures += 1;
          if (phase === "headPublication") this.casConflicts += 1;
        }
        throw error;
      } finally {
        metric.durationMs += Math.max(0, this.now() - startedAt);
        metrics.inFlight -= 1;
        endPhase?.();
      }
    };
    return {
      get: (key) => run(
        "get", 0, () => store.get(key),
        domain === "data" ? "stateLoad" : undefined,
        (object: StoredObject | null) => object?.bytes.byteLength ?? 0,
      ),
      put: (key, bytes, conditions) => {
        const phase = domain !== "data" ? undefined
          : key.endsWith("/HEAD.json") &&
              (conditions?.ifMatch !== undefined || conditions?.ifNoneMatch === true)
            ? "headPublication"
            : conditions?.ifNoneMatch === true ? "immutableUpload" : undefined;
        return run("put", bytes.byteLength, () => store.put(key, bytes, conditions), phase);
      },
      delete: (key) => run("delete", 0, () => store.delete(key)),
      list: (prefix) => run(
        "list", 0, () => store.list(prefix),
        domain === "data" ? "stateLoad" : undefined,
        (keys) => {
          const encoder = new TextEncoder();
          return keys.reduce((total, key) => total + encoder.encode(key).byteLength, 0);
        },
      ),
    };
  }

  startPreparation(): () => void {
    return this.startPhase("objectPreparation");
  }

  startStateLoad(): () => void {
    return this.startPhase("stateLoad");
  }

  prepareResponse<T>(prepare: () => T): T {
    const end = this.startPhase("responsePreparation");
    try {
      return prepare();
    } finally {
      end();
    }
  }

  finish(
    status: number,
    context?: RequestDiagnosticsExecutionContext,
  ): AuthorityRequestDiagnostics | undefined {
    if (this.finished) return;
    this.finished = true;
    const endedAt = this.now();
    const stores = Object.freeze({
      data: snapshotStore(this.stores.data),
      auth: snapshotStore(this.stores.auth),
    });
    const phases = Object.freeze(Object.fromEntries(
      Object.entries(this.phases).map(([name, phase]) => [
        name,
        Object.freeze({
          count: phase.count,
          durationMs: phase.durationMs + (
            phase.inFlight > 0 ? Math.max(0, endedAt - phase.startedAt) : 0
          ),
          inFlight: phase.inFlight,
        }),
      ]),
    )) as AuthorityRequestDiagnostics["phases"];
    const event: AuthorityRequestDiagnostics = Object.freeze({
      schemaVersion: 1,
      method: this.method,
      route: this.route,
      status,
      errorCategory: diagnosticError(status, stores, this.casConflicts),
      durationMs: Math.max(0, endedAt - this.startedAt),
      stores,
      phases,
      commit: Object.freeze({
        casAttempts: this.casAttempts,
        casConflicts: this.casConflicts,
        casRetries: this.casRetries,
      }),
    });
    const sink = this.sink;
    const delivery = Promise.resolve().then(() => sink(event)).then(
      () => undefined,
      () => undefined,
    );
    if (context) {
      let complete!: () => void;
      const keepalive = new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let completed = false;
        complete = () => {
          if (completed) return;
          completed = true;
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        try {
          timer = setTimeout(complete, DIAGNOSTIC_KEEPALIVE_MS);
        } catch {
          complete();
        }
        void delivery.then(complete);
      });
      try {
        context.waitUntil(keepalive);
      } catch {
        complete();
      }
    }
    return event;
  }

  private startPhase(name: Phase): () => void {
    const phase = this.phases[name];
    phase.count += 1;
    if (phase.inFlight++ === 0) phase.startedAt = this.now();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--phase.inFlight === 0) {
        phase.durationMs += Math.max(0, this.now() - phase.startedAt);
      }
    };
  }
}

function snapshotStore(metrics: ReturnType<typeof storeMetrics>): RequestStoreDiagnostics {
  return Object.freeze({
    get: Object.freeze({ ...metrics.get }),
    put: Object.freeze({ ...metrics.put }),
    delete: Object.freeze({ ...metrics.delete }),
    list: Object.freeze({ ...metrics.list }),
    preconditionFailures: metrics.preconditionFailures,
    inFlight: metrics.inFlight,
  });
}

function diagnosticMethod(method: string | undefined): DiagnosticMethod {
  switch (method) {
    case "GET": case "HEAD": case "POST": case "PUT": case "PATCH":
    case "DELETE": case "OPTIONS": case "CONNECT": case "TRACE":
      return method;
    default: return "_OTHER";
  }
}

function diagnosticRoute(target: string): DiagnosticRoute {
  let pathname: string;
  try {
    pathname = new URL(target, "http://authority.invalid").pathname;
  } catch {
    return "other";
  }
  if (pathname === "/healthz" || pathname === "/readyz") return "health";
  for (const route of [
    "auth", "config", "objects", "read-bundles", "mutation-batches",
    "collections", "studio", "maintenance",
  ] as const) {
    const prefix = `/api/${route}`;
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return route;
  }
  return "other";
}

function diagnosticError(
  status: number,
  stores: AuthorityRequestDiagnostics["stores"],
  conflicts: number,
): DiagnosticError {
  if (status < 400) return "none";
  if (status === 401) return "authentication";
  if (status === 403) return "authorization";
  if (status === 404) return "not-found";
  if (status === 409 || status === 412) return "conflict";
  if (status === 413 || status === 429) return "limit";
  if (status < 500) return "client";
  for (const metrics of Object.values(stores)) {
    const errors = metrics.get.errors + metrics.put.errors +
      metrics.delete.errors + metrics.list.errors;
    if (errors > metrics.preconditionFailures) return "storage";
  }
  return conflicts > 0 ? "conflict" : "internal";
}
