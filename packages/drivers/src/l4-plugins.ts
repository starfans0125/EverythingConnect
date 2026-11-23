import { open, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Binding, Capability, Evidence, Inputs } from "@everything-connect/ir";
import { deadline, runFile, type DriverExecutionContext, type DriverOutcome } from "./core.js";
import type { L4ReverseDriverPlugin } from "./local.js";

const magics = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]);

export async function isMachOFile(path: string): Promise<boolean> {
  if (!(await stat(path)).isFile()) return false;
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (bytesRead < header.length || !magics.has(header.subarray(0, 4).toString("hex"))) return false;
    // A Java class file shares the big-endian fat magic, but not the architecture count.
    const magic = header.readUInt32BE(0);
    return magic !== 0xcafebabe || (header.readUInt32BE(4) > 0 && header.readUInt32BE(4) <= 64);
  } finally { await file.close(); }
}

export interface MachOSymbolDisassembly {
  executablePath: string;
  symbol: string;
  address: string;
  instructions: { address: string; text: string }[];
  truncated: boolean;
  evidence: Evidence;
}

export async function disassembleMachOSymbol(execPath: string, symbol: string, maxInstructions = 64,
  context: DriverExecutionContext = {}): Promise<MachOSymbolDisassembly> {
  if (process.platform !== "darwin") throw new Error("Mach-O symbol inspection requires macOS objdump and nm");
  if (!/^[A-Za-z_][A-Za-z0-9_.$]{0,255}$/.test(symbol)) throw new Error("Provide an exact exported Mach-O symbol name");
  if (!Number.isInteger(maxInstructions) || maxInstructions < 1 || maxInstructions > 512) throw new Error("maxInstructions must be between 1 and 512");
  const executablePath = await realpath(execPath);
  if (!(await isMachOFile(executablePath))) throw new Error("Expected a regular Mach-O executable or library");
  const signal = deadline(context, 8000);
  const options = { ...context, signal, maxBuffer: 2 * 1024 * 1024 };
  const exports = await runFile("/usr/bin/nm", ["-gU", "-j", executablePath], options);
  if (!exports.ok) throw new Error("Could not read Mach-O exports: " + exports.error);
  const names = new Set((exports.rawText ?? "").split(/\r?\n/).map(line => line.trim()));
  const exact = [symbol, "_" + symbol].find(name => names.has(name));
  if (!exact) throw new Error("Mach-O export not found: " + symbol);
  let diagnostic: string | undefined;
  for (const flag of ["--disassemble-symbols=" + exact, "--dis-symname=" + exact]) {
    signal.throwIfAborted();
    const dump = await runFile("/usr/bin/objdump", ["--macho", flag, "--no-show-raw-insn", executablePath], options);
    if (!dump.ok) { diagnostic = dump.error; continue; }
    const instructions = [];
    let active = false;
    for (const line of (dump.rawText ?? "").split(/\r?\n/)) {
      const label = /^\s*(?:[\da-f]+\s+<([^>]+)>|([^\s:]+)):\s*$/i.exec(line);
      if (label) {
        if (active && instructions.length) break;
        active = (label[1] ?? label[2]) === exact;
      }
      if (!active) continue;
      const instruction = /^\s*([\da-f]{4,16}):?\s+([^\s].*)$/i.exec(line);
      if (instruction) instructions.push({ address: "0x" + BigInt("0x" + instruction[1]).toString(16), text: instruction[2].trim() });
      if (instructions.length > maxInstructions) break;
    }
    if (!instructions.length) continue;
    const address = instructions[0].address;
    return { executablePath, symbol: exact, address, instructions: instructions.slice(0, maxInstructions),
      truncated: instructions.length > maxInstructions,
      evidence: { layer: "L4-BINARY", source: executablePath, locator: exact + "@" + address, confidence: 1,
        notes: "Static Mach-O virtual address, not a live process address." } };
  }
  throw new Error("No instructions found for exported symbol " + exact + (diagnostic ? ": " + diagnostic : ""));
}

export class MachOInspectorDriverPlugin implements L4ReverseDriverPlugin {
  readonly id = "macho-inspector";
  constructor(private readonly executablePath?: string) {}

  async execute(binding: Binding<"l4-hook">, _args: Inputs, ctx: DriverExecutionContext, capability: Capability): Promise<DriverOutcome> {
    if (capability.safetyLevel !== "read-only") throw new Error("Mach-O inspector bindings must be read-only");
    const path = this.executablePath ?? binding.signature?.executablePath;
    if (typeof path !== "string" || !path) throw new Error("Set signature.executablePath to the Mach-O file to inspect");
    return { ok: true, output: await disassembleMachOSymbol(resolve(ctx.cwd ?? process.cwd(), path), binding.symbolOrOffset, 64, ctx) };
  }
}
