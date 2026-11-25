import {
  runAxProbe, type AxMenuDump, type DriverExecutionContext, type RunningApp,
} from "@everything-connect/drivers";
import {
  capabilityId, emptyInput, errorMessage, type Capability, type ConnectPackage,
} from "@everything-connect/ir";
import { evidence } from "./model.js";

export type ConversionProfile = "all" | "native-ui" | "menu-commands" | "data-read" | "automation" | "cli-only";

export interface GoalPlanStep {
  id: string;
  capabilityId: string;
  args: Record<string, string | number | boolean>;
  summary: string;
}

export interface GoalPlanResult {
  goal: string;
  matchedCapabilityIds: string[];
  steps: GoalPlanStep[];
  pipelineCapability?: Capability;
}

export interface NativeControlReadiness {
  bundleId?: string;
  accessibilityTrusted: boolean | null;
  running: boolean;
  pid?: number;
  canInspectUi: boolean;
  interactiveElementCount: number;
  canControlMenus: boolean;
  menuCommandCount: number;
  canReadWindowText: boolean;
  textEntryCount: number;
  windowCount: number;
  canSendInput: boolean;
  hasScripting: boolean;
  hasElectronCdp: boolean;
  hasEmbeddedCli: boolean;
  guaranteedNativeControl: boolean;
  diagnostics: string[];
}

export function filterCapabilitiesByProfile(capabilities: readonly Capability[], profile: ConversionProfile): Capability[] {
  if (profile === "all") return [...capabilities];
  const filtered = capabilities.filter(cap => {
    switch (profile) {
      case "native-ui":
        return cap.binding.type === "os-ax" || cap.binding.type === "applescript" ||
          cap.id === "app-activate" || cap.id === "open-document" || cap.id.startsWith("open-");
      case "menu-commands":
        return cap.id.startsWith("menu-") || cap.id === "ax-menu-click" || cap.id === "ax-read-window-text" ||
          cap.id === "ax-key-combo" || cap.id === "app-activate";
      case "data-read":
        return cap.safetyLevel === "read-only";
      case "automation":
        return cap.binding.type === "os-ax" || cap.binding.type === "applescript" || cap.binding.type === "exec" ||
          cap.binding.type === "cdp" || cap.binding.type === "pipeline" || cap.binding.type === "http";
      case "cli-only":
        return cap.binding.type === "exec";
      default:
        return true;
    }
  });
  return filtered.length ? filtered : [...capabilities];
}

const intentSynonyms: readonly { group: string; patterns: RegExp[]; capBoost: RegExp }[] = [
  {
    group: "read-window",
    patterns: [/读取|查看|获取|文本|内容|界面|屏幕|read|text|content|inspect|screen|window/i],
    capBoost: /ax-read-window-text|ax-snapshot-ui|ax-find-ui|list|read|get/i,
  },
  {
    group: "click",
    patterns: [/点击|按下|触发|按钮|click|press|tap|button/i],
    capBoost: /ax-click-by-text|ax-click-element|^ax-/i,
  },
  {
    group: "menu",
    patterns: [/菜单|menu/i],
    capBoost: /^menu-|ax-menu-click/i,
  },
  {
    group: "fill",
    patterns: [/输入|填写|写入|键入|type|fill|enter|input|write|set/i],
    capBoost: /ax-fill-field|ax-type-text|ax-set-/i,
  },
  {
    group: "shortcut",
    patterns: [/快捷键|按键|组合键|shortcut|hotkey|key|combo|cmd\+|ctrl\+/i],
    capBoost: /ax-key-combo/i,
  },
  {
    group: "wait",
    patterns: [/等待|wait|until|appear/i],
    capBoost: /ax-wait-for/i,
  },
  {
    group: "window",
    patterns: [/窗口|聚焦|置顶|最小化|关闭|window|focus|raise|minimize|close/i],
    capBoost: /ax-window-action|app-activate/i,
  },
  {
    group: "data",
    patterns: [/数据库|表|查询|配置|sqlite|sql|table|query|plist|config|setting/i],
    capBoost: /sqlite|table|plist|pref|query|list_tables/i,
  },
  {
    group: "open",
    patterns: [/打开|启动|激活|launch|open|activate|cdp|debug/i],
    capBoost: /app-activate|open-|launch-with-cdp/i,
  },
];

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith("“") && s.endsWith("”")) || (s.startsWith("「") && s.endsWith("」"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function splitGoalClauses(goal: string): string[] {
  return goal
    .split(/(?:\s*(?:然后|接着|再|并且|并|之后|->|=>|;|；|\n|\band\s+then\b|\bthen\b)\s*)+/i)
    .map(part => part.trim())
    .filter(Boolean)
    .slice(0, 12);
}

/**
 * Deterministic zero-AI requirement compiler:
 * 1) Ranks matching capabilities by bilingual intent & token overlap.
 * 2) Compiles explicit single or chained human instructions into an executable ConnectIR pipeline without any LLM.
 */
export function compileDeterministicGoal(goal: string, capabilities: readonly Capability[]): GoalPlanResult {
  const trimmed = goal.trim();
  const byId = new Map(capabilities.map(cap => [cap.id, cap]));
  const hasCap = (id: string) => byId.has(id);

  // 1. Score & rank matching capabilities deterministically
  const lowerGoal = trimmed.toLowerCase();
  const words = [...new Set(lowerGoal.split(/[\s,，。.;；:：>'"“”「」()（）/]+/).filter(w => w.length >= 2))];
  const scored = capabilities.map(cap => {
    let score = 0;
    const hay = (cap.id + " " + cap.name + " " + cap.description).toLowerCase();
    for (const w of words) if (hay.includes(w)) score += 3;
    for (const syn of intentSynonyms) {
      if (syn.patterns.some(p => p.test(trimmed)) && syn.capBoost.test(cap.id + " " + cap.name)) score += 5;
    }
    return { cap, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score || a.cap.id.localeCompare(b.cap.id));

  // 2. Parse explicit action clauses into deterministic native control steps
  const steps: GoalPlanStep[] = [];
  const clauses = splitGoalClauses(trimmed);
  for (const clause of clauses) {
    const stepId = "step_" + (steps.length + 1);

    // Clause A: Menu click ("点击菜单 File > New" | "menu Fixture > Increment" | "File > New")
    const menuMatch = /^(?:(?:点击|打开|执行)?菜单\s*|click\s+menu\s+|menu\s+)?([^\r\n>]+?\s*>\s*[^\r\n>]+(?:\s*>\s*[^\r\n>]+)?)$/i.exec(clause);
    if (menuMatch && hasCap("ax-menu-click")) {
      const menuPath = stripQuotes(menuMatch[1]);
      // Prefer an exact auto-discovered menu-* capability if one exists!
      const exactMenu = capabilities.find(c => c.binding.type === "os-ax" && c.binding.action === "AXMenuClick" &&
        c.binding.staticValue?.toLowerCase() === menuPath.toLowerCase());
      if (exactMenu) {
        steps.push({ id: stepId, capabilityId: exactMenu.id, args: {}, summary: "Invoke menu '" + menuPath + "'" });
      } else {
        steps.push({ id: stepId, capabilityId: "ax-menu-click", args: { menuPath }, summary: "Click menu '" + menuPath + "'" });
      }
      continue;
    }

    // Clause B: Fill / Type into field
    // CN: "在 note-field 输入 hello" / "向 note-field 填写 hello" / "输入 hello 到 note-field"
    // EN: "fill note-field with hello" / "type hello into note-field"
    const cnInField = /^(?:在|向|往)\s*(.+?)\s*(?:中|里)?(?:输入|填写|键入|写入)\s+(.+)$/i.exec(clause);
    const cnValToField = /^(?:输入|填写|键入|写入)\s+(.+?)\s*(?:到|至)\s+(.+)$/i.exec(clause);
    const enFill = /^(?:fill|set)\s+(.+?)\s+(?:with|to|=)\s+(.+)$/i.exec(clause);
    const enType = /^(?:type|enter|input|write)\s+(.+?)\s+(?:into|in|to)\s+(.+)$/i.exec(clause);
    if ((cnInField || cnValToField || enFill || enType) && hasCap("ax-fill-field")) {
      const query = stripQuotes(cnInField ? cnInField[1] : cnValToField ? cnValToField[2] : enFill ? enFill[1] : enType![2]);
      const text = stripQuotes(cnInField ? cnInField[2] : cnValToField ? cnValToField[1] : enFill ? enFill[2] : enType![1]);
      if (query && text) {
        steps.push({ id: stepId, capabilityId: "ax-fill-field", args: { query, text }, summary: "Fill field '" + query + "'" });
        continue;
      }
    }

    // Clause C: Keyboard shortcut ("按快捷键 cmd+k" | "shortcut cmd+n" | "press cmd+shift+p")
    const keyMatch = /^(?:(?:按|发送)?(?:快捷键|组合键|按键)\s*|(?:press|send|key|shortcut|hotkey)\s+)((?:(?:cmd|command|meta|shift|alt|opt|option|ctrl|control)\+)*[a-z0-9]+)$/i.exec(clause);
    if (keyMatch && hasCap("ax-key-combo")) {
      const combo = keyMatch[1].toLowerCase();
      steps.push({ id: stepId, capabilityId: "ax-key-combo", args: { combo }, summary: "Send shortcut '" + combo + "'" });
      continue;
    }

    // Clause D: Wait for UI element or text ("等待 count:3" | "wait for Done")
    const waitMatch = /^(?:等待|wait(?:\s+for)?)\s+(.+)$/i.exec(clause);
    if (waitMatch && hasCap("ax-wait-for")) {
      const query = stripQuotes(waitMatch[1]);
      if (query) {
        steps.push({ id: stepId, capabilityId: "ax-wait-for", args: { query, timeoutMs: 5000 }, summary: "Wait for '" + query + "'" });
        continue;
      }
    }

    // Clause E: Window operations ("聚焦窗口" | "最小化窗口" | "关闭窗口" | "focus window" | "list windows")
    const winMatch = /^(?:(聚焦|激活|置顶|最小化|关闭|列出)\s*窗口|(focus|raise|minimize|close|list)\s+windows?)$/i.exec(clause);
    if (winMatch && hasCap("ax-window-action")) {
      const token = (winMatch[1] ?? winMatch[2]).toLowerCase();
      const op = token === "聚焦" || token === "激活" || token === "focus" ? "focus"
        : token === "置顶" || token === "raise" ? "raise"
        : token === "最小化" || token === "minimize" ? "minimize"
        : token === "关闭" || token === "close" ? "close" : "list";
      steps.push({ id: stepId, capabilityId: "ax-window-action", args: { operation: op }, summary: "Window action '" + op + "'" });
      continue;
    }

    // Clause F: Activate / launch app ("启动应用" | "激活应用" | "activate" | "launch")
    if (/^(?:启动|打开|激活)(?:应用|软件)?$|^(?:activate|launch|open\s+app)$/i.test(clause) && hasCap("app-activate")) {
      steps.push({ id: stepId, capabilityId: "app-activate", args: {}, summary: "Activate application" });
      continue;
    }

    // Clause G: Read window text ("读取窗口文本" | "读取文本" | "read window" | "read window text" | "read text")
    if (/^(?:读取|获取|查看)(?:窗口|界面|当前)(?:文本|文字|内容)?$|^(?:读取|获取|查看)(?:文本|文字|内容)$|^(?:read|get)\s+(?:window(?:\s+(?:text|content))?|text|content)$/i.test(clause) &&
        hasCap("ax-read-window-text")) {
      steps.push({ id: stepId, capabilityId: "ax-read-window-text", args: {}, summary: "Read visible window text" });
      continue;
    }

    // Clause H: Snapshot UI ("抓取界面" | "查看控件" | "snapshot ui")
    if (/^(?:抓取|扫描|查看|列出)(?:界面|控件|元素|ui)$|^(?:snapshot|inspect)\s*(?:ui|elements?)?$/i.test(clause) &&
        hasCap("ax-snapshot-ui")) {
      steps.push({ id: stepId, capabilityId: "ax-snapshot-ui", args: {}, summary: "Snapshot visible UI elements" });
      continue;
    }

    // Clause I: Click by text ("点击 Add One" | "点击按钮 Save" | "click Add One")
    const clickMatch = /^(?:点击(?:按钮|控件|元素)?\s*|click(?:\s+button)?\s+)(.+)$/i.exec(clause);
    if (clickMatch && hasCap("ax-click-by-text")) {
      const query = stripQuotes(clickMatch[1]);
      if (query) {
        steps.push({ id: stepId, capabilityId: "ax-click-by-text", args: { query }, summary: "Click '" + query + "'" });
        continue;
      }
    }

    // Clause J: Direct exact capability ID or zero-arg menu title match
    const direct = capabilities.find(c =>
      (c.id.toLowerCase() === clause.toLowerCase() || c.name.toLowerCase() === clause.toLowerCase()) &&
      (!(Array.isArray(c.inputSchema.required)) || c.inputSchema.required.length === 0));
    if (direct) {
      steps.push({ id: stepId, capabilityId: direct.id, args: {}, summary: "Execute " + direct.name });
    }
  }

  let pipelineCapability: Capability | undefined;
  if (steps.length > 0) {
    const worstSafety = steps.reduce<Capability["safetyLevel"]>((acc, step) => {
      const cap = byId.get(step.capabilityId);
      if (!cap) return acc;
      if (cap.safetyLevel === "destructive" || acc === "destructive") return "destructive";
      if (cap.safetyLevel === "mutating" || acc === "mutating") return "mutating";
      return "read-only";
    }, "read-only");
    const baseGoalId = "goal-" + capabilityId(trimmed.slice(0, 40).toLowerCase() || "workflow");
    let goalId = baseGoalId;
    for (let suffix = 2; byId.has(goalId); suffix++) goalId = baseGoalId + "-" + suffix;
    pipelineCapability = {
      id: goalId,
      name: "Goal workflow: " + trimmed.slice(0, 72),
      description: "Deterministic multi-step workflow compiled without AI for requirement: " + trimmed,
      safetyLevel: worstSafety,
      inputSchema: emptyInput,
      binding: {
        type: "pipeline",
        steps: steps.map(s => ({
          id: s.id,
          capabilityId: s.capabilityId,
          ...(Object.keys(s.args).length ? { argsTemplate: s.args } : {}),
        })),
      },
      evidence: [evidence("L3-UI-AX", "deterministic-goal-compiler", "goal:" + trimmed.slice(0, 120), 0.95,
        "Deterministically compiled into " + steps.length + " verified native step(s) without LLM")],
    };
  }

  return {
    goal: trimmed,
    matchedCapabilityIds: scored.slice(0, 20).map(item => item.cap.id),
    steps,
    pipelineCapability,
  };
}

/**
 * Live read-only native control verifier: proves whether the target macOS application
 * can actually be inspected and controlled natively right now without mutating user state.
 */
export async function verifyNativeControl(pkg: ConnectPackage, ctx: DriverExecutionContext = {}): Promise<NativeControlReadiness> {
  const axBinding = pkg.capabilities.find(c => c.binding.type === "os-ax")?.binding;
  const bundleId = pkg.targetApp?.bundleId ?? (axBinding?.type === "os-ax" ? axBinding.bundleId : undefined);
  const hasScripting = pkg.capabilities.some(c => c.binding.type === "applescript");
  const hasElectronCdp = pkg.capabilities.some(c => c.binding.type === "cdp" && c.binding.targetPort !== undefined);
  const hasEmbeddedCli = pkg.capabilities.some(c => c.binding.type === "exec" && c.id !== "app-activate" &&
    !c.id.startsWith("open-") && c.id !== "launch-with-cdp");

  const readiness: NativeControlReadiness = {
    bundleId,
    accessibilityTrusted: null,
    running: false,
    canInspectUi: false,
    interactiveElementCount: 0,
    canControlMenus: false,
    menuCommandCount: 0,
    canReadWindowText: false,
    textEntryCount: 0,
    windowCount: 0,
    canSendInput: false,
    hasScripting,
    hasElectronCdp,
    hasEmbeddedCli,
    guaranteedNativeControl: false,
    diagnostics: [],
  };

  if (process.platform !== "darwin") {
    readiness.diagnostics.push("macOS native Accessibility verification requires darwin");
    readiness.guaranteedNativeControl = hasEmbeddedCli || hasElectronCdp;
    return readiness;
  }
  if (!bundleId) {
    readiness.diagnostics.push("Package has no macOS bundleId; native GUI control is unavailable");
    readiness.guaranteedNativeControl = hasEmbeddedCli || hasElectronCdp;
    return readiness;
  }

  const probeCtx: DriverExecutionContext = { ...ctx, timeoutMs: Math.min(ctx.timeoutMs ?? 8000, 10_000) };
  try {
    const perm = await runAxProbe<{ trusted: boolean }>("check-permission", [], probeCtx);
    if (perm.ok && typeof perm.output?.trusted === "boolean") {
      readiness.accessibilityTrusted = perm.output.trusted;
    } else {
      readiness.diagnostics.push("Unable to check Accessibility permission: " + (perm.error ?? "unknown error"));
    }

    const apps = await runAxProbe<RunningApp[]>("list-apps", [], probeCtx);
    const match = apps.ok && Array.isArray(apps.output)
      ? apps.output.find(app => app.bundleId === bundleId)
      : undefined;
    if (match) {
      readiness.running = true;
      readiness.pid = match.pid;
    } else {
      readiness.diagnostics.push("Target application '" + bundleId + "' is not currently running (use --launch / launchIfNeeded to start it automatically)");
    }

    if (readiness.accessibilityTrusted === false) {
      readiness.diagnostics.push("macOS Accessibility permission is not granted; grant permission in System Settings > Privacy & Security > Accessibility");
    }

    if (readiness.accessibilityTrusted === true && readiness.running) {
      readiness.canSendInput = true;
      const [snap, menus, winText, winList] = await Promise.all([
        runAxProbe<{ count?: number; elements?: unknown[] }>("perform", [
          "--bundle-id", bundleId, "--selector", "AXApplication", "--action", "AXSnapshot",
        ], probeCtx).catch(() => ({ ok: false as const, output: null, error: "AXSnapshot failed" })),
        runAxProbe<AxMenuDump>("dump-menus", ["--bundle-id", bundleId, "--max-items", "120"], probeCtx)
          .catch(() => ({ ok: false as const, output: null, error: "dump-menus failed" })),
        runAxProbe<{ count?: number; texts?: unknown[] }>("perform", [
          "--bundle-id", bundleId, "--selector", "AXApplication", "--action", "AXReadWindowText",
        ], probeCtx).catch(() => ({ ok: false as const, output: null, error: "AXReadWindowText failed" })),
        runAxProbe<{ count?: number; windows?: unknown[] }>("perform", [
          "--bundle-id", bundleId, "--selector", "AXApplication", "--action", "AXWindowAction", "--value", "list",
        ], probeCtx).catch(() => ({ ok: false as const, output: null, error: "AXWindowAction failed" })),
      ]);

      if (snap.ok && snap.output) {
        readiness.canInspectUi = true;
        readiness.interactiveElementCount = snap.output.count ?? snap.output.elements?.length ?? 0;
      }
      if (menus.ok && menus.output) {
        readiness.menuCommandCount = menus.output.count ?? menus.output.items?.length ?? 0;
        readiness.canControlMenus = readiness.menuCommandCount > 0;
      }
      if (winText.ok && winText.output) {
        readiness.canReadWindowText = true;
        readiness.textEntryCount = winText.output.count ?? winText.output.texts?.length ?? 0;
      }
      if (winList.ok && winList.output) {
        readiness.windowCount = winList.output.count ?? winList.output.windows?.length ?? 0;
      }
      readiness.guaranteedNativeControl = readiness.canInspectUi || readiness.canControlMenus || readiness.windowCount > 0;
      if (!readiness.guaranteedNativeControl) {
        readiness.diagnostics.push("Application is running but exposed no Accessibility windows or menus yet");
      }
    }
  } catch (error) {
    readiness.diagnostics.push("Native control probe error: " + errorMessage(error));
  }

  return readiness;
}
