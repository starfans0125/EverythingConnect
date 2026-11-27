import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("resumes matching drafts and refuses to replace conflicting or incomplete public uploads", async ctx => {
  const dir = await mkdtemp(join(tmpdir(), "ec-release-assets-"));
  ctx.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../../../scripts/verify-release-upload.mjs", import.meta.url));
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const assets: { name: string; size: number; digest: string; state: string }[] = [];
  const sums: string[] = [];
  for (let i = 0; i < 9; i++) {
    const name = "EverythingConnect-1.0.0-" + i + ".zip", data = "installer" + i;
    await writeFile(join(dir, name), data); sums.push(digest(data) + "  " + name);
    assets.push({ name, size: data.length, digest: "sha256:" + digest(data), state: "uploaded" });
  }
  const manifest = sums.join("\n") + "\n";
  await writeFile(join(dir, "SHA256SUMS.txt"), manifest);
  assets.push({ name: "SHA256SUMS.txt", size: manifest.length, digest: "sha256:" + digest(manifest), state: "uploaded" });
  const verify = (mode: string, isDraft: boolean, selected = assets) => spawnSync(process.execPath, [script, dir, mode], {
    encoding: "utf8", input: JSON.stringify({ isDraft, assets: selected }),
  });
  expect(verify("public", false).status).toBe(0);
  expect(verify("public", true).status).toBe(1);
  expect(verify("missing", true, assets.slice(1)).stdout.trim()).toBe(assets[0].name);
  expect(verify("missing", false, assets.slice(1)).status).toBe(1);
  expect(verify("complete", true, assets.slice(1)).status).toBe(1);
  expect(verify("missing", true, [{ ...assets[0], digest: "sha256:wrong" }, ...assets.slice(1)]).status).toBe(1);
  expect(verify("complete", false, [...assets, assets[0]]).status).toBe(1);
});
