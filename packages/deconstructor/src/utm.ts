import { accessSync, constants, existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { PlistDriver, runFile, type DriverExecutionContext } from "@everything-connect/drivers";
import {
  capabilityId, emptyInput, validateConnectPackage,
  type Capability, type ConnectPackage, type Evidence,
} from "@everything-connect/ir";
import { evidence } from "./model.js";

export interface UtmDriveInfo {
  id: string;
  interface: string;
  imageName?: string;
  imageType?: string;
  readOnly: boolean;
}

export interface UtmNetworkInfo {
  mode: string;
  hardware?: string;
  macAddress?: string;
  isolateFromHost: boolean;
  portForwards: Array<{ protocol?: string; hostPort?: number; guestPort?: number }>;
}

export interface UtmVmMetadata {
  bundlePath: string;
  configPlistPath: string;
  uuid: string;
  name: string;
  backend: string;
  configurationVersion: number;
  architecture?: string;
  targetMachine?: string;
  cpuCount?: number;
  memoryMib?: number;
  uefiBoot: boolean;
  tpmDevice: boolean;
  hypervisor: boolean;
  directoryShareMode?: string;
  clipboardSharing: boolean;
  drives: UtmDriveInfo[];
  networks: UtmNetworkInfo[];
  hasScreenshot: boolean;
  warnings: string[];
}

export interface LiveUtmGuest {
  pid: number;
  uuid?: string;
  name?: string;
  architecture?: string;
  memoryMib?: number;
  macAddress?: string;
  dhcpIp?: string;
  dhcpHostname?: string;
  guestAgentConfigured: boolean;
  webdavConfigured: boolean;
  utmAppPath?: string;
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Parse macOS `/var/db/dhcpd_leases` blocks into MAC -> `{ ip, hostname }` entries. */
export function parseDhcpdLeases(raw: string): Map<string, { ip: string; name?: string }> {
  const map = new Map<string, { ip: string; name?: string }>();
  for (const block of raw.matchAll(/\{([^{}]*)\}/g)) {
    const body = block[1];
    const ip = /^\s*ip_address\s*=\s*(\S+)\s*$/m.exec(body)?.[1];
    const hw = /^\s*hw_address\s*=\s*\d+,([0-9a-f:]+)\s*$/im.exec(body)?.[1];
    const name = /^\s*name\s*=\s*(.+?)\s*$/m.exec(body)?.[1];
    if (ip && hw) {
      const normalizedMac = hw.split(":").map(part => part.padStart(2, "0").toLowerCase()).join(":");
      if (!map.has(normalizedMac)) {
        map.set(normalizedMac, { ip, ...(name ? { name } : {}) });
      }
    }
  }
  return map;
}

/** Locate `utmctl` across standard install roots, mounted `/Volumes/UTM`, PATH, Spotlight, or running `UTM.app` processes. */
export async function resolveUtmCtlPath(ctx: DriverExecutionContext = {}): Promise<string | undefined> {
  const check = (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined;
    try {
      accessSync(candidate, process.platform === "win32" ? constants.R_OK : constants.X_OK);
      return candidate;
    } catch {
      return undefined;
    }
  };

  const explicit = check(process.env.EC_UTMCTL_PATH);
  if (explicit) return explicit;

  const staticCandidates = [
    "/Applications/UTM.app/Contents/MacOS/utmctl",
    join(homedir(), "Applications", "UTM.app", "Contents", "MacOS", "utmctl"),
    "/Volumes/UTM/UTM.app/Contents/MacOS/utmctl",
    ...((process.env.PATH ?? "").split(delimiter).filter(Boolean).map(dir => resolve(dir, "utmctl"))),
  ];
  for (const c of staticCandidates) {
    const hit = check(c);
    if (hit) return hit;
  }

  if (process.platform !== "darwin") return undefined;

  // Check running UTM.app processes first (works even when UTM.app lives on an external drive)
  const psRes = await runFile("/bin/ps", ["-axo", "args="], { ...ctx, timeoutMs: 3000 }).catch(() => undefined);
  if (psRes?.ok && psRes.rawText) {
    for (const line of psRes.rawText.split(/\r?\n/)) {
      const appMatch = /^(.*?\/UTM\.app)\/Contents\//.exec(line.trim());
      if (appMatch) {
        const hit = check(join(appMatch[1], "Contents", "MacOS", "utmctl"));
        if (hit) return hit;
      }
    }
  }

  // Fallback to Spotlight mdfind
  const md = await runFile("/usr/bin/mdfind", ["kMDItemCFBundleIdentifier == 'com.utmapp.UTM'"], { ...ctx, timeoutMs: 3000 }).catch(() => undefined);
  if (md?.ok && md.rawText) {
    for (const appDir of md.rawText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      const hit = check(join(appDir, "Contents", "MacOS", "utmctl"));
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * Discover live running UTM QEMU virtual machines directly from host process arguments and DHCP leases.
 * Works reliably even when `utmctl list` is blocked by macOS AppleEvents TCC (`OSStatus -1743`)!
 */
export async function discoverLiveUtmGuests(ctx: DriverExecutionContext = {}): Promise<LiveUtmGuest[]> {
  if (process.platform !== "darwin") return [];
  const [psRes, leasesRaw] = await Promise.all([
    runFile("/bin/ps", ["-axo", "pid=,args="], { ...ctx, timeoutMs: 4000 }).catch(() => undefined),
    readFile("/var/db/dhcpd_leases", "utf8").catch(() => ""),
  ]);
  if (!psRes?.ok || !psRes.rawText) return [];
  const leases = parseDhcpdLeases(leasesRaw);
  const guests: LiveUtmGuest[] = [];

  for (const line of psRes.rawText.split(/\r?\n/)) {
    if (!line.includes("qemu-") || !line.includes("-softmmu")) continue;
    const pidMatch = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!pidMatch) continue;
    const pid = Number(pidMatch[1]);
    const cmdline = pidMatch[2];
    const uuid = /-uuid\s+([0-9A-Fa-f-]{36})\b/.exec(cmdline)?.[1];
    const name = /-name\s+(.+?)(?:\s+-(?:uuid|rtc|device|chardev|drive|m|smp)\b|$)/.exec(cmdline)?.[1]?.trim();
    const arch = /qemu-([A-Za-z0-9_]+)-softmmu/.exec(cmdline)?.[1];
    const mem = /-m\s+(\d+)\b/.exec(cmdline)?.[1];
    const rawMac = /mac=([0-9A-Fa-f:]{17})\b/.exec(cmdline)?.[1];
    const normalizedMac = rawMac?.split(":").map(p => p.padStart(2, "0").toLowerCase()).join(":");
    const lease = normalizedMac ? leases.get(normalizedMac) : undefined;
    const utmAppPath = /^(.*?\/UTM\.app)\/Contents\//.exec(cmdline)?.[1];

    guests.push({
      pid,
      ...(uuid ? { uuid } : {}),
      ...(name ? { name } : {}),
      ...(arch ? { architecture: arch } : {}),
      ...(mem ? { memoryMib: Number(mem) } : {}),
      ...(rawMac ? { macAddress: rawMac.toUpperCase() } : {}),
      ...(lease ? { dhcpIp: lease.ip, ...(lease.name ? { dhcpHostname: lease.name } : {}) } : {}),
      guestAgentConfigured: cmdline.includes("org.qemu.guest_agent"),
      webdavConfigured: cmdline.includes("org.spice-space.webdav"),
      ...(utmAppPath ? { utmAppPath } : {}),
    });
  }
  return guests;
}

/** Statically inspect a `.utm` virtual machine bundle (`config.plist` + Data directory) without booting or altering it. */
export async function inspectUtmBundle(rawUtmPath: string, ctx: DriverExecutionContext = {}): Promise<UtmVmMetadata> {
  const bundlePath = await realpath(resolve(rawUtmPath));
  const infoStat = await stat(bundlePath);
  if (!infoStat.isDirectory() || !bundlePath.toLowerCase().endsWith(".utm")) {
    throw new Error("Expected a .utm virtual machine bundle directory: " + rawUtmPath);
  }
  const configPlistPath = join(bundlePath, "config.plist");
  const plistRes = await new PlistDriver().execute({ type: "plist", plistPath: configPlistPath }, {}, ctx);
  if (!plistRes.ok) {
    throw new Error("Failed to parse UTM config.plist: " + (plistRes.error ?? "invalid plist"));
  }

  const root = asObj(plistRes.output);
  const info = asObj(root.Information);
  const sys = asObj(root.System);
  const qemu = asObj(root.QEMU);
  const sharing = asObj(root.Sharing);

  const uuid = typeof info.UUID === "string" && info.UUID ? info.UUID : capabilityId(basename(bundlePath, ".utm"));
  const name = typeof info.Name === "string" && info.Name ? info.Name : basename(bundlePath, ".utm");
  const backend = typeof root.Backend === "string" ? root.Backend : "QEMU";
  const configurationVersion = typeof root.ConfigurationVersion === "number" ? root.ConfigurationVersion : 4;

  const drives: UtmDriveInfo[] = asArr(root.Drive).map((d, idx) => {
    const obj = asObj(d);
    return {
      id: typeof obj.Identifier === "string" ? obj.Identifier : `drive-${idx}`,
      interface: typeof obj.Interface === "string" ? obj.Interface : "unknown",
      ...(typeof obj.ImageName === "string" ? { imageName: obj.ImageName } : {}),
      ...(typeof obj.ImageType === "string" ? { imageType: obj.ImageType } : {}),
      readOnly: Boolean(obj.ReadOnly),
    };
  });

  const networks: UtmNetworkInfo[] = asArr(root.Network).map(n => {
    const obj = asObj(n);
    const pf = asArr(obj.PortForward).map(p => {
      const po = asObj(p);
      return {
        ...(typeof po.Protocol === "string" ? { protocol: po.Protocol } : {}),
        ...(typeof po.HostPort === "number" ? { hostPort: po.HostPort } : {}),
        ...(typeof po.GuestPort === "number" ? { guestPort: po.GuestPort } : {}),
      };
    });
    return {
      mode: typeof obj.Mode === "string" ? obj.Mode : "Shared",
      ...(typeof obj.Hardware === "string" ? { hardware: obj.Hardware } : {}),
      ...(typeof obj.MacAddress === "string" ? { macAddress: obj.MacAddress } : {}),
      isolateFromHost: Boolean(obj.IsolateFromHost),
      portForwards: pf,
    };
  });

  const warnings: string[] = [];
  if (networks.some(n => n.isolateFromHost)) {
    warnings.push(
      "UTM network has 'IsolateFromHost = true': host-to-guest TCP/SSH/WinRM connections are blocked by vmnet until disabled in UTM Network settings.",
    );
  }
  if (sys.Architecture === "x86_64" && process.arch === "arm64" && !qemu.Hypervisor) {
    warnings.push("VM uses QEMU TCG software emulation (x86_64 on arm64 host).");
  }

  return {
    bundlePath,
    configPlistPath,
    uuid,
    name,
    backend,
    configurationVersion,
    ...(typeof sys.Architecture === "string" ? { architecture: sys.Architecture } : {}),
    ...(typeof sys.Target === "string" ? { targetMachine: sys.Target } : {}),
    ...(typeof sys.CPUCount === "number" ? { cpuCount: sys.CPUCount } : {}),
    ...(typeof sys.MemorySize === "number" ? { memoryMib: sys.MemorySize } : {}),
    uefiBoot: Boolean(qemu.UEFIBoot),
    tpmDevice: Boolean(qemu.TPMDevice),
    hypervisor: Boolean(qemu.Hypervisor),
    ...(typeof sharing.DirectoryShareMode === "string" ? { directoryShareMode: sharing.DirectoryShareMode } : {}),
    clipboardSharing: Boolean(sharing.ClipboardSharing),
    drives,
    networks,
    hasScreenshot: existsSync(join(bundlePath, "screenshot.png")),
    warnings,
  };
}

export const LIVE_UTM_GUEST_SCANNER_SCRIPT = [
  "const { execFileSync } = require('node:child_process');",
  "const fs = require('node:fs');",
  "const leases = new Map();",
  "try {",
  "  const raw = fs.readFileSync('/var/db/dhcpd_leases', 'utf8');",
  "  for (const m of raw.matchAll(/\\{([^{}]*)\\}/g)) {",
  "    const ip = /^\\s*ip_address\\s*=\\s*(\\S+)\\s*$/m.exec(m[1])?.[1];",
  "    const hw = /^\\s*hw_address\\s*=\\s*\\d+,([0-9a-f:]+)\\s*$/im.exec(m[1])?.[1];",
  "    const nm = /^\\s*name\\s*=\\s*(.+?)\\s*$/m.exec(m[1])?.[1];",
  "    if (ip && hw) leases.set(hw.split(':').map(x => x.padStart(2,'0').toLowerCase()).join(':'), { ip, name: nm });",
  "  }",
  "} catch {}",
  "const ps = execFileSync('/bin/ps', ['-axo', 'pid=,args='], { encoding: 'utf8' });",
  "const vms = [];",
  "for (const line of ps.split(/\\r?\\n/)) {",
  "  if (!line.includes('qemu-') || !line.includes('-softmmu')) continue;",
  "  const pm = /^\\s*(\\d+)\\s+(.*)$/.exec(line);",
  "  if (!pm) continue;",
  "  const cmd = pm[2];",
  "  const uuid = /-uuid\\s+([0-9A-Fa-f-]{36})\\b/.exec(cmd)?.[1];",
  "  const name = /-name\\s+(.+?)(?:\\s+-(?:uuid|rtc|device|chardev|drive|m|smp)\\b|$)/.exec(cmd)?.[1]?.trim();",
  "  const mac = /mac=([0-9A-Fa-f:]{17})\\b/.exec(cmd)?.[1];",
  "  const norm = mac && mac.split(':').map(x => x.padStart(2,'0').toLowerCase()).join(':');",
  "  const lease = norm ? leases.get(norm) : undefined;",
  "  vms.push({ pid: Number(pm[1]), uuid, name, macAddress: mac, dhcpIp: lease?.ip, dhcpHostname: lease?.name, guestAgent: cmd.includes('org.qemu.guest_agent') });",
  "}",
  "process.stdout.write(JSON.stringify({ ok: true, count: vms.length, runningVms: vms }, null, 2) + '\\n');",
].join(" ");

/** Compile a `.utm` bundle into a ConnectIR v2.0 package combining static `config.plist` reads, live QEMU guest telemetry, and `utmctl` controls. */
export async function buildUtmPackage(
  rawUtmPath: string,
  options: { id?: string; name?: string; utmctlPath?: string } = {},
  ctx: DriverExecutionContext = {},
): Promise<{ package: ConnectPackage; metadata: UtmVmMetadata; utmctlPath?: string; warnings: string[] }> {
  const metadata = await inspectUtmBundle(rawUtmPath, ctx);
  const utmctlPath = options.utmctlPath ?? await resolveUtmCtlPath(ctx);
  const warnings = [...metadata.warnings];
  const cfgEv: Evidence = evidence("L1-SYSTEM", metadata.configPlistPath, "plist:", 1, "UTM virtual machine configuration plist");

  const capabilities: Capability[] = [
    {
      id: "read-vm-config",
      name: `Read ${metadata.name} configuration`,
      description: `Read the full UTM configuration (CPU, memory, drives, network, QEMU settings) for '${metadata.name}'.`,
      safetyLevel: "read-only",
      cacheTtlMs: 2_000,
      inputSchema: emptyInput,
      binding: { type: "plist", plistPath: metadata.configPlistPath, operation: "read", mode: "read-only" },
      evidence: [cfgEv],
    },
    {
      id: "get-vm-system",
      name: "Read VM hardware & architecture settings",
      description: "Read CPU, architecture, target machine, and memory allocation from UTM config.plist.",
      safetyLevel: "read-only",
      inputSchema: emptyInput,
      binding: { type: "plist", plistPath: metadata.configPlistPath, operation: "get", keyPath: "System", mode: "read-only" },
      evidence: [evidence("L1-SYSTEM", metadata.configPlistPath, "plist:System", 1)],
    },
    {
      id: "get-vm-network",
      name: "Read VM network & isolation config",
      description: "Read network mode, MAC address, host-isolation state, and port forwards from UTM config.plist.",
      safetyLevel: "read-only",
      inputSchema: emptyInput,
      binding: { type: "plist", plistPath: metadata.configPlistPath, operation: "get", keyPath: "Network", mode: "read-only" },
      evidence: [evidence("L1-SYSTEM", metadata.configPlistPath, "plist:Network", 1)],
    },
    {
      id: "get-vm-drives",
      name: "Read VM virtual disks & ISO mounts",
      description: "Read storage interfaces, image paths, and read-only states from UTM config.plist.",
      safetyLevel: "read-only",
      inputSchema: emptyInput,
      binding: { type: "plist", plistPath: metadata.configPlistPath, operation: "get", keyPath: "Drive", mode: "read-only" },
      evidence: [evidence("L1-SYSTEM", metadata.configPlistPath, "plist:Drive", 1)],
    },
    {
      id: "get-vm-sharing",
      name: "Read VM shared folder & clipboard config",
      description: "Read VirtFS/WebDAV shared folder mode and clipboard sharing settings from UTM config.plist.",
      safetyLevel: "read-only",
      inputSchema: emptyInput,
      binding: { type: "plist", plistPath: metadata.configPlistPath, operation: "get", keyPath: "Sharing", mode: "read-only" },
      evidence: [evidence("L1-SYSTEM", metadata.configPlistPath, "plist:Sharing", 1)],
    },
    {
      id: "list-running-qemu-vms",
      name: "Inspect live running UTM QEMU VMs & DHCP IPs",
      description: "Discover running UTM QEMU virtual machines, PIDs, UUIDs, MAC addresses, and vmnet DHCP leases without requiring AppleEvents TCC.",
      safetyLevel: "read-only",
      inputSchema: emptyInput,
      binding: {
        type: "exec",
        binary: process.execPath,
        argsTemplate: ["--input-type=commonjs", "-e", LIVE_UTM_GUEST_SCANNER_SCRIPT],
      },
      evidence: [cfgEv],
    },
    {
      id: "verify-guest-reachability",
      name: "Probe guest VM TCP/WinRM/SSH/RDP reachability",
      description: `Check whether '${metadata.name}' QEMU process is running, resolve its vmnet DHCP IP if available, and optionally probe a guest TCP port (e.g. 22 SSH, 3389 RDP, 5985 WinRM).`,
      safetyLevel: "read-only",
      inputSchema: {
        type: "object",
        properties: {
          host: { type: "string", minLength: 1, maxLength: 128, description: "Optional override IP/host (defaults to vmnet DHCP IP or 127.0.0.1 for port-forwards)" },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "Optional TCP port to probe (e.g. 22, 3389, 5985)" },
        },
        additionalProperties: false,
      },
      binding: {
        type: "exec",
        binary: process.execPath,
        argsTemplate: [
          "--input-type=commonjs",
          "-e",
          `const net=require('node:net'),{execFileSync}=require('node:child_process'),fs=require('node:fs');` +
          `const targetUuid=${JSON.stringify(metadata.uuid)};` +
          `const argv=process.argv.slice(1);` +
          `const portArg=Number(argv.find(a=>/^\\d{1,5}$/.test(a))||0);` +
          `const hostArg=argv.find(a=>a&&!/^\\d{1,5}$/.test(a))||'';` +
          `const leases=new Map();try{const r=fs.readFileSync('/var/db/dhcpd_leases','utf8');for(const m of r.matchAll(/\\{([^{}]*)\\}/g)){const ip=/^\\s*ip_address\\s*=\\s*(\\S+)\\s*$/m.exec(m[1])?.[1],hw=/^\\s*hw_address\\s*=\\s*\\d+,([0-9a-f:]+)\\s*$/im.exec(m[1])?.[1];if(ip&&hw)leases.set(hw.split(':').map(x=>x.padStart(2,'0').toLowerCase()).join(':'),ip);}}catch{}` +
          `let vm=null;try{const ps=execFileSync('/bin/ps',['-axo','pid=,args='],{encoding:'utf8'});for(const l of ps.split(/\\r?\\n/)){if(!l.includes('qemu-')||!l.includes('-soft'+'mmu')||!l.includes('-uuid '+targetUuid))continue;const pm=/^\\s*(\\d+)\\s+(.*)$/.exec(l);const mac=/mac=([0-9A-Fa-f:]{17})\\b/.exec(l)?.[1];const norm=mac&&mac.split(':').map(x=>x.padStart(2,'0').toLowerCase()).join(':');vm={pid:Number(pm[1]),uuid:targetUuid,macAddress:mac,dhcpIp:norm?leases.get(norm):undefined};break;}}catch{}` +
          `const probeHost=hostArg||vm?.dhcpIp||'';` +
          `if(!portArg||!probeHost){process.stdout.write(JSON.stringify({ok:true,running:Boolean(vm),vm,probe:null},null,2)+'\\n');process.exit(0);}` +
          `const s=net.createConnection({host:probeHost,port:portArg,timeout:800});` +
          `const done=(reachable,err)=>{s.destroy();process.stdout.write(JSON.stringify({ok:true,running:Boolean(vm),vm,probe:{host:probeHost,port:portArg,reachable,error:err||null}},null,2)+'\\n');};` +
          `s.once('connect',()=>done(true));s.once('timeout',()=>done(false,'timeout'));s.once('error',e=>done(false,e.code||e.message));`,
          "--",
          "{{?host}}",
          "{{?port}}",
        ],
      },
      evidence: [cfgEv],
    },
  ];

  if (utmctlPath) {
    const ctlEv = evidence("L1-SYSTEM", utmctlPath, `utmctl:${metadata.uuid}`, 0.95, "Requires macOS GUI session & AppleEvents Automation permission for com.utmapp.UTM");
    capabilities.push(
      {
        id: "vm-status",
        name: "Query VM runtime status (utmctl)",
        description: `Query live execution status (started/stopped/paused) of '${metadata.name}' (${metadata.uuid}) via utmctl.`,
        safetyLevel: "read-only",
        inputSchema: emptyInput,
        binding: { type: "exec", binary: utmctlPath, argsTemplate: ["status", metadata.uuid] },
        evidence: [ctlEv],
      },
      {
        id: "vm-ip-address",
        name: "Query guest IP addresses (utmctl)",
        description: `Read guest IPv4/IPv6 addresses reported by QEMU Guest Agent for '${metadata.name}' via utmctl.`,
        safetyLevel: "read-only",
        inputSchema: emptyInput,
        binding: { type: "exec", binary: utmctlPath, argsTemplate: ["ip-address", metadata.uuid] },
        evidence: [ctlEv],
      },
      {
        id: "vm-start",
        name: "Start virtual machine (utmctl)",
        description: `Boot or resume '${metadata.name}' (${metadata.uuid}) in UTM.`,
        safetyLevel: "mutating",
        inputSchema: emptyInput,
        binding: { type: "exec", binary: utmctlPath, argsTemplate: ["start", metadata.uuid] },
        evidence: [ctlEv],
      },
      {
        id: "vm-suspend",
        name: "Suspend virtual machine (utmctl)",
        description: `Pause/suspend '${metadata.name}' (${metadata.uuid}) in UTM.`,
        safetyLevel: "mutating",
        inputSchema: emptyInput,
        binding: { type: "exec", binary: utmctlPath, argsTemplate: ["suspend", metadata.uuid] },
        evidence: [ctlEv],
      },
      {
        id: "vm-stop",
        name: "Stop virtual machine (utmctl)",
        description: `Shut down or stop '${metadata.name}' (${metadata.uuid}) in UTM.`,
        safetyLevel: "destructive",
        inputSchema: emptyInput,
        binding: { type: "exec", binary: utmctlPath, argsTemplate: ["stop", metadata.uuid] },
        evidence: [ctlEv],
      },
      {
        id: "vm-guest-exec",
        name: "Execute command inside guest via QEMU Guest Agent",
        description: `Execute a command inside '${metadata.name}' via utmctl exec (requires QEMU Guest Agent running in the guest OS).`,
        safetyLevel: "destructive",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", minLength: 1, maxLength: 512, pattern: "^(?!-)[^\\u0000-\\u001f\\u007f]+$", description: "Executable inside guest OS (e.g. cmd.exe, powershell.exe, /bin/sh)" },
            args: { type: "array", items: { type: "string", maxLength: 1024 }, maxItems: 32, description: "Optional arguments passed to guest executable" },
          },
          required: ["command"],
          additionalProperties: false,
        },
        binding: {
          type: "exec",
          binary: utmctlPath,
          argsTemplate: ["exec", metadata.uuid, "--cmd", "{{command}}", "{{...args}}"],
        },
        evidence: [ctlEv],
      },
    );
  } else {
    warnings.push("utmctl CLI binary was not found; generated static config.plist + live QEMU guest scanner capabilities.");
  }

  const pkg = validateConnectPackage({
    irVersion: "2.0",
    id: capabilityId((options.id ?? metadata.name).toLowerCase()),
    name: options.name ?? metadata.name,
    version: "1.0.0",
    description: `UTM Virtual Machine (${metadata.backend}, ${metadata.architecture ?? "unknown"}, ${metadata.memoryMib ?? 0} MiB RAM) — ${metadata.name}`,
    sourceType: "vm",
    targetApp: { appPath: metadata.bundlePath, bundleId: "com.utmapp.UTM" },
    sessionStrategy: "stateless",
    metadata: {
      vmUuid: metadata.uuid,
      backend: metadata.backend,
      architecture: metadata.architecture ?? null,
      memoryMib: metadata.memoryMib ?? null,
      cpuCount: metadata.cpuCount ?? null,
      isolateFromHost: metadata.networks.some(n => n.isolateFromHost),
    },
    exposedProtocols: { cli: true, mcp: true, acp: true, openapi: true },
    capabilities,
  });

  return { package: pkg, metadata, ...(utmctlPath ? { utmctlPath } : {}), warnings };
}
