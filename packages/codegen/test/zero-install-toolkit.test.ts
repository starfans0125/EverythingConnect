import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { connectAcp, connectMcp } from "@everything-connect/drivers";
import { validateConnectPackage } from "@everything-connect/ir";
import { exportStandalonePackage, verifyStandaloneToolkit } from "../dist/index.js";

const run = promisify(execFile);

describe("Zero-Install Standalone Protocol Toolkit & AI Manual Verification", () => {
  it("runs CLI, Shell, Python 3, Node SDK, MCP, ACP, OpenAPI, and SHA-256 tamper checks in /tmp with ZERO node_modules", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "ec-zero-install-e2e-")));
    try {
      const workerScript = join(root, "greet-worker.mjs");
      await writeFile(workerScript, [
        "const [who = 'World', repeat = '1'] = process.argv.slice(2);",
        "const count = Number(repeat) || 1;",
        "process.stdout.write(JSON.stringify({ greeting: Array.from({ length: count }, () => `Hello ${who}!`).join(' ') }) + '\\n');",
      ].join("\n"));

      const pkg = validateConnectPackage({
        irVersion: "2.0",
        id: "zero-install-suite",
        name: "Zero Install Suite",
        version: "2.0.0",
        description: "End-to-end zero-install protocol runners and AI tool documentation",
        sourceType: "custom",
        sessionStrategy: "stateless",
        exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
        capabilities: [{
          id: "greet",
          name: "Greet User",
          description: "Generate a deterministic greeting payload",
          safetyLevel: "read-only",
          inputSchema: {
            type: "object",
            properties: {
              who: { type: "string", description: "Target person or agent name" },
              repeat: { type: "integer", minimum: 1, maximum: 5, default: 1, description: "Repeat count" },
            },
            required: ["who"],
            additionalProperties: false,
          },
          binding: {
            type: "exec",
            binary: process.execPath,
            argsTemplate: [workerScript, "{{who}}", "{{repeat ?? 1}}"],
          },
          evidence: [],
        }],
      });

      const toolkitDir = join(root, "toolkit");
      const exported = await exportStandalonePackage(pkg, { outDir: toolkitDir, target: "all" });

      expect(existsSync(join(root, "node_modules"))).toBe(false);
      expect(existsSync(join(toolkitDir, "node_modules"))).toBe(false);
      expect(exported.files).toEqual(expect.arrayContaining([
        "connect.ir.json",
        "package-integrity.json",
        "TOOLS.md",
        "SKILL.md",
        "bin/cli.mjs",
        "src/runtime.mjs",
        "src/mcp-server.mjs",
        "src/acp-agent.mjs",
        "src/openapi-server.mjs",
        "scripts/invoke.sh",
        "scripts/invoke.py",
        "scripts/invoke.mjs",
        "schemas/tools.openai.json",
        "schemas/tools.anthropic.json",
        "schemas/tools.gemini.json",
        "schemas/openapi.json",
        "schemas/mcp-config.json",
        "schemas/acp-client.json",
      ]));

      // 1. Offline & CLI integrity verification + tamper detection
      const checkOk = await verifyStandaloneToolkit(toolkitDir);
      expect(checkOk.ok).toBe(true);
      const cliCheck = JSON.parse((await run(process.execPath, ["./bin/cli.mjs", "--check", "--json"], { cwd: toolkitDir })).stdout);
      expect(cliCheck).toMatchObject({ ok: true, packageId: "zero-install-suite" });

      const toolsMdPath = join(toolkitDir, "TOOLS.md");
      const originalToolsMd = await readFile(toolsMdPath, "utf8");
      await writeFile(toolsMdPath, originalToolsMd + "\n<!-- tampered -->\n");
      await expect(run(process.execPath, ["./bin/cli.mjs", "--check"], { cwd: toolkitDir })).rejects.toThrow();
      await writeFile(toolsMdPath, originalToolsMd);
      expect((await verifyStandaloneToolkit(toolkitDir)).ok).toBe(true);

      // 2. Validate generated TOOLS.md manual & OpenAI / Anthropic / Gemini Function Schemas
      expect(originalToolsMd).toContain("zero-install-suite");
      expect(originalToolsMd).toContain("### `greet`");
      expect(originalToolsMd).toContain("./scripts/invoke.sh greet");
      expect(originalToolsMd).toContain("python3 ./scripts/invoke.py greet");

      const openAiTools = JSON.parse(await readFile(join(toolkitDir, "schemas/tools.openai.json"), "utf8"));
      expect(openAiTools[0]).toMatchObject({ type: "function", function: { name: "greet" } });

      const anthropicTools = JSON.parse(await readFile(join(toolkitDir, "schemas/tools.anthropic.json"), "utf8"));
      expect(anthropicTools[0]).toMatchObject({ name: "greet", input_schema: { type: "object" } });

      const geminiTools = JSON.parse(await readFile(join(toolkitDir, "schemas/tools.gemini.json"), "utf8"));
      expect(geminiTools[0].functionDeclarations[0].name).toBe("greet");
      expect(JSON.stringify(geminiTools)).not.toContain("additionalProperties");

      // Run the native shell wrapper with a quoted, non-ASCII argument.
      const who = 'Shell "来宾"', payload = { who, repeat: 2 };
      const env = { ...process.env, NODE_BINARY: process.execPath, EC_TEST_JSON: JSON.stringify(payload) };
      const shell = process.platform === "win32"
        ? await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
          "& ./scripts/invoke.ps1 greet $env:EC_TEST_JSON"], { cwd: toolkitDir, env })
        : await run("./scripts/invoke.sh", ["greet", env.EC_TEST_JSON], { cwd: toolkitDir, env });
      expect(JSON.parse(shell.stdout)).toMatchObject({ ok: true, output: { greeting: `Hello ${who}! Hello ${who}!` } });
      if (process.platform === "win32") {
        const sdk = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
          ". ./scripts/invoke.ps1; $r = Invoke-EcCapability greet (ConvertFrom-Json $env:EC_TEST_JSON); $r.output.greeting"], { cwd: toolkitDir, env });
        expect(sdk.stdout.trim()).toBe(`Hello ${who}! Hello ${who}!`);
      }

      // 4. Cold-process Python 3 CLI & programmatic import (`./scripts/invoke.py`)
      const pyCliOut = JSON.parse((await run("python3", [
        "./scripts/invoke.py", "greet", '{"who":"PythonCli"}',
      ], { cwd: toolkitDir, env: { ...process.env, NODE_BINARY: process.execPath } })).stdout);
      expect(pyCliOut).toMatchObject({ ok: true, output: { greeting: "Hello PythonCli!" } });

      const pySdkOut = JSON.parse((await run("python3", [
        "-c",
        "import json, sys; sys.path.insert(0, 'scripts'); import invoke; print(json.dumps(invoke.invoke_capability('greet', {'who': 'PythonSdk'})))",
      ], { cwd: toolkitDir, env: { ...process.env, NODE_BINARY: process.execPath } })).stdout);
      expect(pySdkOut).toMatchObject({ ok: true, output: { greeting: "Hello PythonSdk!" } });

      // 5. Cold-process Node ESM wrapper (`./scripts/invoke.mjs`)
      const nodeOut = JSON.parse((await run(process.execPath, [
        "./scripts/invoke.mjs", "greet", '{"who":"NodeEsm"}',
      ], { cwd: toolkitDir })).stdout);
      expect(nodeOut).toMatchObject({ ok: true, output: { greeting: "Hello NodeEsm!" } });

      // 6. Cold-process Zero-Install MCP Server (`node ./src/mcp-server.mjs`)
      const mcp = await connectMcp({
        transport: "stdio",
        endpoint: process.execPath,
        args: [join(toolkitDir, "src/mcp-server.mjs")],
      }, { cwd: toolkitDir });
      try {
        const tools = (await mcp.client.listTools()).tools.map((t: { name: string }) => t.name);
        expect(tools).toEqual(["greet"]);
        const res = await mcp.client.callTool({ name: "greet", arguments: { who: "McpZeroInstall" } });
        expect(res.isError).not.toBe(true);
        expect(JSON.stringify(res.content)).toContain("Hello McpZeroInstall!");
      } finally {
        await mcp.close();
      }

      // 7. Cold-process Zero-Install ACP Agent (`node ./src/acp-agent.mjs`)
      const acp = await connectAcp({
        command: process.execPath,
        args: [join(toolkitDir, "src/acp-agent.mjs")],
        cwd: toolkitDir,
      });
      try {
        const reply = await acp.prompt("/greet --who AcpZeroInstall", AbortSignal.timeout(8000));
        expect(reply.ok).toBe(true);
        expect(JSON.stringify(reply)).toContain("Hello AcpZeroInstall!");
      } finally {
        await acp.close();
      }

      // 8. Cold-process Zero-Install OpenAPI HTTP Gateway (`node ./src/openapi-server.mjs --port 0`)
      const oaChild = spawn(process.execPath, [join(toolkitDir, "src/openapi-server.mjs"), "--port", "0"], {
        cwd: toolkitDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const gatewayClosed = once(oaChild, "close");
      try {
        const gatewayUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
          let buf = "";
          const timer = setTimeout(() => rejectUrl(new Error("OpenAPI startup timeout: " + buf)), 8000);
          oaChild.stdout.on("data", chunk => {
            buf += chunk.toString();
            const m = /OpenAPI gateway:\s*(http:\/\/127\.0\.0\.1:\d+)/.exec(buf);
            if (m) {
              clearTimeout(timer);
              resolveUrl(m[1]);
            }
          });
          oaChild.once("exit", code => {
            clearTimeout(timer);
            rejectUrl(new Error("OpenAPI server exited early: " + code));
          });
        });

        const specRes = await fetch(gatewayUrl + "/openapi.json");
        expect(specRes.status).toBe(200);
        const callRes = await fetch(gatewayUrl + "/capabilities/greet", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ who: "OpenApiZeroInstall" }),
        });
        expect(callRes.status).toBe(200);
        const callBody = await callRes.json() as { greeting: string };
        expect(callBody.greeting).toBe("Hello OpenApiZeroInstall!");
      } finally {
        oaChild.kill("SIGTERM");
        await gatewayClosed;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 35_000);
});
