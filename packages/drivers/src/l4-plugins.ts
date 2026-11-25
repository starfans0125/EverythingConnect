import { open, realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Binding, Capability, Evidence, Inputs } from "@everything-connect/ir";
import { deadline, runFile, type DriverExecutionContext, type DriverOutcome } from "./core.js";
import type { L4ReverseDriverPlugin } from "./local.js";

const magics = new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]);

export async function isMachOFile(path: string): Promise<boolean> {
  if (!(await stat(path).catch(() => undefined))?.isFile()) return false;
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

export interface PeBinaryInfo {
  executablePath: string;
  machine: "x64" | "arm64" | "x86" | "arm" | "unknown";
  peFormat: "PE32+" | "PE32";
  subsystem: "windows-gui" | "windows-cui" | "native" | "efi" | "unknown";
  isDll: boolean;
  isDotNet: boolean;
  sections: string[];
  importedDlls: string[];
  evidence: Evidence;
}

/** Check whether a regular file has a valid DOS MZ + PE\0\0 portable executable header (works on any OS). */
export async function isPeFile(path: string): Promise<boolean> {
  if (!(await stat(path).catch(() => undefined))?.isFile()) return false;
  const file = await open(path, "r");
  try {
    const mz = Buffer.alloc(64);
    const { bytesRead } = await file.read(mz, 0, 64, 0);
    if (bytesRead < 64 || mz.readUInt16LE(0) !== 0x5a4d) return false;
    const peOffset = mz.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset > 16 * 1024 * 1024) return false;
    const sig = Buffer.alloc(4);
    const sigRead = await file.read(sig, 0, 4, peOffset);
    return sigRead.bytesRead === 4 && sig.readUInt32LE(0) === 0x00004550;
  } finally { await file.close(); }
}

function readAsciiZ(buf: Buffer, offset: number, maxLen = 128): string {
  if (offset < 0 || offset >= buf.length) return "";
  const end = Math.min(buf.length, offset + maxLen);
  let i = offset;
  while (i < end && buf[i] !== 0) i++;
  return buf.toString("ascii", offset, i);
}

/** Pure-Node static PE/COFF (`.exe` / `.dll`) header, section, CLR, and import table inspector (works on macOS, Windows, and Linux). */
export async function inspectPeBinary(execPath: string): Promise<PeBinaryInfo> {
  const executablePath = await realpath(execPath);
  const file = await open(executablePath, "r");
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("Expected a regular PE file");
    const capSize = Math.min(info.size, 16 * 1024 * 1024);
    const buf = Buffer.alloc(capSize);
    let total = 0;
    while (total < capSize) {
      const { bytesRead } = await file.read(buf, total, Math.min(capSize - total, 1024 * 1024), total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total < 64 || buf.readUInt16LE(0) !== 0x5a4d) throw new Error("Missing MZ header");
    const peOffset = buf.readUInt32LE(0x3c);
    if (peOffset + 24 > total || buf.readUInt32LE(peOffset) !== 0x00004550) {
      throw new Error("Invalid PE signature");
    }

    const coffOffset = peOffset + 4;
    const machineCode = buf.readUInt16LE(coffOffset);
    const numSections = buf.readUInt16LE(coffOffset + 2);
    const optHeaderSize = buf.readUInt16LE(coffOffset + 16);
    const characteristics = buf.readUInt16LE(coffOffset + 18);
    const isDll = (characteristics & 0x2000) !== 0;

    const machine: PeBinaryInfo["machine"] =
      machineCode === 0x8664 ? "x64" :
      machineCode === 0xaa64 ? "arm64" :
      machineCode === 0x014c ? "x86" :
      machineCode === 0x01c4 ? "arm" : "unknown";

    const optOffset = coffOffset + 20;
    if (optOffset + optHeaderSize > total || optHeaderSize < 24) {
      throw new Error("Truncated PE optional header");
    }
    const optMagic = buf.readUInt16LE(optOffset);
    const peFormat: PeBinaryInfo["peFormat"] = optMagic === 0x20b ? "PE32+" : "PE32";
    const subsystemCode = optOffset + 68 + 2 <= total ? buf.readUInt16LE(optOffset + 68) : 0;
    const subsystem: PeBinaryInfo["subsystem"] =
      subsystemCode === 2 ? "windows-gui" :
      subsystemCode === 3 ? "windows-cui" :
      subsystemCode === 1 ? "native" :
      (subsystemCode >= 10 && subsystemCode <= 13) ? "efi" : "unknown";

    const rvaCountOffset = optMagic === 0x20b ? optOffset + 108 : optOffset + 92;
    const dataDirsOffset = rvaCountOffset + 4;
    const numDataDirs = rvaCountOffset + 4 <= optOffset + optHeaderSize ? buf.readUInt32LE(rvaCountOffset) : 0;

    const getDir = (index: number): { rva: number; size: number } => {
      const pos = dataDirsOffset + index * 8;
      if (index >= numDataDirs || pos + 8 > optOffset + optHeaderSize || pos + 8 > total) return { rva: 0, size: 0 };
      return { rva: buf.readUInt32LE(pos), size: buf.readUInt32LE(pos + 4) };
    };

    const importDir = getDir(1);
    const clrDir = getDir(14);
    const isDotNet = clrDir.rva > 0 && clrDir.size > 0;

    const sectionTableOffset = optOffset + optHeaderSize;
    const sections: Array<{ name: string; virtualAddress: number; virtualSize: number; rawOffset: number; rawSize: number }> = [];
    for (let i = 0; i < Math.min(numSections, 96); i++) {
      const secPos = sectionTableOffset + i * 40;
      if (secPos + 40 > total) break;
      const name = readAsciiZ(buf, secPos, 8);
      const virtualSize = buf.readUInt32LE(secPos + 8);
      const virtualAddress = buf.readUInt32LE(secPos + 12);
      const rawSize = buf.readUInt32LE(secPos + 16);
      const rawOffset = buf.readUInt32LE(secPos + 20);
      sections.push({ name, virtualAddress, virtualSize, rawOffset, rawSize });
    }

    const rvaToFileOffset = (rva: number): number | undefined => {
      if (rva === 0) return undefined;
      for (const sec of sections) {
        const span = Math.max(sec.virtualSize, sec.rawSize);
        if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
          const fileOff = sec.rawOffset + (rva - sec.virtualAddress);
          return fileOff >= 0 && fileOff < total ? fileOff : undefined;
        }
      }
      return rva < total ? rva : undefined;
    };

    const importedDlls: string[] = [];
    const seenDlls = new Set<string>();
    if (importDir.rva > 0) {
      let descOff = rvaToFileOffset(importDir.rva);
      for (let count = 0; descOff !== undefined && descOff + 20 <= total && count < 256; count++, descOff += 20) {
        const origFirstThunk = buf.readUInt32LE(descOff);
        const nameRva = buf.readUInt32LE(descOff + 12);
        const firstThunk = buf.readUInt32LE(descOff + 16);
        if (origFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;
        const nameOff = rvaToFileOffset(nameRva);
        if (nameOff === undefined) continue;
        const dllName = readAsciiZ(buf, nameOff, 128).trim();
        if (dllName && /^[\w.+@-]+\.(?:dll|exe|drv|sys)$/i.test(dllName) && !seenDlls.has(dllName.toLowerCase())) {
          seenDlls.add(dllName.toLowerCase());
          importedDlls.push(dllName);
        }
      }
    }

    return {
      executablePath,
      machine,
      peFormat,
      subsystem,
      isDll,
      isDotNet,
      sections: sections.map(s => s.name).filter(Boolean),
      importedDlls,
      evidence: {
        layer: "L4-BINARY",
        source: executablePath,
        locator: `pe:${peFormat}:${machine}:${subsystem}`,
        confidence: 1,
        verifiedAt: new Date().toISOString(),
        notes: "Static PE/COFF header and import table inspection",
      },
    };
  } finally {
    await file.close();
  }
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

export class PeInspectorDriverPlugin implements L4ReverseDriverPlugin {
  readonly id = "pe-inspector";
  constructor(private readonly executablePath?: string) {}

  async execute(binding: Binding<"l4-hook">, _args: Inputs, ctx: DriverExecutionContext, capability: Capability): Promise<DriverOutcome> {
    if (capability.safetyLevel !== "read-only") throw new Error("PE inspector bindings must be read-only");
    const path = this.executablePath ?? binding.signature?.executablePath;
    if (typeof path !== "string" || !path) throw new Error("Set signature.executablePath to the PE (.exe/.dll) file to inspect");
    return { ok: true, output: await inspectPeBinary(resolve(ctx.cwd ?? process.cwd(), path)) };
  }
}
