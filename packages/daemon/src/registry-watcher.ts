import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { hasCode, type PackageRegistry } from "./registry.js";
import { importStoreName } from "./registry-imports.js";

/** Watch JSON edits on the current directory and rebind when the directory itself changes. */
export async function watchPackageRegistry(registry: PackageRegistry): Promise<() => Promise<void>> {
  const dir = registry.packagesDir;
  let files: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<unknown> | undefined;
  let pending = false;
  let retryMs = 120;
  let nextReconcile = performance.now() + 5000;
  let closed = false;
  let identity: string | undefined;
  let modified: bigint | undefined;
  let checking: Promise<void> | undefined;

  function schedule() {
    if (closed) return;
    pending = true;
    if (timer || loading) return;
    timer = setTimeout(() => {
      timer = undefined;
      pending = false;
      loading = registry.refresh().then(() => { retryMs = 120; }, () => {
        pending = true;
        retryMs = Math.min(5000, retryMs * 2);
      }).finally(() => {
        loading = undefined;
        if (pending) schedule();
      });
    }, retryMs);
    timer.unref();
  }

  function attach() {
    try {
      const watcher = watch(dir, { persistent: false }, (_event, name) => {
        if (!name || name === importStoreName || name === importStoreName + "-journal" || (!name.startsWith(".") && name.endsWith(".json"))) schedule();
      });
      files = watcher;
      watcher.on("error", () => {
        watcher.close();
        if (files === watcher) files = undefined;
        schedule();
      });
    } catch { /* The next directory check retries attachment. */ }
  }

  async function checkDirectory(initial = false) {
    const info = await lstat(dir, { bigint: true }).catch(error => {
      if (!hasCode(error, "ENOENT", "ENOTDIR")) throw error;
      return undefined;
    });
    if (closed) return;
    const current = info?.isDirectory() ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : undefined;
    const changed = current !== identity || modified !== info?.mtimeNs;
    if (current !== identity) {
      files?.close();
      files = undefined;
    }
    const reconnect = current !== undefined && !files;
    if (reconnect) attach();
    identity = current;
    modified = info?.mtimeNs;
    if (!initial && (changed || reconnect || performance.now() >= nextReconcile)) {
      nextReconcile = performance.now() + 5000;
      schedule();
    }
  }
  await checkDirectory(true);
  const poll = setInterval(() => {
    if (!checking) checking = checkDirectory().catch(() => undefined).finally(() => { checking = undefined; });
  }, 500).unref();
  return async () => {
    closed = true;
    clearInterval(poll);
    files?.close();
    clearTimeout(timer);
    await Promise.all([loading, checking]);
  };
}
