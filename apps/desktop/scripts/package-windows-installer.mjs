import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const workspace = await realpath(fileURLToPath(new URL("../../../", import.meta.url)));
const desktop = join(workspace, "apps/desktop");
const release = join(workspace, "release");
const appName = "EverythingConnect";

function findInnoSetupCompiler() {
  const candidates = [
    process.env.INNO_SETUP_COMPILER,
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync("where.exe", ["ISCC.exe"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    if (found && existsSync(found)) return found;
  } catch { /* not in PATH */ }
  return undefined;
}

function escapeIss(value) {
  return value.replace(/"/g, '""');
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("desktop:package:win requires Windows");
  }
  const rawArgs = process.argv.slice(2);
  const { values } = parseArgs({
    args: rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs,
    options: {
      "skip-bundle": { type: "boolean" },
      "skip-build": { type: "boolean" },
      arch: { type: "string" },
      "out-dir": { type: "string" },
    },
  });

  const arch = values.arch || process.arch;
  const outDir = values["out-dir"] ? join(workspace, values["out-dir"]) : release;
  const bundleDir = join(release, `${appName}-win32-${arch}`);
  const { version } = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));

  if (!values["skip-bundle"]) {
    const args = [join(desktop, "scripts/bundle-windows-app.mjs")];
    if (values["skip-build"]) args.push("--skip-build");
    execFileSync(process.execPath, args, { cwd: workspace, stdio: "inherit" });
  }
  if (!existsSync(join(bundleDir, `${appName}.exe`))) {
    throw new Error(`Missing Windows bundle at ${bundleDir}`);
  }

  await mkdir(outDir, { recursive: true });
  const zipName = `${appName}-${version}-win-${arch}-portable.zip`;
  const zipPath = join(outDir, zipName);
  await rm(zipPath, { force: true });
  execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-Command", "Compress-Archive -Path $env:EC_ZIP_SRC -DestinationPath $env:EC_ZIP_DST -CompressionLevel Optimal -Force",
  ], {
    cwd: workspace,
    stdio: "inherit",
    env: { ...process.env, EC_ZIP_SRC: join(bundleDir, "*"), EC_ZIP_DST: zipPath },
  });

  const iscc = findInnoSetupCompiler();
  if (!iscc) {
    throw new Error("Inno Setup 6 compiler (ISCC.exe) not found. Install Inno Setup 6 or set INNO_SETUP_COMPILER.");
  }

  const setupBase = `${appName}-${version}-win-${arch}-setup`;
  const setupPath = join(outDir, `${setupBase}.exe`);
  await rm(setupPath, { force: true });

  const issArch = arch === "arm64" ? "arm64" : "x64compatible";
  const icoPath = join(bundleDir, "resources/app", `${appName}.ico`);
  const licensePath = join(workspace, "LICENSE");
  const iss = [
    "[Setup]",
    "AppId={{7B6F8C4A-3D2E-4A9E-9F1A-1E5D8B2C4A05}",
    `AppName=${appName}`,
    `AppVersion=${version}`,
    `AppVerName=${appName} ${version}`,
    "AppPublisher=EverythingConnect Contributors",
    "AppPublisherURL=https://github.com/jiangxingfan1-coder/EverythingConnect",
    "AppSupportURL=https://github.com/jiangxingfan1-coder/EverythingConnect/issues",
    `LicenseFile="${escapeIss(licensePath)}"`,
    `DefaultDirName={autopf}\\${appName}`,
    `DefaultGroupName=${appName}`,
    "DisableProgramGroupPage=yes",
    "PrivilegesRequired=lowest",
    "PrivilegesRequiredOverridesAllowed=dialog",
    `ArchitecturesAllowed=${issArch}`,
    `ArchitecturesInstallIn64BitMode=${issArch}`,
    `OutputDir="${escapeIss(outDir)}"`,
    `OutputBaseFilename=${setupBase}`,
    `SetupIconFile="${escapeIss(icoPath)}"`,
    `UninstallDisplayIcon={app}\\resources\\app\\${appName}.ico`,
    "Compression=lzma2/normal",
    "SolidCompression=yes",
    "WizardStyle=modern",
    "",
    "[Languages]",
    'Name: "english"; MessagesFile: "compiler:Default.isl"',
    "",
    "[Tasks]",
    'Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"',
    "",
    "[Files]",
    `Source: "${escapeIss(bundleDir)}\\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs`,
    "",
    "[Icons]",
    `Name: "{group}\\${appName}"; Filename: "{app}\\${appName}.exe"; IconFilename: "{app}\\resources\\app\\${appName}.ico"`,
    `Name: "{group}\\Uninstall ${appName}"; Filename: "{uninstallexe}"`,
    `Name: "{autodesktop}\\${appName}"; Filename: "{app}\\${appName}.exe"; IconFilename: "{app}\\resources\\app\\${appName}.ico"; Tasks: desktopicon`,
    "",
    "[Run]",
    `Filename: "{app}\\${appName}.exe"; Description: "{cm:LaunchProgram,${appName}}"; Flags: nowait postinstall skipifsilent`,
    "",
  ].join("\r\n");

  const stage = await mkdtemp(join(tmpdir(), "ec-inno-"));
  try {
    const issPath = join(stage, "EverythingConnect.iss");
    await writeFile(issPath, iss, "utf8");
    execFileSync(iscc, [issPath], { cwd: workspace, stdio: "inherit" });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }

  process.stdout.write(`Packaged Windows installers:\n- ${setupPath}\n- ${zipPath}\n`);
}

await main();
