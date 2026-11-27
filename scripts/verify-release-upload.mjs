import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

const [directory, mode] = process.argv.slice(2);
if (!directory || !["missing", "complete", "public"].includes(mode)) throw new Error("Expected an asset directory and verification mode");
const manifest = "SHA256SUMS.txt";
const sums = await readFile(join(directory, manifest));
const expected = new Map();
for (const line of sums.toString("utf8").trimEnd().split("\n")) {
  const match = /^([0-9a-f]{64})  (EverythingConnect-[A-Za-z0-9.+-]+)$/.exec(line);
  if (!match || expected.has(match[2])) throw new Error("Invalid installer checksum manifest");
  expected.set(match[2], { digest: "sha256:" + match[1], size: (await stat(join(directory, match[2]))).size });
}
if (expected.size !== 9) throw new Error("Expected nine verified platform installers");
expected.set(manifest, { digest: "sha256:" + createHash("sha256").update(sums).digest("hex"), size: sums.length });
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const metadata = JSON.parse(Buffer.concat(chunks).toString("utf8"));
if (typeof metadata.isDraft !== "boolean" || !Array.isArray(metadata.assets)) throw new Error("Invalid release metadata");
if (mode === "public" && metadata.isDraft) throw new Error("Release is still a draft");
for (const asset of metadata.assets) {
  const want = expected.get(asset.name);
  if (!want || asset.state !== "uploaded" || want.digest !== asset.digest || want.size !== asset.size) {
    throw new Error("Release asset differs from the verified build: " + asset.name);
  }
  expected.delete(asset.name);
}
if (expected.size && (mode !== "missing" || !metadata.isDraft)) {
  throw new Error("Missing release assets: " + [...expected.keys()].join(", "));
}
if (mode === "missing") for (const name of expected.keys()) console.log(name);
