import type { JsonValue } from "./core.js";

export type CollectionExportFormat = "ndjson" | "toon";

export const TOON_EXPORT_MAX_DEPTH = 64;
export const TOON_EXPORT_MAX_NODES = 250_000;

export class CollectionExportError extends Error {
  constructor(
    readonly status: 400 | 413 | 422,
    readonly code:
      | "invalid_export_format"
      | "studio_limit"
      | "unsupported_export_value",
    message: string,
  ) {
    super(message);
    this.name = "CollectionExportError";
  }
}

export function collectionExportFormat(
  parameters: URLSearchParams,
): CollectionExportFormat {
  const formats = parameters.getAll("format");
  if (formats.length === 0) {
    return "ndjson";
  }
  const format = formats[0];
  if (
    formats.length === 1 &&
    (format === "ndjson" || format === "toon")
  ) {
    return format;
  }
  throw new CollectionExportError(
    400,
    "invalid_export_format",
    "Specify format=ndjson or format=toon exactly once",
  );
}

export async function encodeToonExport(
  documents: JsonValue[],
  maximumBytes: number,
): Promise<string> {
  validateToonValues(documents);
  const { encodeLines } = await import("@toon-format/toon");
  const encoder = new TextEncoder();
  const lines: string[] = [];
  let bytes = 0;
  for (const line of encodeLines(documents)) {
    bytes += encoder.encode(line).byteLength + 1;
    if (bytes > maximumBytes) {
      throw new CollectionExportError(
        413,
        "studio_limit",
        `TOON export exceeds the maximum of ${maximumBytes} UTF-8 bytes`,
      );
    }
    lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}

function validateToonValues(documents: JsonValue[]): void {
  let nodes = 0;

  function visit(value: JsonValue, depth: number): void {
    nodes += 1;
    if (depth > TOON_EXPORT_MAX_DEPTH) {
      throw new CollectionExportError(
        413,
        "studio_limit",
        `TOON export exceeds the maximum depth of ${TOON_EXPORT_MAX_DEPTH}`,
      );
    }
    requireNodeBudget(0);
    if (value === null || typeof value === "boolean") {
      return;
    }
    if (typeof value === "string") {
      requireWellFormedString(value);
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        unsupportedValue();
      }
      return;
    }
    if (typeof value !== "object") {
      unsupportedValue();
    }
    if (Array.isArray(value)) {
      requireNodeBudget(value.length);
      for (const child of value) {
        visit(child, depth + 1);
      }
      return;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      unsupportedValue();
    }
    const keys = Object.keys(value);
    requireNodeBudget(keys.length);
    for (const key of keys) {
      requireWellFormedString(key);
      visit(value[key]!, depth + 1);
    }
  }

  function requireNodeBudget(children: number): void {
    if (nodes + children > TOON_EXPORT_MAX_NODES) {
      throw new CollectionExportError(
        413,
        "studio_limit",
        `TOON export exceeds the maximum of ${TOON_EXPORT_MAX_NODES} JSON values`,
      );
    }
  }

  visit(documents, 0);
}

function requireWellFormedString(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        unsupportedValue();
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      unsupportedValue();
    }
  }
}

function unsupportedValue(): never {
  throw new CollectionExportError(
    422,
    "unsupported_export_value",
    "TOON export requires JSON values with well-formed Unicode strings; use NDJSON for unpaired surrogates",
  );
}
