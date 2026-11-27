import { execFile } from "node:child_process";
import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DaemonClient, EverythingConnectDaemon, fingerprintCapability } from "@everything-connect/daemon";
import { emptyInput, type Binding, type Capability, type ConnectPackage } from "@everything-connect/ir";
import { AcpClientDriver, connectMcp } from "../../../packages/drivers/dist/index.js";
import { expect, it } from "vitest";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const cli = join(workspace, "apps/cli/dist/index.js");
const runCli = (cwd: string, stateDir: string, ...args: string[]) => exec(process.execPath, [cli, ...args], {
  cwd, env: { ...process.env, ECONNECT_HOME: stateDir }, timeout: 8000,
});

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(workspace, ".econnect-phase4-"));
  try { await run(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

const pipeline = (id: string, steps: Binding<"pipeline">["steps"], safetyLevel: Capability["safetyLevel"] = "mutating"): Capability => ({
  id, name: id, description: "", inputSchema: emptyInput, safetyLevel, evidence: [], binding: { type: "pipeline", steps },
});
const pkg = (id: string, ...capabilities: Capability[]): ConnectPackage => ({
  irVersion: "1.0", id, name: id, version: "1.0.0", description: "", sourceType: "custom", sessionStrategy: "stateless",
  exposedProtocols: { cli: true, mcp: true, acp: true }, capabilities,
});

async function start(root: string) {
  const stateDir = join(root, "state");
  const daemon = await new EverythingConnectDaemon({ stateDir, port: 0, workspaceDir: workspace, approvalTimeoutMs: 5000 }).start();
  try {
    const launch = daemon.createStudioLaunchUrl();
    if (!launch) throw new Error("Build Studio before running Phase 4 E2E");
    const exchange = await fetch(launch, { redirect: "manual", signal: AbortSignal.timeout(4000) });
    expect(exchange.status).toBe(303);
    const cookie = exchange.headers.get("set-cookie")!.split(";", 1)[0];
    const api = async <T>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> => {
      const response = await fetch(daemon.url + "/api/" + path, {
        method, headers: { Cookie: cookie, Origin: daemon.url!, ...(body !== undefined && { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(8000),
      });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(expected);
      return result as T;
    };
    return { daemon, api, stateDir };
  } catch (error) {
    await daemon.close();
    throw error;
  }
}

it("runs and exports a federated SQLite-to-Obsidian workflow through Studio and the daemon-free CLI", async () => fixture(async root => {
  const vaultDir = join(root, "vault"), dbPath = join(root, "metrics.sqlite");
  await mkdir(vaultDir);
  const db = new DatabaseSync(dbPath);
  try { db.exec("CREATE TABLE metrics(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO metrics VALUES (1, 'Shipped')"); }
  finally { db.close(); }
  const { daemon, api, stateDir } = await start(root);
  const report = pipeline("report", [
    { id: "row", packageId: "sqlite-explorer", capabilityId: "get_metrics", argsTemplate: { key: 1 } },
    { id: "note", packageId: "obsidian-vault", capabilityId: "upsert_note",
      argsTemplate: { path: "report.md", content: "# {{steps.row.output.0.label}}\n" } },
  ]);
  const workflow = pkg("workflow", report);
  const call = { packageId: workflow.id, capabilityId: report.id, protocol: "studio" };
  try {
    expect(await api<{ id: string; parameters: string[] }[]>("hub/templates")).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "obsidian-vault", parameters: ["vaultDir"] }),
    ]));
    const sqlite = await api<ConnectPackage>("hub/install", "POST", { templateId: "sqlite-explorer", dbPath }, 201);
    const notes = await api<ConnectPackage>("hub/install", "POST", { templateId: "obsidian-vault", vaultDir }, 201);
    await api("packages", "POST", workflow, 201);
    expect(await api("packages/sqlite-explorer", "DELETE", undefined, 409)).toMatchObject({ error: expect.stringContaining("sqlite-explorer") });
    const updateWriter = (cap: Capability) => ({ ...notes, capabilities: notes.capabilities.map(item => item.id === cap.id ? cap : item) });
    const writer = notes.capabilities.find(cap => cap.id === "upsert_note")!;
    expect(await api("packages/obsidian-vault", "PUT", updateWriter({ ...writer, safetyLevel: "destructive" }), 409))
      .toMatchObject({ error: expect.stringContaining("must be at least destructive") });
    expect(await api("packages/obsidian-vault", "PUT", updateWriter(pipeline(writer.id, [
      { id: "back", packageId: workflow.id, capabilityId: report.id },
    ])), 409)).toMatchObject({ error: expect.stringContaining("Pipeline cycle") });
    expect(await api("doctor/" + workflow.id)).toMatchObject({ status: "healthy" });
    expect(await api("doctor")).toMatchObject({ packages: expect.arrayContaining([
      expect.objectContaining({ packageId: workflow.id, status: "healthy" }),
    ]) });
    expect(await api("call", "POST", call)).toMatchObject({ ok: true, output: { steps: { row: [{ label: "Shipped" }] } } });
    expect(await readFile(join(vaultDir, "report.md"), "utf8")).toBe("# Shipped\n");
    const outDir = join(root, "standalone");
    expect(await api("export", "POST", { packageId: workflow.id, outDir, target: "all" }))
      .toMatchObject({ files: expect.arrayContaining(["bundled-packages.json", "bin/cli.mjs", "src/mcp-server.mjs", "src/acp-agent.mjs"]) });
    const bundled = JSON.parse(await readFile(join(outDir, "bundled-packages.json"), "utf8")) as ConnectPackage[];
    expect(bundled.map(pkg => pkg.id)).toEqual([sqlite.id, notes.id]);
  } finally { await daemon.close(); }
  const ec = (...args: string[]) => runCli(root, stateDir, ...args);
  expect(JSON.parse((await ec("doctor", workflow.id, "--json")).stdout)).toMatchObject({ status: "healthy" });
  expect(JSON.parse((await ec("call", workflow.id, report.id, "--json")).stdout)).toMatchObject({ ok: true });
  await ec("export", workflow.id, "--out", join(root, "standalone-cli"), "--target", "cli");
  expect(await readFile(join(root, "standalone-cli/bundled-packages.json"), "utf8")).toContain("obsidian-vault");
  const mcp = await connectMcp({
    transport: "stdio", endpoint: process.execPath, args: [cli, "serve", "mcp", workflow.id], env: { ECONNECT_HOME: stateDir },
  }, { cwd: root, timeoutMs: 5000 });
  try {
    expect((await mcp.client.callTool({ name: report.id }, undefined, { timeout: 5000 })).isError).not.toBe(true);
  } finally { await mcp.close(); }
  expect(await new AcpClientDriver().execute({
    type: "acp-client", command: "/usr/bin/env", args: ["ECONNECT_HOME=" + stateDir, process.execPath, cli, "serve", "acp", workflow.id],
    cwd: root, mode: "slash-command", commandName: report.id,
  }, {}, { timeoutMs: 5000 })).toMatchObject({ ok: true });
}), 20_000);

it("invalidates pending and one-shot approvals when a transitive dependency changes", async () => fixture(async root => {
  const { daemon, api, stateDir } = await start(root);
  const client = new DaemonClient({ stateDir, fallback: false, requestTimeoutMs: 8000 });
  try {
    const leaf: Capability = {
      id: "leaf", name: "leaf", description: "", inputSchema: emptyInput, safetyLevel: "destructive",
      binding: { type: "exec", binary: "/usr/bin/printf", argsTemplate: ["%s", "before"] }, evidence: [],
    };
    const source = pkg("source", leaf);
    const middle = pkg("middle", pipeline("inner", [{ id: "leaf", packageId: source.id, capabilityId: leaf.id }], "destructive"));
    const outer = pipeline("outer", [{ id: "middle", packageId: middle.id, capabilityId: "inner" }], "destructive");
    const workflow = pkg("workflow", outer);
    for (const definition of [source, middle, workflow]) await api("packages", "POST", definition, 201);
    const expectedCapability = fingerprintCapability(outer, workflow, id => daemon.registry.get(id));
    const call = { packageId: workflow.id, capabilityId: outer.id, expectedCapability };
    const approval = once(daemon.safetyGuard, "approval:pending", { signal: AbortSignal.timeout(4000) });
    const pending = api("call", "POST", call);
    try {
      const [{ id }] = await approval;
      const updated = pkg(source.id, { ...leaf, binding: { type: "exec", binary: "/usr/bin/printf", argsTemplate: ["%s", "after"] } });
      await api("packages", "POST", updated, 201);
      await api("approvals/" + id, "POST", { approve: true }, 404);
      expect(await pending).toMatchObject({ ok: false, error: expect.stringContaining("changed while the call was pending") });
      await expect(client.call({ ...call, approveDestructive: true }))
        .rejects.toMatchObject({ status: 409, message: expect.stringContaining("Capability changed") });
    } finally { await pending.catch(() => undefined); }
  } finally { await Promise.all([client.close(), daemon.close()]); }
}));

it("prints zsh, bash, and fish completions without status output", async () => fixture(async root => {
  const env = { ...process.env, ECONNECT_HOME: join(root, "state") };
  for (const shell of ["zsh", "bash", "fish"]) {
    const { stdout, stderr } = await exec(process.execPath, [cli, "completion", shell], { env, timeout: 5000 });
    expect(stderr).toBe("");
    expect(stdout).toContain("completion");
    expect(stdout).toContain("serve");
    expect(stdout).toContain(shell === "fish" ? "-l vault-dir" : "--vault-dir");
    expect(stdout).toContain("zsh bash fish");
    if (shell === "fish") {
      expect(stdout).toMatch(/^function __ec_completion_path_is/);
      expect(stdout).toContain("complete -c ec -n");
    }
  }
  await expect(exec(process.execPath, [cli, "completion", "unsupported"], { env, timeout: 5000 })).rejects.toMatchObject({ stdout: "" });
}));

for (const shell of ["bash", "zsh", "fish"]) {
  // On Windows use Git Bash, independently of whether the WSL launcher is on PATH.
  const interpreter = process.platform === "win32"
    ? (shell === "bash" ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git/bin/bash.exe") : undefined)
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => join(dir, shell)).find(path => existsSync(path));
  it.skipIf(!interpreter || !existsSync(interpreter))("loads generated completion in " + shell, async () => fixture(async root => {
    const { stdout } = await exec(process.execPath, [cli, "completion", shell]);
    const assertion = shell === "zsh" ? 'compdef() { [[ "$1 $2" == "_ec_completion ec" ]]; };\n' + stdout :
      shell === "fish" ? stdout + "\ncomplete -C 'ec hub install --vault' | string match -q -- '--vault-dir*'" :
      stdout + '\nCOMP_WORDS=(ec hub install --vault); COMP_CWORD=3; _ec_completion; [[ "${COMPREPLY[0]}" == --vault-dir ]]';
    await writeFile(join(root, "completion-script"), assertion);
    const options = { cwd: root, timeout: 5000, env: { ...process.env, HOME: root, XDG_CONFIG_HOME: root } };
    await exec(interpreter!, ["-n", "completion-script"], options);
    await exec(interpreter!, ["completion-script"], options);
  }));
}

it.skipIf(process.platform !== "darwin")("ships a signed app with a working embedded CLI and AX probe", async () => fixture(async root => {
  const contents = join(workspace, "release/EverythingConnect.app/Contents");
  const plist = join(contents, "Info.plist");
  const bin = join(contents, "Resources/bin");
  const probe = join(bin, "ec-ax-probe");
  const env = { ...process.env, HOME: root, ECONNECT_HOME: join(root, "state"), TMPDIR: root, NODE_PATH: "", NODE_DISABLE_COMPILE_CACHE: "1" };
  const { version } = JSON.parse(await readFile(join(workspace, "package.json"), "utf8"));
  expect(await readdir(join(workspace, "release"))).toContain("EverythingConnect.app");
  const extract = async (key: string) => (await exec("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist])).stdout.trim();
  for (const [key, value] of Object.entries({
    CFBundleName: "EverythingConnect", CFBundleDisplayName: "EverythingConnect", CFBundleIdentifier: "io.everythingconnect.desktop",
    CFBundleExecutable: "EverythingConnect", CFBundleShortVersionString: version,
  })) expect(await extract(key)).toBe(value);
  expect(await extract("NSAccessibilityUsageDescription")).toContain("Accessibility");
  expect(await extract("NSAppleEventsUsageDescription")).toContain("Apple Events");
  expect(await readlink(join(contents, "Frameworks/Electron Framework.framework/Versions/Current"))).not.toBe("");
  await access(probe, constants.X_OK);
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", join(contents, "..")], { timeout: 15_000, env });
  expect(JSON.parse((await exec(probe, ["check-permission"], { cwd: root, env, timeout: 5000 })).stdout))
    .toMatchObject({ ok: true, data: { trusted: expect.any(Boolean) } });
  expect((await exec(join(bin, "ec"), ["--version"], { cwd: root, env, timeout: 5000 })).stdout.trim()).toBe(version);
  expect(JSON.parse((await exec(join(bin, "ec"), ["list", "--json"], { cwd: root, env, timeout: 5000 })).stdout)).toEqual([]);
}), 25_000);
