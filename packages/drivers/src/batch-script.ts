import { win32 } from "node:path";

// Older ConnectIR packages embedded this exact adapter. Keep their published fingerprints intact.
const originalLauncher = "const{spawnSync}=require('node:child_process');const r=spawnSync(process.argv[1],process.argv.slice(2),{stdio:'inherit',shell:process.platform==='win32',windowsHide:true});process.exit(r.status??1);";
const invalidFile = /[^\p{L}\p{M}\p{N} ._~:@+=,()\/\\-]/u;
const invalidValue = /[^\p{L}\p{M}\p{N} ._~:@+=,\/\\-]/u;
const batchExtension = /\.(bat|cmd)$/i;
const unsupported = "Windows batch calls require a fixed batch file and literal arguments without shell syntax. Use a PowerShell or Node entry file for free-form text.";

export function checkWindowsBatchArguments(file: string, values: readonly string[]): void {
  if (!win32.isAbsolute(file) || !batchExtension.test(file) || invalidFile.test(file) || values.some(value => invalidValue.test(value))) {
    throw new Error(unsupported);
  }
}

/** Keep the same validation in the exported program, including when opened by an older runtime. */
export const batchScriptLauncher = [
  'const { spawnSync } = require("node:child_process");',
  'const { win32 } = require("node:path");',
  'const [file, ...values] = process.argv.slice(1);',
  'let result;',
  'if (process.platform === "win32") {',
  `  if (!win32.isAbsolute(file) || !${batchExtension}.test(file) || ${invalidFile}.test(file) || values.some(value => ${invalidValue}.test(value))) {`,
  `    console.error(${JSON.stringify(unsupported)}); process.exit(2);`,
  '  }',
  // Quote argument boundaries only after every character has passed validation.
  '  const words = [file, ...values].map(value => !value || /[ (),=+]/.test(value) ? \'"\' + value + \'"\' : value);',
  '  const shell = win32.join(process.env.SystemRoot ?? "C:\\\\Windows", "System32", "cmd.exe");',
  '  result = spawnSync(words.join(" "), { shell, windowsHide: true, stdio: "inherit" });',
  '} else { result = spawnSync(file, values, { shell: false, stdio: "inherit" }); }',
  'if (result.error) console.error(result.error.message);',
  'process.exit(result.status ?? 1);',
].join("\n");

export function protectBatchInvocation(args: string[]): string[] {
  if (args[0] !== "--input-type=commonjs" || args[1] !== "-e" || args[3] !== "--" ||
      (args[2] !== originalLauncher && args[2] !== batchScriptLauncher)) return args;
  if (process.platform === "win32") checkWindowsBatchArguments(args[4] ?? "", args.slice(5));
  args[2] = batchScriptLauncher;
  return args;
}
