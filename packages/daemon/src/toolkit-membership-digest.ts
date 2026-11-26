import { createHash } from "node:crypto";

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
