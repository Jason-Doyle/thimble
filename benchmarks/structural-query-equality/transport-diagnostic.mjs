import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { canonical, completeControl, semanticControl } from "./fixtures.ts";
import { expectedOutcomes, normalised, verifyObservation } from "./verify.mjs";

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "..", "..");
const { values } = parseArgs({ options: { output: { type: "string" } } });
const sha = (body) => createHash("sha256").update(body).digest("hex");
const nativeFile = path.join(here, "results", "native-2026-12-04.json");
const body = await readFile(nativeFile), native = JSON.parse(body);
const local = JSON.parse(await readFile(path.join(here, "results", "local-2026-12-04.json")));
assert.equal(local.sourceCommit, "e79107ae3cc7072177bf093c7b8b6726c79fd11d");
assert.equal(native.stats.expected, 75); assert.equal(native.stats.unexpected, 15);
assert.equal(native.stats.flaky, 0); assert.equal(native.stats.skipped, 0);
const bundlePath = "node_modules/playwright-core/lib/coreBundle.js";
const bundle = await readFile(path.join(root, ...bundlePath.split("/"))), source = bundle.toString();
const packageJson = JSON.parse(await readFile(path.join(root, "node_modules", "playwright-core", "package.json")));
const lock = JSON.parse(await readFile(path.join(root, "package-lock.json")));
assert.equal(packageJson.version, lock.packages["node_modules/playwright-core"].version);
const start = source.indexOf("function parseSerializedValue(value2, handles) {");
const end = source.indexOf("\nfunction serializeValue(", start);
assert.ok(start >= 0 && end > start);
const parserSource = source.slice(start, end);
const parse = vm.runInNewContext(`${parserSource}\nparseSerializedValue;`, {
  Map, Date, URL, RegExp, Error, BigInt, typedArrayKindToConstructor: {},
  accessChainToDisplayString: () => "",
}, { timeout: 1_000 });
const input = JSON.parse('{"__proto__":{"kept":1},"constructor":[2,"caf\\u00e9-\\u96ea"],"toString":"caf\\u00e9-\\u96ea"}');
const wire = { id: 1, o: [
  { k: "__proto__", v: { id: 2, o: [{ k: "kept", v: { n: 1 } }] } },
  { k: "constructor", v: { id: 3, a: [{ n: 2 }, { s: "caf\u00e9-\u96ea" }] } },
  { k: "toString", v: { s: "caf\u00e9-\u96ea" } },
] };
const decoded = parse(wire, undefined), decodedText = JSON.parse(parse({ s: JSON.stringify(input) }, undefined));
assert.equal(Object.hasOwn(input, "__proto__"), true);
assert.equal(Object.hasOwn(decoded, "__proto__"), false);
assert.equal(Object.getPrototypeOf(decoded).kept, 1);
assert.equal(Object.hasOwn(Object.prototype, "kept"), false);
assert.deepEqual(decodedText, input);
const records = [], identities = [], tests = [], failures = [];
function walk(suites) {
  for (const suite of suites) {
    for (const spec of suite.specs ?? []) for (const test of spec.tests) {
      assert.equal(test.results.length, 1);
      for (const result of test.results) {
        assert.equal(result.retry, 0); assert.ok(["passed", "failed"].includes(result.status));
        tests.push({ engine: test.projectName, case: spec.title, status: result.status, retry: result.retry });
        for (const attachment of result.attachments.filter((entry) => entry.name.startsWith("structural-equality-"))) {
          assert.ok(attachment.body);
          const bytes = Buffer.from(attachment.body, "base64"), entry = JSON.parse(bytes), row = entry.observation;
          assert.equal(entry.sourceCommit, entry.arm === "baseline" ? local.baseline : local.sourceCommit);
          assert.equal(entry.executableSha256, local.executables[entry.arm].sha256);
          assert.equal(row.id, spec.title);
          let valid = true, rejection = null;
          try { verifyObservation(row, entry.arm); }
          catch (error) { valid = false; rejection = error.message.split("\n")[0]; }
          if (!valid) {
            assert.equal(row.spec.profile, "prototype-keys");
            assert.ok(rejection.includes("independent input documents"));
            const document = row.fixture.documents.find((document) => document.id === "match");
            assert.equal(Object.hasOwn(document.payload, "__proto__"), false);
            const page = row.fixture.objects.find((object) => object.value?.documents?.match);
            const pageTextRetainsOwnProto = page ? Object.hasOwn(JSON.parse(page.encoded).documents.match.payload, "__proto__") : null;
            if (page) assert.equal(pageTextRetainsOwnProto, true);
            failures.push({ engine: test.projectName, case: row.id, arm: entry.arm, rejection,
              structuredInputOwnKeys: Object.keys(document.payload), pageTextRetainsOwnProto,
              observedIds: row.outcomes.map((outcome) => ({ operator: outcome.operator, ids: outcome.result.documents.map((document) => document.id) })),
              browserReportedFatal: row.fatal, browserReportedInputsUnchanged: row.inputsUnchanged, browserReportedCleanup: row.cleanup });
          } else assert.notEqual(row.spec.profile, "prototype-keys");
          records.push({ engine: test.projectName, arm: entry.arm, browserVersion: entry.browserVersion, observation: row, valid });
          identities.push({ engine: test.projectName, case: spec.title, arm: entry.arm, status: result.status, retry: result.retry, bytes: bytes.length, sha256: sha(bytes), independentlyValid: valid });
        }
      }
    }
    walk(suite.suites ?? []);
  }
}
walk(native.suites); assert.equal(tests.length, 90); assert.equal(records.length, 180);
assert.equal(records.filter((record) => record.valid).length, 150); assert.equal(failures.length, 30);
assert.equal(failures.filter((item) => item.pageTextRetainsOwnProto === true).length, 24);
let ioControls = 0, completeControls = 0;
const controlMismatches = [];
const engines = [];
for (const engine of ["chromium", "firefox", "webkit"]) {
  const selected = records.filter((record) => record.engine === engine), ids = [...new Set(selected.map((record) => record.observation.id))];
  assert.equal(ids.length, 30);
  for (const id of ids) {
    const pair = selected.filter((record) => record.observation.id === id);
    assert.equal(pair.length, 2);
    if (!pair.every((record) => record.valid)) continue;
    const before = pair.find((record) => record.arm === "baseline").observation, after = pair.find((record) => record.arm === "candidate").observation;
    if (semanticControl(before.spec)) {
      assert.equal(canonical(normalised(before, "io")), canonical(normalised(after, "io"))); ioControls++;
    }
    if (completeControl(before.spec)) {
      const left = normalised(before), right = normalised(after);
      if (canonical(left) === canonical(right)) completeControls++;
      else {
        const fields = Object.keys(left).filter((key) => canonical(left[key]) !== canonical(right[key]));
        const tally = (entries) => {
          const counts = new Map();
          for (const entry of entries) counts.set(entry, (counts.get(entry) ?? 0) + 1);
          return counts;
        };
        const l = tally(left.computations), r = tally(right.computations);
        controlMismatches.push({ engine, case: id, fields, baselineWork: before.work, candidateWork: after.work,
          differingComputations: [...new Set([...l.keys(), ...r.keys()])].filter((key) => l.get(key) !== r.get(key)).map((key) => ({
            baseline: l.get(key) ?? 0, candidate: r.get(key) ?? 0, observation: JSON.parse(key),
          })) });
      }
    }
  }
  const version = new Set(selected.map((record) => record.browserVersion)); assert.equal(version.size, 1);
  engines.push({ engine, version: [...version][0], plannedPairs: 30,
    passedTests: tests.filter((test) => test.engine === engine && test.status === "passed").length,
    failedTests: tests.filter((test) => test.engine === engine && test.status === "failed").length,
    validObservations: selected.filter((record) => record.valid).length, rejectedObservations: selected.filter((record) => !record.valid).length,
    arms: Object.fromEntries(["baseline", "candidate"].map((arm) => {
      const valid = selected.filter((record) => record.arm === arm && record.valid);
      return [arm, { fullyValidatedPrimaryQueries: valid.length * 4, correctPrimaryQueries: valid.reduce((sum, record) => sum + record.observation.outcomes.filter((outcome, index) =>
        canonical(outcome) === canonical(expectedOutcomes(record.observation.spec, "candidate")[index])).length, 0) }];
    })) });
}
assert.equal(ioControls, 45);
assert.equal(sha(await readFile(nativeFile)), sha(body));
const result = {
  schemaVersion: 1, diagnosticVerified: true, nativeGatePassed: false, promotionQualified: false,
  scope: "Read-only diagnosis of the sole original native report, plus an isolated installed-parser counterexample; no browser, collection or corrected native series is run",
  native: { path: "native-2026-12-04.json", bytes: body.length, sha256: sha(body), plannedTests: 90, passedTests: 75, failedTests: 15,
    retries: 0, flakes: 0, skips: 0, originalObservations: 180, fullyValidObservations: 150, rejectedObservations: 30,
    validSemanticIoCopyControls: ioControls, requiredSemanticIoCopyControls: 60, validCompleteWorkControls: completeControls, requiredCompleteWorkControls: 15 },
  parser: { package: "playwright-core", version: packageJson.version, lockedVersion: lock.packages["node_modules/playwright-core"].version,
    sourcePath: bundlePath, sourceSha256: sha(bundle), functionSha256: sha(parserSource),
    firstLine: source.slice(0, start).split("\n").length, lastLine: source.slice(0, end).split("\n").length,
    inputOwnKeys: Object.keys(input), decodedOwnKeys: Object.keys(decoded), structuredTransportLosesOwnProto: true,
    decodedPrototypeKept: Object.getPrototypeOf(decoded).kept, globalPrototypeUnchanged: true,
    jsonTextTransportPreservesOwnProto: Object.hasOwn(decodedText, "__proto__"),
    limit: "The JSON-text counterexample is not qualification of an edited driver or a replacement native capture" },
  engines, rejections: failures, controlMismatches, originalAttachments: identities,
  frozenInputsEdited: false, originalCaptureUnchanged: true, nativeInvocationRerun: false,
  conclusion: "The structured browser-to-runner observation transport loses own __proto__ members. Encoded page text retains them in all 24 client-path rejected observations. All 30 affected observations remain invalid; the frozen native gate remains failed.",
};
const output = JSON.stringify(result, null, 2) + "\n";
if (values.output) {
  const filename = path.resolve(values.output);
  assert.equal(path.dirname(filename), path.join(here, "results")); assert.equal(path.extname(filename), ".json");
  await writeFile(filename, output, { flag: "wx" });
}
console.log(JSON.stringify({ diagnosticVerified: true, nativeGatePassed: false, native: result.native, parser: result.parser, engines: result.engines }));
