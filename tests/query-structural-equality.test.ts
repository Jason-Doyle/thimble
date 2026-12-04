import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import { allSpecs, dataFor, json, runCase } from "../benchmarks/structural-query-equality/fixtures.js";
import { verifyObservation } from "../benchmarks/structural-query-equality/verify.mjs";

describe("structural JSON query equality", () => {
  it.each(allSpecs().filter((spec) => spec.permutation === 0))(
    "$profile/$path",
    async (spec) => {
      const observed = await runCase(api, spec);
      expect(verifyObservation(observed, "candidate")).toBe(true);
    },
    30_000,
  );

  it.each([
    { name: "empty objects", actual: {}, expected: {}, equal: true },
    { name: "empty arrays", actual: [], expected: [], equal: true },
    { name: "object versus array", actual: {}, expected: [], equal: false },
    { name: "array length", actual: [1], expected: [1, 2], equal: false },
    { name: "array order", actual: [1, 2], expected: [2, 1], equal: false },
    { name: "null versus object", actual: null, expected: {}, equal: false },
    { name: "boolean versus number", actual: true, expected: 1, equal: false },
    { name: "signed zero", actual: -0, expected: 0, equal: true },
    { name: "exact Unicode string values", actual: "\u00e9", expected: "e\u0301", equal: false },
    { name: "distinct Unicode member names", actual: { "\u00e9": 1 }, expected: { "e\u0301": 1 }, equal: false },
    { name: "omitted undefined object member", actual: { present: 1, optional: undefined }, expected: { present: 1 }, equal: true },
    { name: "null-prototype member sets", actual: Object.assign(Object.create(null), { beta: [2], alpha: 1 }), expected: { alpha: 1, beta: [2] }, equal: true },
  ])("preserves $name", ({ actual, expected, equal }) => {
    const result = api.evaluateThimbleQuery([{ id: "record", payload: actual }], {
      version: 1, where: { field: "payload", operator: "eq", value: expected as api.JsonValue },
    });
    expect(result.documents).toHaveLength(equal ? 1 : 0);
  });

  it("uses structural equality through the typed collection fallback", async () => {
    const { documents, operand } = dataFor({ profile: "latin-collision", path: "evaluator", permutation: 0 });
    const client: api.CollectionClient = {
      async get(_collection, id) { return structuredClone(documents.find((document) => document.id === id) ?? null); },
      async scan() { return structuredClone(documents); },
      async write() { throw new Error("Unexpected write"); },
      async delete() { throw new Error("Unexpected delete"); },
      async restore() { throw new Error("Unexpected restore"); },
    };
    const collection = new api.ThimbleCollection(client, api.defineCollection<typeof documents[number]>("notes"));
    const before = json(documents);
    const result = await collection.where((note) => note.payload.eq(operand)).get();
    expect(result.documents.map((document) => document.id)).toEqual(["match"]);
    expect(documents).toEqual(before);
  });

  it.each([
    { name: "numbers", first: 1, second: 2 },
    { name: "strings", first: "first", second: "second" },
    { name: "object ordering", first: { beta: "same", alpha: 1 }, second: { alpha: 2, beta: "same" } },
  ])("preserves existing $name ordering", ({ first, second }) => {
    const result = api.evaluateThimbleQuery([{ id: "two", payload: second }, { id: "one", payload: first }], {
      version: 1, orderBy: [{ field: "payload", direction: "asc" }],
    });
    expect(result.documents.map((document) => document.id)).toEqual(["one", "two"]);
  });
});
