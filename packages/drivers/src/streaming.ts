import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { resolve } from "node:path";
import {
  errorMessage, interpolateString, interpolateValue, jsonEquals, parseJsonValue, selectPointer, validateJsonStructure,
  type Binding, type Inputs,
} from "@everything-connect/ir";
import {
  abortKind, deadline, killProcessGroupSafe, MAX_OUTPUT_BYTES, redactDiagnostic,
  type DriverExecutionContext, type DriverOutcome,
} from "./core.js";

/**
 * Stateful terminal control sequence stripper modeled on EverythingACP's `terminal-text` contract:
 * strips CSI (`ESC [...`), OSC (`ESC ] ... BEL/ST`), and DCS/PM/APC (`ESC P/^/_ ... ST`) across read chunks,
 * and normalizes CRLF to LF without guessing screen redraws.
 */
export class TerminalTextProjection {
  private state: "normal" | "esc" | "csi" | "osc" | "osc_esc" | "st_str" | "st_esc" = "normal";
  private pendingCr = false;

  push(chunk: string): string {
    let out = "";
    const control = /[\x00-\x08\x0b-\x1f]/g;
    for (let i = 0; i < chunk.length; i++) {
      if (this.state === "normal" && !this.pendingCr) {
        control.lastIndex = i;
        const next = control.exec(chunk);
        if (!next) return out + chunk.slice(i);
        out += chunk.slice(i, next.index);
        i = next.index;
      }
      const ch = chunk[i];
      const code = ch.charCodeAt(0);
      if (this.pendingCr) {
        this.pendingCr = false;
        if (ch === "\n") { out += "\n"; continue; }
        out += "\n";
      }
      switch (this.state) {
        case "normal":
          if (ch === "\x1b") { this.state = "esc"; break; }
          if (ch === "\r") { this.pendingCr = true; break; }
          if (code >= 0x20 || ch === "\n" || ch === "\t") out += ch;
          break;
        case "esc":
          if (ch === "[") this.state = "csi";
          else if (ch === "]") this.state = "osc";
          else if (ch === "P" || ch === "^" || ch === "_" || ch === "X") this.state = "st_str";
          else this.state = "normal";
          break;
        case "csi":
          if (code >= 0x40 && code <= 0x7e) this.state = "normal";
          break;
        case "osc":
          if (ch === "\x07") this.state = "normal";
          else if (ch === "\x1b") this.state = "osc_esc";
          break;
        case "osc_esc":
          this.state = ch === "\\" ? "normal" : "osc";
          break;
        case "st_str":
          if (ch === "\x1b") this.state = "st_esc";
          break;
        case "st_esc":
          this.state = ch === "\\" ? "normal" : "st_str";
          break;
      }
    }
    return out;
  }

  flush(): string {
    if (this.state !== "normal") {
      throw new Error("Unterminated ANSI/terminal control sequence at stream end");
    }
    if (this.pendingCr) {
      this.pendingCr = false;
      return "\n";
    }
    return "";
  }
}

export function stripTerminalControls(raw: string): string {
  const proj = new TerminalTextProjection();
  return proj.push(raw) + proj.flush();
}

/**
 * Deterministic JSONL (NDJSON) streaming subprocess driver:
 * Sends a structured JSON request line and reads strict UTF-8 LF/CRLF-framed JSON records
 * until an explicit settled event matches, failing immediately on native error records or malformed UTF-8/JSON.
 */
export class JsonlProcessDriver {
  async execute(binding: Binding<"jsonl">, input: Inputs, ctx: DriverExecutionContext): Promise<DriverOutcome> {
    const requestPayload = interpolateValue(binding.requestTemplate, input);
    validateJsonStructure(requestPayload);
    const cwd = binding.cwd ? resolve(ctx.cwd ?? process.cwd(), binding.cwd) : ctx.cwd;
    if (ctx.dryRun) {
      return {
        ok: true,
        output: {
          transport: "jsonl",
          command: binding.command,
          args: binding.args ?? [],
          cwd,
          settledPointer: binding.settledPointer,
          requestPreview: requestPayload,
          ...(binding.closeStdinAfterRequest && { closeStdinAfterRequest: true }),
        },
      };
    }

    const signal = deadline(ctx);
    signal.throwIfAborted();
    const useGroup = process.platform !== "win32";

    return new Promise(resolveOutcome => {
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const textChunks: string[] = [];
      let recordCount = 0;
      const stderrChunks: Buffer[] = [];
      let stderrBytes = 0;
      let totalBytes = 0;
      let parts: Buffer[] = [];
      let partialBytes = 0;
      let firstLine = true;
      let settled = false;

      const child = spawn(binding.command, binding.args ?? [], {
        shell: false,
        cwd,
        env: binding.env ? { ...process.env, ...binding.env } : process.env,
        detached: useGroup,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const closed = new Promise<void>(done => child.once("close", () => done()));
      const cleanup = () => {
        killProcessGroupSafe(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      };

      const finish = (outcome: DriverOutcome) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        cleanup();
        void closed.then(() => resolveOutcome(outcome));
      };

      const onAbort = () => {
        finish({ ok: false, output: null, errorKind: abortKind(signal), error: errorMessage(signal.reason) });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const processLine = (rawLine: string): boolean => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line.trim()) return false;
        let record: unknown;
        try {
          record = parseJsonValue(line);
        } catch (err) {
          finish({ ok: false, output: null, errorKind: "malformed_output", error: "Invalid JSONL record: " + errorMessage(err) });
          return true;
        }
        recordCount++;
        if (binding.errorPointer !== undefined) {
          const errVal = selectPointer(record, binding.errorPointer);
          if (errVal !== undefined && errVal !== null && errVal !== false && errVal !== "") {
            const msg = typeof errVal === "string" ? errVal : JSON.stringify(errVal);
            finish({ ok: false, output: record, errorKind: "driver_error", error: "JSONL backend error: " + msg });
            return true;
          }
        }
        if (binding.textPointer !== undefined) {
          const piece = selectPointer(record, binding.textPointer);
          if (typeof piece === "string") textChunks.push(piece);
        }
        const settledVal = selectPointer(record, binding.settledPointer);
        if (settledVal !== undefined && (binding.settledEquals === undefined ? Boolean(settledVal) : jsonEquals(settledVal, binding.settledEquals))) {
          const joinedText = textChunks.join("");
          const projected = binding.resultPointer !== undefined ? selectPointer(record, binding.resultPointer) : undefined;
          const output = projected !== undefined
            ? projected
            : (binding.textPointer !== undefined ? { text: joinedText, finalRecord: record, recordCount } : record);
          finish({ ok: true, output, rawText: joinedText || line, exitCode: 0 });
          return true;
        }
        return false;
      };

      const decodeLine = (last: Buffer) => {
        let bytes = last;
        if (partialBytes) {
          parts.push(last);
          bytes = Buffer.concat(parts, partialBytes + last.length);
          parts = []; partialBytes = 0;
        }
        const text = decoder.decode(bytes);
        const skipBom = firstLine && text.charCodeAt(0) === 0xfeff;
        firstLine = false;
        return skipBom ? text.slice(1) : text;
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        for (let start = 0; start < chunk.length;) {
          const lf = chunk.indexOf(10, start);
          const end = lf === -1 ? chunk.length : lf + 1;
          totalBytes += end - start;
          if (totalBytes > MAX_OUTPUT_BYTES) {
            finish({ ok: false, output: null, errorKind: "output_limit", error: "JSONL stream exceeded maxOutputBytes" });
            return;
          }
          const part = chunk.subarray(start, lf === -1 ? end : lf);
          if (lf === -1) { parts.push(part); partialBytes += part.length; return; }
          let line: string;
          try { line = decodeLine(part); }
          catch {
            finish({ ok: false, output: null, errorKind: "malformed_output", error: "JSONL stream contained invalid UTF-8 bytes" });
            return;
          }
          if (processLine(line)) return;
          start = end;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const keep = Math.min(chunk.length, 16 * 1024 - stderrBytes);
        if (!settled && keep > 0) {
          stderrChunks.push(chunk.subarray(0, keep));
          stderrBytes += keep;
        }
      });

      child.once("error", error => {
        finish({ ok: false, output: null, errorKind: "spawn_error", error: errorMessage(error) });
      });

      child.once("close", code => {
        if (settled) return;
        let tail: string;
        try { tail = decodeLine(Buffer.alloc(0)); }
        catch {
          finish({ ok: false, output: null, errorKind: "malformed_output", error: "Unterminated UTF-8 sequence at JSONL EOF" });
          return;
        }
        if (tail.trim()) {
          finish({ ok: false, output: null, errorKind: "malformed_output", error: "Unterminated final JSONL record (missing newline)" });
          return;
        }
        const diag = redactDiagnostic(Buffer.concat(stderrChunks, stderrBytes).toString("utf8"));
        finish({
          ok: false,
          output: { recordCount },
          exitCode: code ?? undefined,
          errorKind: "exit_nonzero",
          error: diag || "JSONL process exited before emitting a settled event",
        });
      });

      child.stdin?.on("error", () => undefined);
      const requestLine = JSON.stringify(requestPayload) + "\n";
      if (binding.closeStdinAfterRequest) child.stdin?.end(requestLine);
      else child.stdin?.write(requestLine);
    });
  }
}

const pythonPtyBridge = [
  "import os, select, signal, sys",
  "cmd = sys.argv[1:]",
  "try:",
  "    import fcntl, pty, termios",
  "except ImportError:",
  "    os.execvp(cmd[0], cmd)",
  "try:",
  "    master, slave = pty.openpty()",
  "    attrs = termios.tcgetattr(slave)",
  "    attrs[3] &= ~termios.ECHO",
  "    termios.tcsetattr(slave, termios.TCSANOW, attrs)",
  "except (OSError, termios.error):",
  "    os.execvp(cmd[0], cmd)",
  // Node starts the bridge as a detached session leader. Its worker inherits this group.
  "try: fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
  "except (AttributeError, OSError): pass",
  "pid = os.fork()",
  "if pid == 0:",
  "    os.close(master)",
  "    os.dup2(slave, 0); os.dup2(slave, 1); os.dup2(slave, 2)",
  "    if slave > 2: os.close(slave)",
  "    os.execvp(cmd[0], cmd)",
  "os.close(slave)",
  "def owner_gone():",
  "    if os.getpgrp() == os.getpid(): os.killpg(os.getpid(), signal.SIGKILL)",
  "    os.kill(pid, signal.SIGKILL)",
  "    sys.exit(1)",
  "def write_all(fd, data):",
  "    remaining = memoryview(data)",
  "    while remaining:",
  "        try: n = os.write(fd, remaining)",
  "        except BrokenPipeError: owner_gone()",
  "        remaining = remaining[n:]",
  "master_open = True",
  "while True:",
  "    rlist = [0, master] if master_open else [0]",
  "    try: ready, _, _ = select.select(rlist, [], [], 0.2)",
  "    except InterruptedError: continue",
  "    if master in ready:",
  "        try: data = os.read(master, 16384)",
  "        except OSError: data = b''",
  "        if data: write_all(1, data)",
  "        else: master_open = False",
  "    if 0 in ready:",
  "        try: inp = os.read(0, 16384)",
  "        except OSError: inp = b''",
  "        if not inp: owner_gone()",
  "        if master_open:",
  "            try: write_all(master, inp)",
  "            except OSError: master_open = False",
  "    wpid, status = os.waitpid(pid, os.WNOHANG)",
  "    if wpid == pid:",
  "        while master_open:",
  "            r2, _, _ = select.select([master], [], [], 0.02)",
  "            if not r2: break",
  "            try: tail = os.read(master, 16384)",
  "            except OSError: break",
  "            if not tail: break",
  "            write_all(1, tail)",
  "        sys.exit(os.waitstatus_to_exitcode(status))",
].join("\n");

function findPython3(): string | undefined {
  if (process.platform === "win32") return undefined;
  for (const candidate of ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]) {
    try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* Try next */ }
  }
  return undefined;
}

/**
 * Zero-native-addon PTY / Interactive CLI session driver:
 * Allocates a real kernel pseudo-terminal (`openpty` with ECHO disabled, clean pipe fallback when unavailable),
 * enforces positive `readyMarker` and `doneMarker` completion framing, and strips CSI/OSC terminal sequences.
 */
export class PtyTerminalDriver {
  async execute(binding: Binding<"pty">, input: Inputs, ctx: DriverExecutionContext): Promise<DriverOutcome> {
    const renderedInput = interpolateString(binding.inputTemplate, input);
    const cwd = binding.cwd ? resolve(ctx.cwd ?? process.cwd(), binding.cwd) : ctx.cwd;
    if (ctx.dryRun) {
      return {
        ok: true,
        output: {
          transport: "pty",
          command: binding.command,
          args: binding.args ?? [],
          cwd,
          readyMarker: binding.readyMarker,
          doneMarker: binding.doneMarker,
        },
      };
    }

    const signal = deadline(ctx);
    signal.throwIfAborted();
    const py3 = findPython3();
    const spawnCmd = py3 ?? binding.command;
    const spawnArgs = py3 ? ["-u", "-c", pythonPtyBridge, binding.command, ...(binding.args ?? [])] : (binding.args ?? []);

    return new Promise(resolveOutcome => {
      const channel = () => ({ decoder: new TextDecoder("utf-8"), projection: new TerminalTextProjection() });
      const stdout = channel(), stderr = channel();
      let rawBytes = 0;
      const pieces: string[] = [];
      let length = 0;
      let submittedOffset = 0;
      let markerTail = "";
      let sentInput = !binding.readyMarker;
      let settled = false;

      const child = spawn(spawnCmd, spawnArgs, {
        shell: false,
        cwd,
        env: { ...process.env, TERM: "dumb", NO_COLOR: "1", ...(binding.env ?? {}) },
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const closed = new Promise<void>(done => child.once("close", () => done()));
      const cleanup = () => {
        killProcessGroupSafe(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      };

      const finish = (outcome: DriverOutcome) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        cleanup();
        void closed.then(() => resolveOutcome(outcome));
      };

      const onAbort = () => {
        finish({ ok: false, output: null, rawText: pieces.join(""), errorKind: abortKind(signal), error: errorMessage(signal.reason) });
      };
      signal.addEventListener("abort", onAbort, { once: true });

      const sendTurnInput = () => {
        submittedOffset = length;
        child.stdin?.write(renderedInput.endsWith("\n") ? renderedInput : renderedInput + "\n");
      };

      const append = (text: string) => {
        if (!text || settled) return;
        pieces.push(text);
        length += text.length;
        const marker = sentInput ? binding.doneMarker : binding.readyMarker!;
        const window = markerTail + text;
        const match = window.indexOf(marker);
        if (match < 0) {
          markerTail = marker.length > 1 ? window.slice(1 - marker.length) : "";
          return;
        }
        markerTail = "";
        if (!sentInput) {
          sentInput = true;
          sendTurnInput();
          return;
        }
        const stop = length - window.length + match;
        const cleanReply = pieces.join("").slice(submittedOffset, stop).trim();
        finish({ ok: true, output: { text: cleanReply, doneMarker: binding.doneMarker }, rawText: cleanReply, exitCode: 0 });
      };

      const consume = (stream: typeof stdout, chunk: Buffer) => {
        if (settled) return;
        const keep = Math.min(MAX_OUTPUT_BYTES - rawBytes, chunk.length);
        rawBytes += keep;
        if (keep && (sentInput || keep === chunk.length)) {
          append(stream.projection.push(stream.decoder.decode(keep === chunk.length ? chunk : chunk.subarray(0, keep), { stream: true })));
        }
        if (!settled && keep < chunk.length) {
          finish({ ok: false, output: null, errorKind: "output_limit", error: "PTY output exceeded maxOutputBytes" });
        }
      };
      child.stdout?.on("data", (chunk: Buffer) => consume(stdout, chunk));
      child.stderr?.on("data", (chunk: Buffer) => consume(stderr, chunk));

      child.once("error", error => {
        finish({ ok: false, output: null, errorKind: "spawn_error", error: errorMessage(error) });
      });

      child.once("close", code => {
        if (settled) return;
        try {
          for (const stream of [stdout, stderr]) append(stream.projection.push(stream.decoder.decode()) + stream.projection.flush());
        }
        catch (err) {
          finish({ ok: false, output: null, errorKind: "malformed_output", error: errorMessage(err) });
          return;
        }
        if (!settled) {
          const transcript = pieces.join("");
          finish({
            ok: false,
            output: { partialText: transcript.slice(submittedOffset).trim() },
            rawText: transcript,
            exitCode: code ?? undefined,
            errorKind: "exit_nonzero",
            error: `PTY process exited before emitting doneMarker '${binding.doneMarker}'`,
          });
        }
      });

      child.stdin?.on("error", () => undefined);
      if (!binding.readyMarker) {
        sendTurnInput();
      }
    });
  }
}
