import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args, env = process.env) {
  execFileSync(cmd, args, { cwd: rootDir, stdio: "inherit", env });
}

function buildDarwin() {
  const swiftTmp = process.env.ECONNECT_SWIFT_TMPDIR || ".swift-tmp/";
  mkdirSync(join(rootDir, ".swift-tmp"), { recursive: true });
  mkdirSync(join(rootDir, ".swift-modcache"), { recursive: true });
  mkdirSync(join(rootDir, "native/macos-ax-probe/.build/release"), { recursive: true });
  mkdirSync(join(rootDir, "native/macos-vision-ocr/.build/release"), { recursive: true });

  const env = { ...process.env, TMPDIR: swiftTmp };
  try {
    try {
      run("swift", ["build", "-c", "release", "--package-path", "native/macos-ax-probe"], env);
      run("swift", ["build", "-c", "release", "--package-path", "native/macos-vision-ocr"], env);
    } catch {
      const fallbackEnv = { ...process.env, TMPDIR: ".swift-tmp/" };
      run("/usr/bin/swiftc", [
        "-O", "native/macos-ax-probe/Sources/main.swift",
        "-o", "native/macos-ax-probe/.build/release/ec-ax-probe",
        "-module-cache-path", ".swift-modcache",
      ], fallbackEnv);
      run("/usr/bin/swiftc", [
        "-O", "native/macos-vision-ocr/Sources/main.swift",
        "-o", "native/macos-vision-ocr/.build/release/ec-vision-ocr",
        "-module-cache-path", ".swift-modcache",
      ], fallbackEnv);
    }
  } finally {
    rmSync(join(rootDir, ".swift-tmp"), { recursive: true, force: true });
    rmSync(join(rootDir, ".swift-modcache"), { recursive: true, force: true });
  }
}

function verifyWindowsProbe() {
  const ps1 = join(rootDir, "native/windows-uia-probe/ec-win-probe.ps1");
  if (!existsSync(ps1) || statSync(ps1).size < 256) {
    throw new Error("Missing Windows native UIA/OCR probe script: " + ps1);
  }
  if (process.platform === "win32") {
    const checkExpr = [
      "$errors = $null;",
      "[void][System.Management.Automation.Language.Parser]::ParseFile($env:EC_WIN_PROBE_PS1, [ref]$null, [ref]$errors);",
      "if ($errors -and $errors.Count -gt 0) { Write-Error ($errors | Out-String); exit 1 }",
    ].join(" ");
    run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", checkExpr], {
      ...process.env,
      EC_WIN_PROBE_PS1: ps1,
    });
  }
}

verifyWindowsProbe();
if (process.platform === "darwin") {
  buildDarwin();
} else if (process.platform === "win32") {
  process.stdout.write("[build:native] Verified Windows UIAutomation + WinRT OCR probe.\n");
} else {
  process.stdout.write(`[build:native] Native GUI probes skipped on ${process.platform}; core protocol & headless drivers enabled.\n`);
}
