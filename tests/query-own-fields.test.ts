import { describe, expect, it } from "vitest";
import * as api from "../src/index.js";
import {
  allSpecs,
  canonical,
  projectionFields,
  projectionRecipes,
  queryFields,
  queryRecipes,
  runCase,
} from "../benchmarks/own-field-query-projections/fixtures.js";
import type { JsonDocument } from "../src/index.js";

const specs = allSpecs();
describe("own-field query and projection contracts", () => {
  for (const family of ["query", "projection"] as const) {
    for (const recipe of family === "query" ? queryRecipes : projectionRecipes) {
      for (const field of family === "query" ? queryFields : projectionFields) {
        it(`${family}/${recipe}/${field} across all declared inputs`, async () => {
          for (const spec of specs.filter((item) => item.family === family && item.recipe === recipe && item.field === field)) {
            const observation = await runCase(api, spec);
            expect(observation.correct, JSON.stringify(observation)).toBe(true);
          }
        });
      }
    }
  }

  it.each([null, false, 0, "", [], { nested: ["kept"] }])(
    "retains an owned shadowing value %j without changing equality",
    (value) => {
      const document = JSON.parse(JSON.stringify({ id: "own", toString: value })) as JsonDocument;
      const result = api.evaluateThimbleQuery([document, { id: "missing" }], {
        version: 1, where: { field: "toString", operator: "eq", value },
      });
      expect(result.documents.map((item) => item.id)).toEqual(["own"]);
    },
  );

  it("supports owned fields on null-prototype records", () => {
    const document = Object.assign(Object.create(null), { id: "own", toString: { kept: true } }) as JsonDocument;
    expect(api.evaluateThimbleQuery([document, { id: "missing" }], {
      version: 1, where: { field: "toString", operator: "eq", value: { kept: true } },
    }).documents).toEqual([document]);
  });

  it("keeps literal JSON __proto__ values queryable without changing prototypes", () => {
    const document = JSON.parse('{"id":"own","__proto__":{"kept":true}}') as JsonDocument;
    const before = Object.getPrototypeOf(document);
    expect(api.evaluateThimbleQuery([document, { id: "missing" }], {
      version: 1, where: { field: "__proto__", operator: "eq", value: { kept: true } },
    }).documents).toEqual([document]);
    expect(Object.getPrototypeOf(document)).toBe(before);
    expect(Object.hasOwn(Object.prototype, "kept")).toBe(false);
  });

  it.each(["__proto__", "prototype", "constructor"])(
    "continues rejecting reserved projection/index field %s",
    (field) => {
      expect(() => api.validateProjectionFields([field])).toThrow();
      expect(() => api.defineIndex<JsonDocument>("by-field", [field])).toThrow();
      expect(() => api.defineIndex<JsonDocument>("by-status", ["status"], "equality", { include: [field] })).toThrow();
    },
  );

  it("keeps missing distinct from null and reverses the existing missing ordering", () => {
    const documents = [{ id: "missing" }, { id: "null", value: null }, { id: "zero", value: 0 }];
    expect(api.evaluateThimbleQuery(documents, {
      version: 1, where: { field: "value", operator: "eq", value: null },
    }).documents.map((item) => item.id)).toEqual(["null"]);
    for (const direction of ["asc", "desc"] as const) {
      const result = api.evaluateThimbleQuery(documents, {
        version: 1, orderBy: [{ field: "value", direction }],
      }).documents.map((item) => item.id);
      expect(direction === "asc" ? result.at(-1) : result[0]).toBe("missing");
    }
  });

  it("keeps optional covering arrays detached on build and update", () => {
    const definition = api.defineIndex<JsonDocument>("by-status", ["status"], "equality", { include: ["toString"] });
    const document = JSON.parse('{"id":"a","status":"ready","toString":[{"kept":true}]}') as JsonDocument;
    const page = api.buildSecondaryIndexPage(definition, [document]);
    const encoded = canonical(page);
    (document.toString as unknown as Array<{ kept: boolean }>)[0]!.kept = false;
    expect(canonical(page)).toBe(encoded);
    const updated = api.updateSecondaryIndexPage(page, definition, [{ id: "a", document: { id: "a", status: "ready" } }]);
    expect(Object.hasOwn(updated.projections!.a!, "toString")).toBe(false);
    expect(canonical(page)).toBe(encoded);
  });
});
