import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const filename = fileURLToPath(import.meta.url);
const require = createRequire(import.meta.url);
const cases = [
  { name: "default-transient", failures: 2, status: 503, attempts: 3, delay: 150 },
  { name: "updated-transient", flag: "true", failures: 2, status: 503, attempts: 3, delay: 75 },
  { name: "default-throttling", failures: 2, status: 503, code: "SlowDown", attempts: 3, delay: 750 },
  { name: "updated-throttling", flag: "true", failures: 2, status: 503, code: "SlowDown", attempts: 3, delay: 1_500 },
  { name: "explicit-over-environment", envAttempts: "5", envMode: "adaptive", explicitAttempts: 2, explicitMode: "standard", failures: 9, status: 503, attempts: 2, delay: 50 },
  { name: "environment-attempt-cap", envAttempts: "1", failures: 9, status: 503, attempts: 1, delay: 0 },
  { name: "shared-config-attempt-cap", configAttempts: 2, failures: 9, status: 503, attempts: 2, delay: 50 },
  { name: "case-sensitive-flag", flag: "TRUE", failures: 2, status: 503, attempts: 3, delay: 150 },
  { name: "flag-read-once", lateFlag: "true", failures: 2, status: 503, attempts: 3, delay: 150 },
  { name: "conditional-conflict", put: true, failures: 9, status: 412, attempts: 1, delay: 0 },
  { name: "accepted-then-retried-conflict", put: true, ambiguous: true, failures: 9, status: 412, attempts: 2, delay: 50 },
];

if (process.argv[2] === "--child") {
  const scenario = cases.find((entry) => entry.name === process.argv[3]);
  assert.ok(scenario, "Unknown SDK qualification case");
  await runCase(scenario);
} else {
  const outputIndex = process.argv.indexOf("--output");
  assert.ok(outputIndex >= 0 && process.argv[outputIndex + 1], "Supply --output with a fresh JSON path");
  const output = path.resolve(process.argv[outputIndex + 1]);
  const directory = await mkdtemp(path.join(os.tmpdir(), "thimble-cas-sdk-"));
  try {
    const results = [];
    for (const scenario of cases) {
      const config = path.join(directory, `${scenario.name}.config`);
      const credentials = path.join(directory, `${scenario.name}.credentials`);
      await writeFile(config, scenario.configAttempts
        ? `[default]\nretry_mode = standard\nmax_attempts = ${scenario.configAttempts}\n`
        : "");
      await writeFile(credentials, "");
      const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !/^(AWS_|SMITHY_)/i.test(key)));
      Object.assign(env, {
        AWS_CONFIG_FILE: config,
        AWS_SHARED_CREDENTIALS_FILE: credentials,
        AWS_EC2_METADATA_DISABLED: "true",
        ...(scenario.flag ? { AWS_NEW_RETRIES_2026: scenario.flag } : {}),
        ...(scenario.envAttempts ? { AWS_MAX_ATTEMPTS: scenario.envAttempts } : {}),
        ...(scenario.envMode ? { AWS_RETRY_MODE: scenario.envMode } : {}),
      });
      const { stdout } = await execute(process.execPath, [filename, "--child", scenario.name], {
        env, timeout: 20_000, maxBuffer: 1024 * 1024,
      });
      results.push(JSON.parse(stdout));
    }
    const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
    const report = {
      schemaVersion: 1,
      measuredAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      scope: "Loopback HTTP with the installed SDK, static fixture credentials, isolated AWS config, and Math.random fixed at 0.5 in disposable child processes. No cloud requests. This is retry qualification, not a latency benchmark.",
      sdkVersion: require("@aws-sdk/client-s3/package.json").version,
      smithyCoreVersion: require("@smithy/core/package.json").version,
      sourceHashes: Object.fromEntries(await Promise.all([
        ["benchmarks/cas-retry-sdk.mjs", filename],
        ["package-lock.json", path.resolve("package-lock.json")],
        ["node_modules/@smithy/core/retry", require.resolve("@smithy/core/retry")],
        ["node_modules/@aws-sdk/core/client", require.resolve("@aws-sdk/core/client")],
      ].map(async ([name, file]) => [name, sha256((await readFile(file, "utf8")).replaceAll("\r\n", "\n"))]))),
      cases: results,
      passed: true,
    };
    await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    console.log(`SDK qualification: ${results.length} cases passed; ${output}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runCase(scenario) {
  Math.random = () => 0.5;
  const { S3Client, GetObjectCommand, PutObjectCommand } = await import("@aws-sdk/client-s3");
  const { Retry } = await import("@smithy/core/retry");
  if (scenario.lateFlag) process.env.AWS_NEW_RETRIES_2026 = scenario.lateFlag;
  const requests = [];
  let accepted = false;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const attempt = requests.length + 1;
      const lostAcknowledgement = scenario.ambiguous && attempt === 1;
      if (lostAcknowledgement) accepted = true;
      const failed = attempt <= scenario.failures;
      const status = lostAcknowledgement ? 503 : failed ? scenario.status : 200;
      requests.push({ method: request.method, status, sdkAttempt: request.headers["amz-sdk-request"] });
      if (status !== 200) {
        const code = lostAcknowledgement ? "InternalError" : scenario.code ?? (status === 412 ? "PreconditionFailed" : "InternalError");
        response.writeHead(status, { "content-type": "application/xml" });
        response.end(`<Error><Code>${code}</Code><Message>Fixture response</Message></Error>`);
      } else {
        response.writeHead(200, { etag: '"fixture-etag"', "content-type": "application/octet-stream" });
        response.end("fixture-body");
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const client = new S3Client({
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${server.address().port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: "fixture-access", secretAccessKey: "fixture-secret" },
    ...(scenario.explicitAttempts ? { maxAttempts: scenario.explicitAttempts } : {}),
    ...(scenario.explicitMode ? { retryMode: scenario.explicitMode } : {}),
  });
  try {
    const strategy = await client.config.retryStrategy();
    const effective = {
      maxAttempts: await client.config.maxAttempts(),
      mode: await (typeof client.config.retryMode === "function"
        ? client.config.retryMode() : client.config.retryMode),
      updated2026: Retry.v2026,
      transientBaseMs: Retry.delay(),
      throttlingBaseMs: Retry.throttlingDelay(),
    };
    let metadata;
    let errorName = null;
    try {
      const result = await client.send(scenario.put
        ? new PutObjectCommand({ Bucket: "retry-fixture", Key: "HEAD.json", Body: new TextEncoder().encode("fixture-body"), IfNoneMatch: "*" })
        : new GetObjectCommand({ Bucket: "retry-fixture", Key: "fixture" }));
      if (result.Body) assert.equal(await result.Body.transformToString(), "fixture-body");
      metadata = result.$metadata;
    } catch (error) {
      metadata = error.$metadata;
      errorName = error.name;
    }
    assert.equal(requests.length, scenario.attempts, `${scenario.name}: actual HTTP attempts`);
    assert.equal(metadata.attempts, scenario.attempts);
    assert.equal(metadata.totalRetryDelay, scenario.delay);
    assert.equal(effective.updated2026, scenario.flag === "true");
    assert.equal(effective.mode, "standard");
    assert.equal(effective.maxAttempts, scenario.explicitAttempts ?? Number(scenario.envAttempts ?? scenario.configAttempts ?? 3));
    assert.equal(errorName, scenario.failures >= scenario.attempts
      ? scenario.status === 412 ? "PreconditionFailed" : "InternalError"
      : null);
    assert.equal(accepted, Boolean(scenario.ambiguous));
    process.stdout.write(JSON.stringify({
      name: scenario.name, effective, requests, metadata, errorName,
      simulatedAcceptedWrite: accepted,
      remainingRetryQuota: strategy.getCapacity(),
      passed: true,
    }));
  } finally {
    client.destroy();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
