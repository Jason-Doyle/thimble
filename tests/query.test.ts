import { describe, expect, it } from "vitest";
import {
  evaluateThimbleQuery,
  pointReadId,
  type ThimbleQuery,
} from "../src/index.js";

type Note = {
  id: string;
  title: string;
  status: "open" | "done";
  priority: number;
  tags: string[];
};

const notes: Note[] = [
  {
    id: "note-1",
    title: "Write tests",
    status: "open",
    priority: 2,
    tags: ["code", "quality"],
  },
  {
    id: "note-2",
    title: "Publish docs",
    status: "done",
    priority: 1,
    tags: ["docs"],
  },
  {
    id: "note-3",
    title: "Review security",
    status: "open",
    priority: 3,
    tags: ["security", "quality"],
  },
];

describe("bounded query evaluator", () => {
  it("filters, orders, and limits documents deterministically", () => {
    const result = evaluateThimbleQuery(notes, {
      version: 1,
      where: {
        and: [
          {
            field: "status",
            operator: "eq",
            value: "open",
          },
          {
            field: "tags",
            operator: "contains",
            value: "quality",
          },
        ],
      },
      orderBy: [
        {
          field: "priority",
          direction: "desc",
        },
      ],
      limit: 1,
      maxScanDocuments: 10,
    });

    expect(result).toEqual({
      documents: [notes[2]],
      plan: "scan",
      indexName: null,
      scannedDocuments: 3,
    });
  });

  it("recognizes ID equality as a point-read plan", () => {
    const query: ThimbleQuery<Note> = {
      version: 1,
      where: {
        field: "id",
        operator: "eq",
        value: "note-2",
      },
    };

    expect(pointReadId(query)).toBe("note-2");
  });

  it("rejects scans above the configured bound", () => {
    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        maxScanDocuments: 2,
      }),
    ).toThrow("above the configured maximum");
  });

  it("rejects invalid limits and unbounded in lists", () => {
    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        limit: 0,
      }),
    ).toThrow("between 1 and 1000");

    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        where: {
          field: "status",
          operator: "in",
          value: [],
        },
      }),
    ).toThrow("between 1 and 100 values");
  });

  it("rejects malformed and excessively large expression trees", () => {
    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        where: null,
      } as unknown as ThimbleQuery<Note>),
    ).toThrow("expression is malformed");

    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        orderBy: [
          {
            field: "title",
            direction: "sideways",
          },
        ],
      } as unknown as ThimbleQuery<Note>),
    ).toThrow("ordering is malformed");

    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        where: {
          field: "priority",
          operator: "gt",
          value: null,
        },
      }),
    ).toThrow("require a string or number");

    expect(() =>
      evaluateThimbleQuery(notes, {
        version: 1,
        where: {
          field: "title",
          operator: "eq",
          value: new Date(),
        },
      } as unknown as ThimbleQuery<Note>),
    ).toThrow("comparison is malformed");
  });

  it.each(["eq", "ne", "in", "contains"] as const)(
    "compares JSON object keys independently of insertion order for %s",
    (operator) => {
      const value = { "\u00e9": 1, "e\u0301": 2 };
      const reverse = Object.fromEntries(Object.entries(value).reverse());
      const documents = [{ id: "one", payload: operator === "contains" ? [value] : value }];
      const query = (expected: typeof reverse) => ({
        version: 1 as const,
        where: { field: "payload" as const, operator, value: operator === "in" ? [expected] : expected },
      });
      expect(evaluateThimbleQuery(documents, query(reverse)).documents)
        .toEqual(operator === "ne" ? [] : documents);
      expect(evaluateThimbleQuery(documents, query({ ...reverse, "e\u0301": 99 })).documents)
        .toEqual(operator === "ne" ? documents : []);
    },
  );

  it("rejects sparse arrays as query values", () => {
    expect(() => evaluateThimbleQuery([{ id: "one", values: [null, null] }], {
      version: 1,
      where: { field: "values", operator: "eq", value: new Array(2) },
    })).toThrow("comparison is malformed");
  });

  it.each(["and", "or"] as const)("rejects holes in %s expression groups", (operator) => {
    expect(() => evaluateThimbleQuery(notes, {
      version: 1,
      where: { [operator]: new Array(1) },
    } as ThimbleQuery<Note>)).toThrow("expression is malformed");
  });

  it.each(["and", "or", "orderBy"] as const)("rejects inherited slots in %s arrays", (operator) => {
    const values = new Array(1);
    const element = operator === "orderBy"
      ? { field: "title" } : { field: "id", operator: "eq", value: "note-1" };
    Object.setPrototypeOf(values, Object.assign(Object.create(Array.prototype), { 0: element }));
    const query = operator === "orderBy" ? { version: 1, orderBy: values }
      : { version: 1, where: { [operator]: values } };
    expect(() => evaluateThimbleQuery(notes, query as ThimbleQuery<Note>)).toThrow();
  });

  it.each([
    { label: "default ID", orderBy: undefined, expected: ["e\u0301", "\u00e9"] },
    { label: "ascending ID", orderBy: [{ field: "id" as const, direction: "asc" as const }], expected: ["e\u0301", "\u00e9"] },
    { label: "descending ID", orderBy: [{ field: "id" as const, direction: "desc" as const }], expected: ["\u00e9", "e\u0301"] },
    { label: "equal scalar fields", orderBy: [{ field: "rank" as const }], expected: ["e\u0301", "\u00e9"] },
  ])("totally orders collating-equal IDs for $label ordering", ({ orderBy, expected }) => {
    const documents = [{ id: "\u00e9", rank: 1 }, { id: "e\u0301", rank: 1 }];
    for (const input of [documents, [...documents].reverse()]) {
      expect(evaluateThimbleQuery(input, { version: 1, ...(orderBy ? { orderBy } : {}) }).documents.map((document) => document.id))
        .toEqual(expected);
    }
  });
});
