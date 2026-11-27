import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import { historyIndexSql } from "./job-history-indexes.js";
import { inspectReceiptFiles, sqliteBusy, type ReceiptFileId } from "./receipt-files.js";

const { path, dev, ino, birthtimeNs, cancellation, missing } = workerData as ReceiptFileId & { path: string; cancellation: SharedArrayBuffer; missing: string[] };
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const stopped = new Int32Array(cancellation), stop = new AbortController();
parentPort!.once("message", () => stop.abort());
const original = () => { const info = inspectReceiptFiles(path); return info?.dev === dev && info.ino === ino && info.birthtimeNs === birthtimeNs; };

async function build(): Promise<boolean> {
  // mode=rw cannot create a different database if the selected state directory is moved during startup.
  const url = pathToFileURL(path); url.searchParams.set("mode", "rw");
  for (const name of missing) {
    if (!Object.hasOwn(historyIndexSql, name)) throw new Error("Unknown job history index");
    const sql = historyIndexSql[name];
    let interval = 25;
    for (;;) {
      if (Atomics.load(stopped, 0) || !original()) return false;
      try {
        const db = new DatabaseSync(url.href, { timeout: 0 });
        try {
          if (!original()) return false;
          if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name)) db.exec(sql);
        } finally { db.close(); }
        break;
      } catch (error) {
        if (!sqliteBusy(error)) throw error;
        await delay(interval, undefined, { signal: stop.signal }); interval = Math.min(1000, interval * 2);
      }
    }
    // Each index commits independently. Give normal writers an opportunity between schema changes.
    await delay(10, undefined, { signal: stop.signal });
  }
  return !Atomics.load(stopped, 0) && original();
}

try { parentPort!.postMessage(await build()); }
catch (error) { if (!stop.signal.aborted) throw error; parentPort!.postMessage(false); }
finally { parentPort!.close(); }
