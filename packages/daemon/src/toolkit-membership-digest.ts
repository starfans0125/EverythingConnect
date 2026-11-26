import { createHash } from "node:crypto";
import { setImmediate as yieldToLoop } from "node:timers/promises";

export async function scanMembershipRows<T>(rows: Iterable<T>, visit: (row: T) => void, signal?: AbortSignal): Promise<number> {
  let count = 0, lastYield = performance.now();
  signal?.throwIfAborted();
  for (const row of rows) {
    visit(row); count++;
    if (count % 128 === 0 || performance.now() - lastYield >= 12) {
      await yieldToLoop(); signal?.throwIfAborted(); lastYield = performance.now();
    }
  }
  return count;
}

/** Hash the existing JSON receipt encoding a bounded chunk at a time. */
export class MembershipRowsDigest {
  private readonly hash = createHash("sha256");
  private text: string;
  private first = true;
  private readonly end: string;

  constructor(prefix?: unknown[]) {
    this.text = prefix ? JSON.stringify(prefix).slice(0, -1) + ",[" : "[";
    this.end = prefix ? "]]" : "]";
  }

  add(row: readonly unknown[]): void {
    this.text += (this.first ? "" : ",") + JSON.stringify(row);
    this.first = false;
    if (this.text.length >= 32 * 1024) { this.hash.update(this.text); this.text = ""; }
  }

  nextList(): void {
    this.text += "],["; this.first = true;
  }

  finish(): string { return this.hash.update(this.text + this.end).digest("hex"); }
}
