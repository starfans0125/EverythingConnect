import { errorMessage, evaluatePipelineCondition, resolvePipelinePackages, resolvePipelineStepArgs, resolvePipelineValue, validateCapabilityInput,
  type Binding, type Capability, type ConnectPackage, type Evidence, type Inputs, type PipelinePreview } from "@everything-connect/ir";
import { performance } from "node:perf_hooks";
import { deadline, DriverSessionManager, type DriverExecutionContext, type DriverExecutionResult, type DriverOutcome } from "./core.js";
import { ExecDriver, OsAutomationDriver, ScriptHookDriver, L4HookDriver, L4PluginRegistry } from "./local.js";
import { CdpDriver, HttpWsDriver } from "./network.js";
import { AcpClientDriver, McpClientDriver } from "./protocol-clients.js";
import { SqliteDriver } from "./sqlite.js";
import { PlistDriver } from "./plist.js";

export * from "./core.js";
export * from "./local.js";
export * from "./l4-plugins.js";
export * from "./network.js";
export * from "./protocol-clients.js";
export * from "./sqlite.js";
export * from "./sqlite-schema.js";
export * from "./plist.js";

export class DriverDispatcher {
  private readonly exec = new ExecDriver();
  private readonly net = new HttpWsDriver();
  private readonly cdp = new CdpDriver();
  private readonly os = new OsAutomationDriver();
  private readonly mcp = new McpClientDriver();
  private readonly acp = new AcpClientDriver();
  private readonly script = new ScriptHookDriver();
  private readonly sqlite = new SqliteDriver();
  private readonly plist = new PlistDriver();
  private readonly hook: L4HookDriver;
  private readonly sessionPool = new DriverSessionManager();

  constructor(readonly plugins = new L4PluginRegistry()) { this.hook = new L4HookDriver(plugins); }
  async close(): Promise<void> { await this.sessionPool.close(); }

  async executeCapability(pkg: ConnectPackage, capabilityId: string, args: unknown = {},
    ctx: DriverExecutionContext = {}): Promise<DriverExecutionResult> {
    const start = performance.now();
    try {
      let cap = pkg.capabilities.find(c => c.id === capabilityId);
      if (!cap) throw new Error("Unknown capability: " + capabilityId);
      const context = { ...ctx, sessionPool: ctx.dryRun ? undefined : ctx.sessionPool };
      if (cap.binding.type === "pipeline") {
        context.signal = deadline(context);
        // Validate the entire graph before invoking any step, even for direct library callers.
        const packages = resolvePipelinePackages(pkg, capabilityId, context.resolvePackage);
        pkg = packages.get(pkg.id)!;
        context.resolvePackage = id => packages.get(id);
        cap = pkg.capabilities.find(c => c.id === capabilityId)!;
      }
      const result = await this.dispatch(pkg, cap, args, context);
      return { ...result, durationMs: performance.now() - start, dryRun: ctx.dryRun || undefined };
    } catch (error) {
      return { ok: false, output: null, error: errorMessage(error), durationMs: performance.now() - start,
        dryRun: ctx.dryRun || undefined, evidenceUsed: undefined };
    }
  }

  private async dispatch(pkg: ConnectPackage, cap: Capability, args: unknown, context: DriverExecutionContext,
    unresolved: readonly string[] = []): Promise<DriverOutcome & { evidenceUsed?: Evidence[] }> {
    const binding = cap.binding;
    try {
      const input = unresolved.length ? args as Inputs : validateCapabilityInput(cap, args);
      if (binding.type === "pipeline") return await this.pipeline(pkg, cap, binding, input, context, unresolved);
      if (!context.dryRun && !context.sessionPool && pkg.sessionStrategy === "daemon-pooled") {
        context = { ...context, sessionPool: this.sessionPool };
      }
      let outcome: DriverOutcome;
      switch (binding.type) {
        case "exec": outcome = await this.exec.execute(binding, input, context, cap.inputSchema); break;
        case "http":
        case "ws": outcome = await this.net.execute(binding, input, context, cap.inputSchema); break;
        case "cdp": outcome = await this.cdp.execute(binding, input, context); break;
        case "applescript":
        case "os-ax": outcome = await this.os.execute(binding, input, context, cap.inputSchema); break;
        case "mcp-client": outcome = await this.mcp.execute(binding, input, context); break;
        case "acp-client": outcome = await this.acp.execute(binding, input, context); break;
        case "script": outcome = await this.script.execute(binding, input, context); break;
        case "sqlite":
          if (cap.safetyLevel === "read-only" && binding.mode === "read-write") {
            throw new Error("Read-only capabilities cannot open SQLite in read-write mode");
          }
          outcome = await this.sqlite.execute(binding, input, context); break;
        case "plist":
          if (cap.safetyLevel === "read-only" && (binding.mode === "read-write" || binding.operation === "set" || binding.operation === "delete")) {
            return { ok: false, output: null, error: "Read-only capabilities cannot use a write-enabled plist binding" };
          }
          outcome = await this.plist.execute(binding, input, context); break;
        case "l4-hook": outcome = await this.hook.execute(binding, input, context, cap); break;
        default: throw new Error("Unknown driver type");
      }
      return { ...outcome, evidenceUsed: outcome.ok && !context.dryRun ? cap.evidence : undefined };
    } catch (error) {
      if (unresolved.length && binding.type !== "pipeline" && !context.signal?.aborted) {
        return { ok: true, output: { driver: binding.type, deferred: true, unresolved, message: errorMessage(error) } };
      }
      return { ok: false, output: null, error: errorMessage(error), evidenceUsed: undefined };
    }
  }

  private async pipeline(pkg: ConnectPackage, cap: Capability, binding: Binding<"pipeline">, input: Inputs,
    context: DriverExecutionContext, inherited: readonly string[]): Promise<DriverOutcome & { evidenceUsed?: Evidence[] }> {
    const steps: Inputs = Object.create(null);
    const completedSteps: string[] = [];
    const skippedSteps: string[] = [];
    const evidence = new Map<string, Evidence>();
    const collect = (items: readonly Evidence[]) => {
      for (const item of items) {
        const key = JSON.stringify([item.layer, item.source, item.locator]);
        if (!evidence.has(key)) evidence.set(key, item);
      }
    };
    if (!context.dryRun) collect(cap.evidence);
    let lastOutput: unknown;
    const marker = (reference: string) => "EC_PREVIEW(" + reference + ")";
    const inheritedMarkers = new Set(inherited.map(marker));
    const previewFor = (unresolved: Set<string>): PipelinePreview | undefined => context.dryRun ? {
      stepOutput(reference) { unresolved.add(reference); return marker(reference); },
      isPlaceholder(value) { return typeof value === "string" && inheritedMarkers.has(value); },
    } : undefined;
    for (const step of binding.steps) {
      let failure: string;
      try {
        context.signal?.throwIfAborted();
        const unresolved = new Set<string>();
        if (step.when) {
          const decision = evaluatePipelineCondition(step.when, input, steps, previewFor(unresolved));
          if (decision === "skipped") { skippedSteps.push(step.id); continue; }
          if (decision === "deferred") unresolved.add(step.when.path);
        }
        const args = resolvePipelineStepArgs(step.argsTemplate, input, steps, previewFor(unresolved));
        if (inherited.length) {
          const rendered = JSON.stringify(args);
          for (const reference of inherited) if (rendered.includes(marker(reference))) unresolved.add(reference);
        }
        const targetPackage = step.packageId === undefined || step.packageId === pkg.id ? pkg : context.resolvePackage?.(step.packageId);
        if (!targetPackage) throw new Error("Missing pipeline package: " + step.packageId);
        const target = targetPackage.capabilities.find(item => item.id === step.capabilityId)!;
        // Yield before descending so a long, valid DAG does not grow the JS call stack.
        await Promise.resolve();
        context.signal?.throwIfAborted();
        const result = await this.dispatch(targetPackage, target, args, context, [...unresolved]);
        if (result.ok) {
          lastOutput = steps[step.id] = result.output;
          completedSteps.push(step.id);
          collect(result.evidenceUsed ?? []);
          continue;
        }
        failure = result.error ?? "Capability failed";
      } catch (error) { failure = errorMessage(error); }
      return { ok: false, error: "Pipeline failed at step '" + step.id + "': " + failure,
        output: { completedSteps, failedStep: step.id } };
    }
    const skipped = skippedSteps.length ? { skippedSteps } : {};
    if (binding.outputTemplate !== undefined) {
      try {
        const projected = resolvePipelineValue(binding.outputTemplate, input, steps, previewFor(new Set()));
        return { ok: true, output: { steps, ...skipped, lastOutput: projected, projected }, evidenceUsed: [...evidence.values()] };
      } catch (error) {
        return { ok: false, error: "Pipeline output projection failed: " + errorMessage(error), output: { completedSteps, ...skipped } };
      }
    }
    return { ok: true, output: { steps, ...skipped, lastOutput }, evidenceUsed: [...evidence.values()] };
  }
}

export async function executeCapability(pkg: ConnectPackage, capabilityId: string, args: unknown = {},
  ctx: DriverExecutionContext = {}): Promise<DriverExecutionResult> {
  const dispatcher = new DriverDispatcher();
  try { return await dispatcher.executeCapability(pkg, capabilityId, args, ctx); }
  finally { await dispatcher.close(); }
}
