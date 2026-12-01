import { decode } from "@toon-format/toon";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../src/core.js";
import {
  CollectionExportError,
  collectionExportFormat,
  encodeToonExport,
} from "../src/collection-export.js";

const maximumBytes = 16 * 1024 * 1024;

describe("collection export formats", () => {
  it.each([
    ["", "ndjson"],
    ["format=ndjson", "ndjson"],
    ["format=toon", "toon"],
    ["unrelated=toon", "ndjson"],
  ])("selects the explicit format for %s", (query, expected) => {
    expect(
      collectionExportFormat(new URLSearchParams(query)),
    ).toBe(expected);
  });

  it.each([
    "format=",
    "format=json",
    "format=TOON",
    "format=%20toon",
    "format=toon&format=toon",
    "format=ndjson&format=toon",
  ])("rejects ambiguous or unsupported formats: %s", (query) => {
    expect(() =>
      collectionExportFormat(new URLSearchParams(query)),
    ).toThrow(CollectionExportError);
    try {
      collectionExportFormat(new URLSearchParams(query));
    } catch (error) {
      expect(error).toMatchObject({
        status: 400,
        code: "invalid_export_format",
      });
    }
  });
});

describe("bounded TOON encoding", () => {
  it("round-trips JSON types, irregular objects, keys and Unicode without mutation", async () => {
    const records: JsonValue[] = [
      {
        id: "one",
        text: "\"quoted\", [brackets]: true\n\r\t\\\u0000",
        unicode: "\u00e9\u4e2d\ud83e\uddf5",
        numberLike: "001",
        booleanLike: "false",
        nullLike: "null",
        empty: "",
        active: false,
        missing: null,
        numbers: [
          0, -1, 0.125, Number.MAX_SAFE_INTEGER,
          Number.MIN_VALUE, 1.25e100,
        ],
        nested: [[], {}, null, true, "true", 1, "1"],
        "a.b": {
          "": "empty key",
          "a,b": "comma",
          "line\nkey": "line break",
        },
      },
      JSON.parse(
        '{"id":"two","__proto__":{"polluted":true},"constructor":"data"}',
      ) as JsonValue,
    ];
    const before = JSON.stringify(records);
    const body = await encodeToonExport(records, maximumBytes);

    expect(decode(body)).toEqual(records);
    expect(JSON.stringify(records)).toBe(before);
    expect(Object.prototype).not.toHaveProperty("polluted");
    expect(body.endsWith("\n")).toBe(true);
  });

  it("round-trips Unicode scalar values and whitespace at string boundaries", async () => {
    let scalars = "";
    for (let point = 0; point <= 0xffff; point += 1) {
      if (point < 0xd800 || point > 0xdfff) {
        scalars += String.fromCodePoint(point);
      }
    }
    scalars += String.fromCodePoint(0x10000, 0x1f9f5, 0x10ffff);
    const records: JsonValue[] = [{ id: "scalars", value: scalars }];
    const whitespace = [
      " ", "\t", "\r", "\n", "\u00a0", "\u1680",
      "\u2000", "\u2028", "\u2029", "\u202f",
      "\u205f", "\u3000", "\ufeff",
    ];
    for (const [index, space] of whitespace.entries()) {
      records.push({
        id: `whitespace-${index}`,
        values: [space, `${space}text`, `text${space}`],
        [space]: "whitespace key",
      });
    }
    const body = await encodeToonExport(records, maximumBytes);
    expect(decode(body)).toEqual(records);
  });

  it("encodes an empty collection as an empty root array", async () => {
    const body = await encodeToonExport([], maximumBytes);
    expect(decode(body)).toEqual([]);
  });

  it("enforces the exact UTF-8 output budget including the final newline", async () => {
    const records = [{ id: "one", text: "\ud83e\uddf5\u00e9" }];
    const body = await encodeToonExport(records, maximumBytes);
    const bytes = new TextEncoder().encode(body).byteLength;

    await expect(
      encodeToonExport(records, bytes),
    ).resolves.toBe(body);
    await expect(
      encodeToonExport(records, bytes - 1),
    ).rejects.toMatchObject({ status: 413, code: "studio_limit" });
    await expect(
      encodeToonExport(records, body.length),
    ).rejects.toMatchObject({ status: 413, code: "studio_limit" });
  });

  it.each(["\ud800", "\udfff", "before\ud800after"])(
    "rejects unpaired surrogates in values and keys without echoing data",
    async (invalid) => {
      for (const record of [
        { id: "private-record", value: invalid },
        { id: "private-record", [invalid]: "private-value" },
      ]) {
        const result = encodeToonExport([record], maximumBytes);
        await expect(result).rejects.toMatchObject({
          status: 422,
          code: "unsupported_export_value",
        });
        await expect(result).rejects.not.toThrow("private");
      }
    },
  );

  it.each([
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    undefined,
    1n,
    new Date("2026-01-01T00:00:00Z"),
  ])("rejects non-JSON values instead of coercing %s", async (value) => {
    await expect(
      encodeToonExport(
        [{ id: "one", value }] as unknown as JsonValue[],
        maximumBytes,
      ),
    ).rejects.toMatchObject({
      status: 422,
      code: "unsupported_export_value",
    });
  });

  it("permits depth 64 and rejects depth 65 measured from the export array", async () => {
    let value: JsonValue = "leaf";
    for (let depth = 0; depth < 62; depth += 1) {
      value = { child: value };
    }
    const records = [{ id: "deep", value }];
    const body = await encodeToonExport(records, maximumBytes);
    expect(decode(body)).toEqual(records);

    await expect(
      encodeToonExport(
        [{ id: "deep", value: { child: value } }],
        maximumBytes,
      ),
    ).rejects.toMatchObject({ status: 413, code: "studio_limit" });
  });

  it("enforces 250000 values for wide inputs and across nested siblings", async () => {
    const values: JsonValue[] = Array<number>(249_998).fill(0);
    const body = await encodeToonExport([values], maximumBytes);
    const decoded = decode(body) as JsonValue[][];
    expect(decoded[0]).toHaveLength(values.length);

    await expect(
      encodeToonExport([values, null], maximumBytes),
    ).rejects.toMatchObject({ status: 413, code: "studio_limit" });
    await expect(
      encodeToonExport([[...values, 0]], maximumBytes),
    ).rejects.toMatchObject({ status: 413, code: "studio_limit" });
    await expect(
      encodeToonExport(
        [{
          ...Object.fromEntries(
            values.map((value, index) => [String(index), value]),
          ),
          extra: 0,
        }],
        maximumBytes,
      ),
    ).rejects.toMatchObject({ status: 413, code: "studio_limit" });
  });

  it("round-trips deterministic heterogeneous JSON fixtures", async () => {
    let seed = 0x746f6f6e;
    const next = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed;
    };
    const strings = [
      "", "null", "true", "1e10", "a,b", "a:b", "a.b",
      "\n\t\r\\\"", "\u00e9\ud83e\uddf5", "__proto__",
    ];
    function value(depth: number): JsonValue {
      const choice = next() % (depth === 0 ? 5 : 8);
      if (choice === 0) return null;
      if (choice === 1) return (next() & 1) === 1;
      if (choice === 2) return (next() - 0x80000000) / 8;
      if (choice < 5) return strings[next() % strings.length]!;
      if (choice === 5) {
        return Array.from(
          { length: next() % 5 },
          () => value(depth - 1),
        );
      }
      return Object.fromEntries(
        Array.from(
          { length: next() % 5 },
          () => [
            strings[next() % strings.length]!,
            value(depth - 1),
          ],
        ),
      );
    }
    const records = Array.from({ length: 200 }, (_, index) => ({
      id: `record-${index}`,
      value: value(4),
    }));
    const body = await encodeToonExport(records, maximumBytes);
    expect(decode(body)).toEqual(records);
  });
});
