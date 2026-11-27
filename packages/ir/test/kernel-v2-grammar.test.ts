import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compileConnectPackage, interpolateArgs, interpolateString, interpolateValue,
  migrateConnectPackage, parseConnectPackage, selectPointer, validateConnectPackage, validateJsonStructure,
} from "../dist/index.js";
import { DriverDispatcher } from "../../drivers/dist/index.js";

describe("ConnectIR v2.0 formal grammar, bounds, migration, and runtime projections", () => {
  it("enforces formal JSON depth, node count, byte size, and safe-integer bounds", () => {
    expect(() => validateJsonStructure({ ok: "too-big" }, { depth: 64, nodes: 100, bytes: 4 })).toThrow(/byte limit/i);

    let nested: unknown = 1;
    for (let i = 0; i < 70; i++) nested = { a: nested };
    expect(() => validateJsonStructure(nested, { depth: 64, nodes: 100_000, bytes: 8_000_000 })).toThrow(/depth/i);

    const manyNodes = Array.from({ length: 120 }, (_, i) => i);
    expect(() => validateJsonStructure(manyNodes, { depth: 64, nodes: 50, bytes: 8_000_000 })).toThrow(/node limit/i);

    // Unsafe integer (> 2^53 - 1) must be rejected at validation boundary
    const unsafePkg = {
      irVersion: "2.0",
      id: "unsafe-int",
      name: "Unsafe Int",
      version: "1.0.0",
      description: "Reject unsafe integer",
      sourceType: "custom",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: false, acp: false },
      capabilities: [{
        id: "ping",
        name: "Ping",
        description: "Ping",
        safetyLevel: "read-only",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        binding: {
          type: "http",
          method: "POST",
          urlTemplate: "http://127.0.0.1:8080/ping",
          bodyTemplate: { badNumber: 9007199254740993 },
        },
        evidence: [],
      }],
    };
    expect(() => validateConnectPackage(unsafePkg)).toThrow(/integer/i);
  });

  it("losslessly migrates ConnectIR v1.0 -> v2.0 and computes key-order-invariant canonical SHA-256 fingerprints", () => {
    const v1 = validateConnectPackage({
      irVersion: "1.0",
      id: "legacy-demo",
      name: "Legacy Demo",
      version: "1.2.0",
      description: "v1 fixture",
      sourceType: "cli",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: false },
      capabilities: [{
        id: "echo",
        name: "Echo",
        description: "Echo message",
        safetyLevel: "read-only",
        inputSchema: {
          type: "object",
          properties: { msg: { type: "string" }, count: { type: "integer" } },
          required: ["msg"],
          additionalProperties: false,
        },
        binding: { type: "exec", binary: "/bin/echo", argsTemplate: ["{{msg}}"] },
        evidence: [],
      }],
    });
    expect(v1.irVersion).toBe("1.0");

    for (const invalid of [{ ...v1, irVersion: "3.0" },
      { ...v1, exposedProtocols: { ...v1.exposedProtocols, mcp: "false" } },
      { ...v1, exposedProtocols: { ...v1.exposedProtocols, unknown: true } }]) {
      expect(() => migrateConnectPackage(invalid)).toThrow();
      expect(() => compileConnectPackage(JSON.stringify(invalid))).toThrow();
    }
    const migrated = migrateConnectPackage(v1);
    expect(migrated.migratedFrom).toBe("1.0");
    expect(migrated.package.irVersion).toBe("2.0");
    expect(migrated.package.exposedProtocols).toEqual({ cli: true, mcp: true, acp: false, openapi: false });

    const special = compileConnectPackage({ ...v1, capabilities: [{ ...v1.capabilities[0], id: "__proto__" }] });
    expect(Object.keys(special.capabilityFingerprints)).toEqual(["__proto__"]);
    expect(JSON.parse(JSON.stringify(special.capabilityFingerprints))["__proto__"]).toMatch(/^[a-f0-9]{64}$/);

    const compiledA = compileConnectPackage(v1);
    const reorderedRaw = JSON.stringify({
      capabilities: v1.capabilities.map(c => ({
        evidence: c.evidence,
        binding: c.binding,
        inputSchema: {
          additionalProperties: false,
          required: ["msg"],
          properties: { count: { type: "integer" }, msg: { type: "string" } },
          type: "object",
        },
        safetyLevel: c.safetyLevel,
        description: c.description,
        name: c.name,
        id: c.id,
      })),
      exposedProtocols: { acp: false, mcp: true, cli: true },
      sessionStrategy: "stateless",
      sourceType: "cli",
      description: "v1 fixture",
      version: "1.2.0",
      name: "Legacy Demo",
      id: "legacy-demo",
      irVersion: "1.0",
    });
    const compiledB = compileConnectPackage(parseConnectPackage(reorderedRaw));
    expect(compiledA.migratedFrom).toBe("1.0");
    expect(compiledA.configFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(compiledA.configFingerprint).toBe(compiledB.configFingerprint);
  });

  it("evaluates v2.0 template expressions: conditional flags, variadic spreads, defaults, escapes, and $ec typed objects", () => {
    expect(interpolateString("hello {{name ?? 'world'}} \\{{raw\\}}", {})).toBe("hello world {{raw}}");
    expect(interpolateString("hello {{name ?? 'world'}}", { name: "Alice" })).toBe("hello Alice");

    // Pre-existing script converter syntax {{?flag:--verbose}}, {{?tag:--tag={{tag}}}}, {{...args}}
    const argvPresent = interpolateArgs(
      ["run", "{{?verbose:--verbose}}", "{{?tag:--tag={{tag}}}}", "{{...args}}"],
      { verbose: true, tag: "v2", args: ["a", "b"] },
    );
    expect(argvPresent).toEqual(["run", "--verbose", "--tag=v2", "a", "b"]);

    const argvOmitted = interpolateArgs(
      ["run", "{{?verbose:--verbose}}", "{{?tag:--tag={{tag}}}}", "{{...args}}"],
      { verbose: false },
    );
    expect(argvOmitted).toEqual(["run"]);

    // Typed $ec / ?optionalKey / $ecOptional / $ecSpread preserving numbers, booleans, objects, and arrays
    const payload = interpolateValue({
      count: { $ec: "count" },
      active: { $ec: "active", default: true },
      "?filter": { $ec: "filter" },
      "?presentOpt": { $ec: "presentOpt" },
      items: ["head", { $ecOptional: "missingItem" }, { $ecSpread: "extraItems" }],
    }, { count: 42, presentOpt: { nested: [1, 2] }, extraItems: ["x", 9] });
    expect(payload).toEqual({
      count: 42,
      active: true,
      presentOpt: { nested: [1, 2] },
      items: ["head", "x", 9],
    });
  });

  it("evaluates RFC 6901 JSON Pointers cleanly without prototype traversal", () => {
    const doc = {
      data: { users: [{ id: "u1", name: "Ada" }], "a/b~c": 99 },
      meta: { total: 1 },
    };
    expect(selectPointer(doc, "/data/users/0/name")).toBe("Ada");
    expect(selectPointer(doc, "/data/a~1b~0c")).toBe(99);
    expect(() => selectPointer(doc, "/__proto__/polluted")).toThrow(/Unsafe JSON Pointer/i);
  });

  it("handles async HTTP 202 polling, recovers from transient poll glitches, and marks dropped polls as job_unknown without replaying", async () => {
    let createCalls = 0;
    let statusCalls = 0;
    let failAllPolls = false;

    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/jobs") {
        createCalls++;
        res.writeHead(202, {
          "content-type": "application/json",
          location: "/jobs/job-42",
        });
        res.end(JSON.stringify({ jobId: "job-42", status: "queued" }));
        return;
      }
      if (req.method === "GET" && req.url === "/jobs/job-42") {
        statusCalls++;
        if (failAllPolls) {
          req.socket.destroy();
          return;
        }
        if (statusCalls === 1) {
          res.writeHead(502, { "content-type": "text/plain" });
          res.end("Bad gateway transient");
          return;
        }
        if (statusCalls === 2) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "running" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "succeeded", output: { artifact: "done-42" } }));
        return;
      }
      res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const pkg = validateConnectPackage({
      irVersion: "2.0",
      id: "async-jobs",
      name: "Async Jobs",
      version: "1.0.0",
      description: "202 job test",
      sourceType: "openapi",
      sessionStrategy: "stateless",
      exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
      capabilities: [{
        id: "start-job",
        name: "Start Job",
        description: "Submit async job",
        safetyLevel: "mutating",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        binding: {
          type: "http",
          method: "POST",
          urlTemplate: `${baseUrl}/jobs`,
          job: {
            statusUrlTemplate: `${baseUrl}/jobs/{{handle}}`,
            handlePointer: "/jobId",
            statePointer: "/status",
            terminalStates: ["succeeded", "failed"],
            failureStates: ["failed"],
            resultPointer: "/output",
            pollIntervalMs: 50,
            maxPolls: 40,
          },
        },
        evidence: [],
      }],
    });

    const dispatcher = new DriverDispatcher();
    try {
      const okRes = await dispatcher.executeCapability(pkg, "start-job", {});
      expect(okRes.ok).toBe(true);
      expect(okRes.output).toEqual({ artifact: "done-42" });
      expect(createCalls).toBe(1);
      expect(statusCalls).toBe(3);

      // Simulate status endpoint dropping all connections after 202 acceptance:
      // MUST return job_unknown and MUST NOT replay POST /jobs!
      createCalls = 0;
      statusCalls = 0;
      failAllPolls = true;
      const unknownRes = await dispatcher.executeCapability(pkg, "start-job", {});
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.errorKind).toBe("job_unknown");
      expect(createCalls).toBe(1);
    } finally {
      await dispatcher.close();
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it("executes JSONL correlated streams, PTY ANSI-projected sessions, and v2.0 pipeline retry/fallback/regex guards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ec-v2-drivers-"));
    try {
      const jsonlScript = join(dir, "jsonl-worker.mjs");
      await writeFile(jsonlScript, [
        "import { createInterface } from 'node:readline';",
        "const rl = createInterface({ input: process.stdin });",
        "rl.on('line', line => {",
        "  const msg = JSON.parse(line);",
        "  process.stdout.write(JSON.stringify({ event: 'log', note: 'unrelated event' }) + '\\n');",
        "  process.stdout.write(JSON.stringify({ id: msg.id, result: { doubled: msg.value * 2 } }) + '\\n');",
        "});",
      ].join("\n"));

      const ptyScript = join(dir, "pty-worker.mjs");
      await writeFile(ptyScript, [
        'import { createInterface } from "node:readline";',
        'const lines = createInterface({ input: process.stdin });',
        'lines.once("line", line => { process.stdout.write("\\x1b[1mRESULT:" + line + "\\x1b[0m\\nEND_TURN\\n"); lines.close(); });',
        'process.stdout.write("\\x1b[32mREADY>\\x1b[0m");',
      ].join("\n"));

      const flakyFile = join(dir, "flaky-counter");
      const flakyScript = join(dir, "flaky.mjs");
      await writeFile(flakyScript, [
        "import { existsSync, writeFileSync } from 'node:fs';",
        `const f = ${JSON.stringify(flakyFile)};`,
        "if (!existsSync(f)) { writeFileSync(f, '1'); process.exit(1); }",
        "process.stdout.write(JSON.stringify({ status: 'recovered-ok' }));",
      ].join("\n"));

      const pkg = validateConnectPackage({
        irVersion: "2.0",
        id: "stream-and-pipe",
        name: "Stream And Pipe",
        version: "1.0.0",
        description: "JSONL, PTY, and Pipeline v2",
        sourceType: "custom",
        sessionStrategy: "daemon-pooled",
        exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
        capabilities: [
          {
            id: "double",
            name: "Double via JSONL",
            description: "Correlated JSONL call",
            safetyLevel: "read-only",
            inputSchema: {
              type: "object",
              properties: { n: { type: "integer" } },
              required: ["n"],
              additionalProperties: false,
            },
            binding: {
              type: "jsonl",
              command: process.execPath,
              args: [jsonlScript],
              requestTemplate: { id: 7, value: { $ec: "n" } },
              settledPointer: "/id",
              settledEquals: 7,
              resultPointer: "/result/doubled",
            },
            evidence: [],
          },
          {
            id: "repl",
            name: "Interactive REPL via PTY",
            description: "PTY session with ANSI projection",
            safetyLevel: "read-only",
            inputSchema: {
              type: "object",
              properties: { cmd: { type: "string" } },
              required: ["cmd"],
              additionalProperties: false,
            },
            binding: {
              type: "pty",
              command: process.execPath, args: [ptyScript],
              inputTemplate: "{{cmd}}\n",
              readyMarker: "READY>",
              doneMarker: "END_TURN",
            },
            evidence: [],
          },
          {
            id: "flaky-read",
            name: "Flaky Read",
            description: "Fails once then succeeds",
            safetyLevel: "read-only",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            binding: { type: "exec", binary: process.execPath, argsTemplate: [flakyScript] },
            evidence: [],
          },
          {
            id: "always-fail",
            name: "Always Fail",
            description: "Fails deterministically",
            safetyLevel: "read-only",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            binding: { type: "exec", binary: process.execPath, argsTemplate: ["-e", "process.exit(1)"] },
            evidence: [],
          },
          {
            id: "resilient-flow",
            name: "Resilient Flow",
            description: "Pipeline with retry, fallback, and regex guard",
            safetyLevel: "read-only",
            inputSchema: {
              type: "object",
              properties: { n: { type: "integer" } },
              required: ["n"],
              additionalProperties: false,
            },
            binding: {
              type: "pipeline",
              steps: [
                { id: "s1", capabilityId: "flaky-read", retry: { maxAttempts: 2, backoffMs: 20 } },
                {
                  id: "s2",
                  capabilityId: "always-fail",
                  when: { path: "steps.s1.status", matchesRegex: "^recovered-" },
                  onError: "fallback",
                  fallbackValue: { degraded: true },
                },
                { id: "s3", capabilityId: "double", argsTemplate: { n: { $ec: "n" } } },
              ],
              outputTemplate: {
                s1: { $ec: "steps.s1.status" },
                s2: { $ec: "steps.s2.degraded" },
                s3: { $ec: "steps.s3" },
              },
            },
            evidence: [],
          },
        ],
      });

      const dispatcher = new DriverDispatcher();
      try {
        const jsonlRes = await dispatcher.executeCapability(pkg, "double", { n: 21 });
        expect(jsonlRes).toMatchObject({ ok: true, output: 42 });

        const ptyRes = await dispatcher.executeCapability(pkg, "repl", { cmd: "hello-pty" });
        expect(ptyRes.ok).toBe(true);
        const ptyOut = ptyRes.output as { text: string };
        expect(ptyOut.text).not.toContain("\u001b[");
        expect(ptyOut.text).toContain("RESULT:hello-pty");

        const pipeRes = await dispatcher.executeCapability(pkg, "resilient-flow", { n: 9 });
        expect(pipeRes.ok).toBe(true);
        expect((pipeRes.output as { projected: unknown }).projected).toEqual({
          s1: "recovered-ok",
          s2: true,
          s3: 18,
        });
      } finally {
        await dispatcher.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
