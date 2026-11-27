import { cp, lstat, mkdir, readFile, realpath, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

const manifest = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
const statIfPresent = path => lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });

export function isWithinWorkspace(workspace, targetPath) {
  const local = relative(workspace, targetPath);
  return local !== ".." && !local.startsWith("..") && !isAbsolute(local);
}

/**
 * Stage runtime node_modules without symlinks (safe for Windows ZIP/NSIS/Inno and Linux AppImage/deb/tar).
 * Top-level packages live under appRoot/node_modules/<name>; any conflicting transitive version
 * is placed in its parent package's nested node_modules/<name>.
 */
export async function stageRuntimeModulesCopied({ workspace, desktop, cli, appRoot }) {
  const modules = join(appRoot, "node_modules");
  const rootVersions = new Map();
  const staged = new Set();

  async function resolvePackage(name, from, optional = false) {
    const lookup = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    for (const dir of lookup.filter(d => isWithinWorkspace(workspace, d))) {
      const candidate = join(dir, name);
      if (!await statIfPresent(join(candidate, "package.json"))) continue;
      const source = await realpath(candidate);
      if (!isWithinWorkspace(workspace, source)) throw new Error("Runtime dependency is outside the workspace: " + name);
      return source;
    }
    if (optional) return undefined;
    throw new Error(`Missing local runtime dependency ${name} (required by ${relative(workspace, from)})`);
  }

  async function copyPackage(name, source, targetDir) {
    const target = join(targetDir, name);
    await mkdir(dirname(target), { recursive: true });
    if (name.startsWith("@everything-connect/")) {
      await mkdir(target, { recursive: true });
      await cp(join(source, "package.json"), join(target, "package.json"));
      await cp(join(source, "dist"), join(target, "dist"), { recursive: true });
    } else {
      await cp(source, target, { recursive: true, dereference: true, filter: p => basename(p) !== "node_modules" });
    }
    return target;
  }

  async function install(name, from, parentModulesDir, optional = false) {
    const source = await resolvePackage(name, from, optional);
    if (!source) return;
    const pkg = await manifest(source);
    const rootSource = rootVersions.get(name);
    let targetDir = modules;
    if (!rootSource) {
      rootVersions.set(name, source);
    } else if (rootSource !== source) {
      targetDir = parentModulesDir;
    }
    const key = `${targetDir}::${name}`;
    if (staged.has(key)) return;
    staged.add(key);

    const installedPath = await copyPackage(name, source, targetDir);
    const nestedModules = join(installedPath, "node_modules");
    const optionalDeps = pkg.optionalDependencies ?? {};
    const deps = { ...pkg.dependencies, ...pkg.peerDependencies, ...optionalDeps };
    for (const dep of Object.keys(deps).sort()) {
      const isOptional = Object.hasOwn(optionalDeps, dep) || pkg.peerDependenciesMeta?.[dep]?.optional === true;
      await install(dep, source, nestedModules, isOptional);
    }
  }

  const entries = new Map(Object.keys((await manifest(cli)).dependencies).map(name => [name, cli]));
  entries.set("@everything-connect/daemon", desktop);
  for (const [name, from] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    await install(name, from, modules);
  }
}

/**
 * Stage runtime node_modules with relative symlinks inside .runtime/<n>/node_modules (used on macOS .app).
 */
export async function stageRuntimeModulesSymlinked({ workspace, desktop, cli, appRoot }) {
  const modules = join(appRoot, "node_modules");
  const copied = new Map();

  async function install(name, from, optional = false) {
    const lookup = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    let source;
    for (const dir of lookup.filter(d => isWithinWorkspace(workspace, d))) {
      const path = join(dir, name);
      if (!await statIfPresent(join(path, "package.json"))) continue;
      source = await realpath(path);
      break;
    }
    if (!source) {
      if (optional) return undefined;
      throw new Error("Missing local runtime dependency " + name + " (required by " + relative(workspace, from) + ")");
    }
    if (!isWithinWorkspace(workspace, source)) throw new Error("Runtime dependency is outside the workspace: " + name);
    if (copied.has(source)) return copied.get(source);
    const parent = join(modules, ".runtime", String(copied.size), "node_modules");
    const target = join(parent, name);
    copied.set(source, target);
    const pkg = await manifest(source);
    if (name.startsWith("@everything-connect/")) {
      await mkdir(target, { recursive: true });
      await cp(join(source, "package.json"), join(target, "package.json"));
      await cp(join(source, "dist"), join(target, "dist"), { recursive: true });
    } else {
      await cp(source, target, { recursive: true, dereference: true, filter: path => basename(path) !== "node_modules" });
    }
    const optionalDeps = pkg.optionalDependencies ?? {};
    const dependencies = { ...pkg.dependencies, ...pkg.peerDependencies, ...optionalDeps };
    for (const dependency of Object.keys(dependencies).sort()) {
      const resolved = await install(dependency, source,
        Object.hasOwn(optionalDeps, dependency) || pkg.peerDependenciesMeta?.[dependency]?.optional === true);
      if (resolved) await link(join(target, "node_modules", dependency), resolved);
    }
    return target;
  }

  async function link(path, target) {
    await mkdir(dirname(path), { recursive: true });
    await symlink(relative(dirname(path), target), path, "dir");
  }

  const entries = new Map(Object.keys((await manifest(cli)).dependencies).map(name => [name, cli]));
  entries.set("@everything-connect/daemon", desktop);
  for (const [name, from] of [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    await link(join(modules, name), await install(name, from));
  }
}
