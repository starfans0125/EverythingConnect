import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { version } = JSON.parse(await readFile(resolve("package.json"), "utf8"));
const assets = resolve(process.argv[2] ?? "dist-release");
const stage = await mkdtemp(join(tmpdir(), "ec release "));
try {
  const stem = "EverythingConnect-" + version;
  let bundle = stage, launcher;
  if (process.platform === "darwin") {
    const archive = join(assets, stem + "-macOS-" + process.arch + ".zip");
    execFileSync("/usr/bin/ditto", ["-x", "-k", archive, stage]);
    launcher = join(stage, "EverythingConnect.app/Contents/Resources/bin/ec");
  } else if (process.platform === "win32") {
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execFileSync(tar, ["-xf", join(assets, stem + "-win-" + process.arch + "-portable.zip"), "-C", stage]);
    launcher = "resources\\bin\\ec.cmd";
  } else if (process.platform === "linux") {
    const name = stem + "-linux-" + process.arch;
    execFileSync("tar", ["-xf", join(assets, name + ".tar.gz"), "-C", stage]);
    bundle = join(stage, name);
    launcher = join(bundle, "resources/bin/ec");
  } else {
    throw new Error("Unsupported release platform " + process.platform);
  }

  const env = { ...process.env, ECONNECT_HOME: join(stage, "state") };
  const run = args => {
    const options = { cwd: bundle, env, encoding: "utf8", timeout: 30_000 };
    return process.platform === "win32"
      ? execFileSync("cmd.exe", ["/d", "/c", launcher, ...args], options)
      : execFileSync(launcher, args, options);
  };
  assert.equal(run(["--version"]).trim(), version);
  await writeFile(join(bundle, "smoke.json"), JSON.stringify({ irVersion: "1.0", id: "smoke", name: "Smoke",
    version: "1", description: "", sourceType: "custom", sessionStrategy: "stateless",
    exposedProtocols: { cli: true, mcp: false, acp: false }, capabilities: [{
      id: "rows", name: "Rows", description: "", safetyLevel: "read-only", evidence: [],
      inputSchema: { type: "object", properties: { 'report"label': { type: "string" }, "folder\\label": { type: "string" } } },
      binding: { type: "sqlite", dbPath: ":memory:", sql: "SELECT 42 AS value" },
    }, {
      id: "encoded", name: "Encoded report", description: "", safetyLevel: "read-only", evidence: [],
      inputSchema: { type: "object" }, binding: { type: "exec", binary: process.execPath, stdoutEncoding: "utf-16le", jsonOutputPrefix: "REPORT:",
        argsTemplate: ["-e", "process.stdout.write(Buffer.from('REPORT:' + JSON.stringify({title:'报表'}), 'utf16le'))"] },
    }] }, null, 4));
  const result = JSON.parse(run(["compile", "smoke.json", "--json"]));
  assert.equal(result.migratedFrom, "1.0");
  assert.equal(result.package.irVersion, "2.0");
  const rows = result.package.capabilities.find(capability => capability.id === "rows");
  assert.deepEqual(Object.keys(rows.inputSchema.properties).sort(), ['folder\\label', 'report"label']);
  assert.match(result.configFingerprint, /^[a-f0-9]{64}$/);
  const canonical = "compiled-smoke.json";
  run(["compile", "smoke.json", "--out", canonical]);
  const check = () => run(["compile", "smoke.json", "--out", canonical, "--check", "--json"]);
  const verified = JSON.parse(check());
  assert.equal(verified.status, "current");
  assert.equal(verified.configFingerprint, result.configFingerprint);
  const edited = (await readFile(join(bundle, canonical), "utf8")).replace("Smoke", "Drift");
  await writeFile(join(bundle, canonical), edited);
  assert.throws(check, error => error.status === 1 && JSON.parse(error.stdout).status === "outdated");
  assert.equal(await readFile(join(bundle, canonical), "utf8"), edited);
  run(["register", "smoke.json"]);
  const call = JSON.parse(run(["call", "smoke", "rows", "--retain-result", "--persist-local-audit", "--json"]));
  assert.equal(call.ok, true);
  assert.deepEqual(call.output, [{ value: 42 }]);
  assert.match(call.receiptId, /^[a-f0-9-]+$/i);
  const receipt = JSON.parse(run(["receipt", call.receiptId, "--result", "--json"]));
  assert.equal(receipt.id, call.receiptId);
  assert.equal(receipt.state, "completed");
  assert.deepEqual(receipt.cachedResult.output, call.output);
  const audits = JSON.parse(run(["audit", "--receipt", call.receiptId, "--json"]));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].id, call.auditId);
  assert.match(audits[0].entryRevision, /^[a-f0-9]{64}$/);
  const detail = JSON.parse(run(["audit", call.auditId, "--if-revision", audits[0].entryRevision, "--json"]));
  assert.equal(detail.receiptId, call.receiptId);
  assert.equal(detail.status, "completed");
  assert.equal(detail.capabilityId, "rows");
  const spec = JSON.parse(run(["inspect", "smoke", "--openapi"]));
  assert.equal(spec.paths["/capabilities/rows"].post.operationId, "rows");
  const encoded = JSON.parse(run(["call", "smoke", "encoded", "--json"]));
  assert.equal(encoded.ok, true);
  assert.deepEqual(encoded.output, { title: "报表" });
  const entry = "smoke-report.mjs";
  await writeFile(join(bundle, entry), [
    'const [flag, value] = process.argv.slice(2);',
    'if (flag === "--help") console.log("Usage: report [options]\\nOptions:\\n  --name <NAME>  Report name");',
    'else console.log(JSON.stringify({ name: value }));',
  ].join("\n"));
  const script = JSON.parse(run(["ingest", "cli", process.execPath, "--entry-file", entry, "--id", "report", "--no-subcommands", "--save"]));
  assert.equal(script.capabilities[0].safetyLevel, "destructive");
  assert.deepEqual(JSON.parse(run(["call", "report", "run", "--name", "weekly", "--yes", "--json"])).output, { name: "weekly" });
  const resources = process.platform === "darwin" ? join(stage, "EverythingConnect.app/Contents/Resources") : join(bundle, "resources");
  const binary = process.platform === "darwin" ? join(resources, "../MacOS/EverythingConnect") :
    join(bundle, process.platform === "win32" ? "EverythingConnect.exe" : "EverythingConnect");
  const daemon = spawn(binary, [join(resources, "app/cli/index.js"), "serve", "daemon", "--port", "0"], {
    cwd: bundle, env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, stdio: "ignore", windowsHide: true,
  });
  const closed = new Promise(resolveClosed => daemon.once("close", resolveClosed));
  try {
    await once(daemon, "spawn");
    const live = JSON.parse(run(["health", "--wait-ms", "15000", "--json"]));
    assert.equal(live.status, "online");
    assert.equal(live.health.pid, daemon.pid);
    assert.equal(live.health.packageCount, 2);
  } finally {
    if (daemon.pid && daemon.exitCode === null && !daemon.signalCode) daemon.kill();
    const force = setTimeout(() => daemon.kill("SIGKILL"), 5000);
    try { await closed; } finally { clearTimeout(force); }
  }
  assert.throws(() => run(["health", "--json"]), error => error.status === 1 && JSON.parse(error.stdout).status === "offline");
  console.log(`Verified packaged daemon readiness and shutdown, archived CLI, canonical output checks, native output decoding, script entry, OpenAPI export, SQLite receipt and audit revision ${version} on ${process.platform} ${process.arch}`);
} finally {
  // The Windows loader can briefly retain the executable after the launcher exits.
  try {
    await rm(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    if (process.platform !== "win32" || !["EBUSY", "EPERM"].includes(error.code)) throw error;
    console.warn(`Windows still holds a file in the temporary smoke directory: ${stage}`);
  }
}
