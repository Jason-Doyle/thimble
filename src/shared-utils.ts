import type { JsonDocument, JsonValue } from "./core.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function stableStringify(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TypeError("Unsupported JSON value");
    }
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new TypeError("Unsupported JSON value");
    }
    return serialized;
  }

  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new TypeError("Unsupported JSON value");
      }
      items.push(stableStringify(value[index]!));
    }
    return `[${items.join(",")}]`;
  }

  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));

  return `{${entries
    .map(
      ([key, item]) =>
        `${JSON.stringify(key)}:${stableStringify(item as JsonValue)}`,
    )
    .join(",")}}`;
}

export function encodeJson(value: JsonValue): Uint8Array {
  return encoder.encode(stableStringify(value));
}

export function decodeJson<T>(bytes: Uint8Array): T {
  return JSON.parse(decoder.decode(bytes)) as T;
}

export function assertUserDocument(document: JsonDocument): void {
  if (
    typeof document !== "object" ||
    document === null ||
    Array.isArray(document) ||
    !Object.hasOwn(document, "id") ||
    typeof document.id !== "string"
  ) {
    throw new Error("Document must be a JSON object with an own string id");
  }
  if ("__thimbleTombstone" in document) {
    throw new Error('Document field "__thimbleTombstone" is reserved');
  }
  assertJsonValueRepresentation(document);
}

export function assertJsonValueRepresentation(value: unknown, label = "Document"): void {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "number" && !Number.isFinite(item)) {
      throw new Error(`${label} contains a non-finite number`);
    }
    if (typeof item === "object" && item !== null && !seen.has(item)) {
      seen.add(item);
      if (Array.isArray(item)) {
        for (let index = 0; index < item.length; index += 1) {
          if (!Object.hasOwn(item, index)) {
            throw new Error(`${label} contains a sparse array`);
          }
          const child = item[index];
          if (child === undefined) {
            throw new Error(`${label} contains an undefined array value`);
          }
          pending.push(child);
        }
      } else {
        for (const child of Object.values(item)) pending.push(child);
      }
    }
  }
}

export function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

export function encodeScopeHeader(scopeId: string): string {
  if (
    scopeId.startsWith("utf8:") ||
    /[^\t\x20-\x7e\x80-\xff]|^[\t ]|[\t ]$/.test(scopeId)
  ) {
    return `utf8:${encodeURIComponent(scopeId)}`;
  }
  return scopeId;
}

export function decodeScopeHeader(value: string): string {
  return value.startsWith("utf8:") ? decodeURIComponent(value.slice(5)) : value;
}

export function validateName(value: string, label: string): string {
  if (
    value === "." ||
    value === ".." ||
    value.length > 128 ||
    !/^[A-Za-z0-9._-]+$/.test(value)
  ) {
    throw new Error(
      `${label} must be 1-128 letters, numbers, ".", "_" or "-", and cannot be "." or ".."`,
    );
  }
  return value;
}

export function isPreconditionFailure(error: unknown): boolean {
  return (
    error instanceof Error && error.name === "PreconditionFailedError"
  );
}

export function createDictionary<T>(
  source?: Record<string, T>,
): Record<string, T> {
  return Object.assign(
    Object.create(null) as Record<string, T>,
    source,
  );
}

export function ownValue<T>(
  dictionary: Record<string, T>,
  key: string,
): T | undefined {
  return Object.hasOwn(dictionary, key)
    ? dictionary[key]
    : undefined;
}

export type AsyncOperationLimiter = <T>(
  operation: () => Promise<T>,
) => Promise<T>;

export function createAsyncOperationLimiter(
  maximumConcurrency: number,
): AsyncOperationLimiter {
  if (
    !Number.isInteger(maximumConcurrency) ||
    maximumConcurrency < 1
  ) {
    throw new Error(
      "Maximum concurrency must be a positive integer",
    );
  }

  let active = 0;
  const waiting: Array<() => void> = [];

  const acquire = async () => {
    if (active < maximumConcurrency) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
  };

  const release = () => {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      active -= 1;
    }
  };

  return async <T>(
    operation: () => Promise<T>,
  ): Promise<T> => {
    await acquire();
    try {
      return await operation();
    } finally {
      release();
    }
  };
}
