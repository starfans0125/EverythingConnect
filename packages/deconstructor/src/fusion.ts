import { capabilityId, type Capability, type Evidence, type EvidenceLayer, type SafetyLevel } from "@everything-connect/ir";

export type CapabilityTier = "direct" | "scriptable" | "bridge" | "ui-automation" | "metadata";

export interface CapabilityScore {
  capabilityId: string;
  score: number;
  tier: CapabilityTier;
  reasons: string[];
}

export interface ConversionSummary {
  totalCapabilities: number;
  deduplicatedCount: number;
  readinessScore: number;
  byDriver: Record<string, number>;
  byLayer: Record<string, number>;
  bySafety: Record<SafetyLevel, number>;
  byTier: Record<CapabilityTier, number>;
  highlights: { id: string; name: string; driver: string; score: number; tier: CapabilityTier }[];
  recommendations: string[];
}

export interface CapabilityFusionResult {
  capabilities: Capability[];
  scores: CapabilityScore[];
  summary: ConversionSummary;
}

const driverBaseScore: Record<Capability["binding"]["type"], { score: number; tier: CapabilityTier }> = {
  "mcp-client": { score: 0.96, tier: "direct" },
  "acp-client": { score: 0.94, tier: "direct" },
  http: { score: 0.93, tier: "direct" },
  jsonl: { score: 0.93, tier: "direct" },
  ws: { score: 0.9, tier: "direct" },
  sqlite: { score: 0.92, tier: "direct" },
  plist: { score: 0.91, tier: "direct" },
  exec: { score: 0.89, tier: "direct" },
  pipeline: { score: 0.9, tier: "direct" },
  script: { score: 0.85, tier: "scriptable" },
  pty: { score: 0.84, tier: "scriptable" },
  applescript: { score: 0.82, tier: "scriptable" },
  cdp: { score: 0.74, tier: "bridge" },
  "os-ax": { score: 0.64, tier: "ui-automation" },
  "l4-hook": { score: 0.5, tier: "metadata" },
};

const layerWeight: Record<EvidenceLayer, number> = {
  "L0-PROTOCOL": 0.08,
  "L1-SYSTEM": 0.06,
  "L2-ELECTRON": 0.04,
  "L3-UI-AX": 0.02,
  "L4-BINARY": 0.01,
};

export function scoreCapability(cap: Capability): CapabilityScore {
  const base = driverBaseScore[cap.binding.type] ?? { score: 0.5, tier: "metadata" as const };
  let score = base.score;
  const reasons: string[] = [cap.binding.type + " binding (" + base.tier + ")"];

  if (cap.evidence.length) {
    const bestEv = cap.evidence.reduce((best, item) => item.confidence > best.confidence ? item : best, cap.evidence[0]);
    score += (bestEv.confidence - 0.8) * 0.1 + (layerWeight[bestEv.layer] ?? 0);
    reasons.push("evidence " + bestEv.layer + " (" + Math.round(bestEv.confidence * 100) + "%)");
  }
  if (cap.safetyLevel === "read-only") {
    score += 0.03;
    reasons.push("read-only safe");
  }
  const propCount = cap.inputSchema.properties && typeof cap.inputSchema.properties === "object"
    ? Object.keys(cap.inputSchema.properties).length : 0;
  if (propCount > 0) {
    score += 0.02;
    reasons.push(propCount + " typed input parameter(s)");
  }
  if (cap.binding.type === "os-ax" && (cap.binding.action === "AXSnapshot" || cap.binding.action === "AXFind" ||
      cap.binding.action === "AXReadWindowText" || cap.binding.action === "AXMenuClick" ||
      cap.binding.action === "AXClickText" || cap.binding.action === "AXFillField" ||
      cap.binding.action === "AXWaitFor" || cap.binding.action === "AXWindowAction" ||
      cap.binding.action === "OCRReadWindow" || cap.binding.action === "OCRClickText" || cap.binding.action === "OCRFillText")) {
    score += 0.14;
    reasons.push("resilient dynamic UI control");
  }
  if (cap.binding.type === "cdp" && cap.binding.targetPort !== undefined) {
    score += 0.06;
    reasons.push("bound to active CDP port");
  }
  const bounded = Math.round(Math.max(0.05, Math.min(1, score)) * 1000) / 1000;
  return { capabilityId: cap.id, score: bounded, tier: base.tier, reasons };
}

function schemaConstraintSignature(cap: Capability): string {
  const props = cap.inputSchema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return "";
  return JSON.stringify(Object.keys(props).sort().map(key => {
    const rule = (props as Record<string, unknown>)[key];
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return [key];
    const r = rule as Record<string, unknown>;
    return [key, r.type ?? null, r.pattern ?? null, r.enum ?? null, r.const ?? null];
  }));
}

function bindingFingerprint(cap: Capability): string {
  const b = cap.binding;
  const sig = schemaConstraintSignature(cap);
  switch (b.type) {
    case "exec": return JSON.stringify(["exec", b.binary, b.argsTemplate, b.cwd ?? "", b.stdinParam ?? "", sig]);
    case "jsonl": return JSON.stringify(["jsonl", b.command, b.args ?? [], b.requestTemplate, sig]);
    case "pty": return JSON.stringify(["pty", b.command, b.args ?? [], b.inputTemplate, sig]);
    case "http": return JSON.stringify(["http", b.method.toUpperCase(), b.urlTemplate, b.bodyTemplate ?? null, sig]);
    case "sqlite": return JSON.stringify(["sqlite", b.dbPath, b.sql, b.params ?? [], sig]);
    case "plist": return JSON.stringify(["plist", b.plistPath, b.operation ?? "", b.keyPath ?? "", sig]);
    case "os-ax": return JSON.stringify(["os-ax", b.bundleId, b.selectorPath, b.action, b.staticValue ?? "", b.queryParam ?? "", b.timeoutParam ?? "", sig]);
    case "cdp": return JSON.stringify(["cdp", b.targetPort ?? 0, b.targetUrlPattern ?? "", b.expressionTemplate, sig]);
    case "applescript": return JSON.stringify(["applescript", b.language, b.scriptTemplate, sig]);
    case "mcp-client": return JSON.stringify(["mcp", b.transport, b.endpoint, b.toolName]);
    case "acp-client": return JSON.stringify(["acp", b.command, b.mode, b.commandName ?? ""]);
    default: return JSON.stringify([b.type, cap.id]);
  }
}

function mergeEvidence(a: readonly Evidence[], b: readonly Evidence[]): Evidence[] {
  const seen = new Set<string>();
  const out: Evidence[] = [];
  for (const item of [...a, ...b]) {
    const key = item.layer + "\0" + item.source + "\0" + item.locator;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** Deduplicate, merge multi-layer evidence, score reliability, and rank capabilities. */
export function fuseCapabilities(rawCapabilities: readonly Capability[],
  options: { maxCapabilities?: number; recommendations?: readonly string[] } = {}): CapabilityFusionResult {
  const byFingerprint = new Map<string, Capability>();
  let deduplicatedCount = 0;

  for (const cap of rawCapabilities) {
    const fp = bindingFingerprint(cap);
    const existing = byFingerprint.get(fp);
    if (!existing) {
      byFingerprint.set(fp, cap);
      continue;
    }
    deduplicatedCount++;
    const existingScore = scoreCapability(existing).score;
    const candidateScore = scoreCapability(cap).score;
    const winner = candidateScore > existingScore ? cap : existing;
    const loser = winner === cap ? existing : cap;
    byFingerprint.set(fp, {
      ...winner,
      description: winner.description.length >= loser.description.length ? winner.description : loser.description,
      evidence: mergeEvidence(winner.evidence, loser.evidence),
    });
  }

  const scored = [...byFingerprint.values()].map(cap => ({ cap, info: scoreCapability(cap) }));
  scored.sort((a, b) => b.info.score - a.info.score || a.cap.id.localeCompare(b.cap.id));
  const limited = options.maxCapabilities ? scored.slice(0, options.maxCapabilities) : scored;

  const usedIds = new Set<string>();
  const capabilities: Capability[] = [];
  const scores: CapabilityScore[] = [];
  for (const { cap, info } of limited) {
    const base = capabilityId(cap.id);
    let id = base;
    for (let suffix = 2; usedIds.has(id); suffix++) id = base + "-" + suffix;
    usedIds.add(id);
    capabilities.push({ ...cap, id });
    scores.push({ ...info, capabilityId: id });
  }

  const byDriver: Record<string, number> = {};
  const byLayer: Record<string, number> = {};
  const bySafety: Record<SafetyLevel, number> = { "read-only": 0, mutating: 0, destructive: 0 };
  const byTier: Record<CapabilityTier, number> = { direct: 0, scriptable: 0, bridge: 0, "ui-automation": 0, metadata: 0 };

  for (let i = 0; i < capabilities.length; i++) {
    const cap = capabilities[i], sc = scores[i];
    byDriver[cap.binding.type] = (byDriver[cap.binding.type] ?? 0) + 1;
    bySafety[cap.safetyLevel]++;
    byTier[sc.tier]++;
    for (const layer of new Set(cap.evidence.map(e => e.layer))) {
      byLayer[layer] = (byLayer[layer] ?? 0) + 1;
    }
  }

  const avgScore = scores.length ? scores.reduce((sum, s) => sum + s.score, 0) / scores.length : 0;
  const coverageBonus = Math.min(0.15, Math.log2(capabilities.length + 1) * 0.03);
  const readinessScore = capabilities.length ? Math.min(100, Math.round((avgScore * 0.85 + coverageBonus) * 100)) : 0;

  const recommendations = [...(options.recommendations ?? [])];
  if (byDriver.cdp && capabilities.some(c => c.binding.type === "cdp" && c.binding.targetPort === undefined)) {
    recommendations.push("Launch the Electron app with --remote-debugging-port=9222 and supply cdpPort to invoke discovered JS bridge methods live.");
  }
  if (!capabilities.length) {
    recommendations.push("No executable interfaces were discovered statically. Run the target app and grant macOS Accessibility permission, or attach SQLite/Plist/CDP sources.");
  }

  return {
    capabilities,
    scores,
    summary: {
      totalCapabilities: capabilities.length,
      deduplicatedCount,
      readinessScore,
      byDriver,
      byLayer,
      bySafety,
      byTier,
      highlights: capabilities.slice(0, 8).map((cap, idx) => ({
        id: cap.id, name: cap.name, driver: cap.binding.type, score: scores[idx].score, tier: scores[idx].tier,
      })),
      recommendations: [...new Set(recommendations)],
    },
  };
}
