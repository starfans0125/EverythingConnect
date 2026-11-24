// EverythingConnect brand mark — single source of geometry for every logo asset.
//
// "Tangent-Merged Center-Piercing E-C": E's top and bottom horizontal bars flow
// with exact G1 tangent continuity into C's upper and lower circular arcs, while
// E's central horizontal bar pierces straight through the heart of C. C's inner
// left arc opens cleanly above and below the bar with the exact 19-unit open
// crossing gap of the Possibility and Open Agent API family.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const r2 = n => Math.round(n * 100) / 100;
const pt = (cx, cy, r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];

export const STROKE = 8;
export const FAVICON_STROKE = 12;
export const SMALL_ICON_STROKE = 15;
export const TILE = { inset: 4, size: 248, radius: 56, grid: 256 };

function arcPath(cx, cy, r, a1, a2) {
  const [x1, y1] = pt(cx, cy, r, a1);
  const [x2, y2] = pt(cx, cy, r, a2);
  let delta = a2 - a1;
  while (delta < 0) delta += 2 * Math.PI;
  while (delta >= 2 * Math.PI) delta -= 2 * Math.PI;
  const large = delta > Math.PI ? 1 : 0;
  return `M${r2(x1)} ${r2(y1)}A${r} ${r} 0 ${large} 1 ${r2(x2)} ${r2(y2)}`;
}

/** Exact Tangent-Merged Center-Piercing E-C geometry on the 256x256 family grid. */
export function markGeometry({ gap = 19, r = 60, ex = 44, cx = 152, barEndOffset = 16, cTip = 0.68 } = {}) {
  const cy = 128;
  const yTop = cy - r;
  const yBot = cy + r;
  const maxX = cx + r * Math.cos(cTip);
  const shift = TILE.grid / 2 - (ex + maxX) / 2;
  const sex = ex + shift;
  const scx = cx + shift;
  const dg = gap / r;

  return {
    cy,
    r,
    ex: sex,
    cx: scx,
    yTop,
    yBot,
    cTip,
    dg,
    barEnd: scx + barEndOffset,
    topTip: pt(scx, cy, r, 2 * Math.PI - cTip),
    botTip: pt(scx, cy, r, cTip),
    bounds: {
      left: sex,
      right: scx + r * Math.cos(cTip),
      top: yTop,
      bottom: yBot,
    },
  };
}

export function markPaths(options) {
  const g = markGeometry(options);
  const outer = [
    `M${r2(g.botTip[0])} ${r2(g.botTip[1])}`,
    `A${g.r} ${g.r} 0 0 1 ${r2(g.cx)} ${r2(g.yBot)}`,
    `L${r2(g.ex)} ${r2(g.yBot)}`,
    `L${r2(g.ex)} ${r2(g.yTop)}`,
    `L${r2(g.cx)} ${r2(g.yTop)}`,
    `A${g.r} ${g.r} 0 0 1 ${r2(g.topTip[0])} ${r2(g.topTip[1])}`,
  ].join("");
  const centerBar = `M${r2(g.ex)} ${r2(g.cy)}L${r2(g.barEnd)} ${r2(g.cy)}`;
  const innerLower = arcPath(g.cx, g.cy, g.r, Math.PI / 2, Math.PI - g.dg);
  const innerUpper = arcPath(g.cx, g.cy, g.r, Math.PI + g.dg, 1.5 * Math.PI);
  return [outer, centerBar, innerLower, innerUpper];
}

const strokeAttrs = (color, width) =>
  `fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"`;

export function markSvg({ color = "#000000", stroke = STROKE } = {}) {
  const { bounds } = markGeometry();
  const pad = stroke / 2 + 4;
  const vb = [
    bounds.left - pad,
    bounds.top - pad,
    bounds.right - bounds.left + 2 * pad,
    bounds.bottom - bounds.top + 2 * pad,
  ].map(r2);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.join(" ")}" role="img" aria-label="EverythingConnect">` +
    `<g ${strokeAttrs(color, stroke)}>${markPaths().map(d => `<path d="${d}"/>`).join("")}</g></svg>\n`
  );
}

export function tileSvg({ tile = "#FFFFFF", color = "#000000", stroke = STROKE } = {}) {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256" role="img" aria-label="EverythingConnect">` +
    `<rect x="${TILE.inset}" y="${TILE.inset}" width="${TILE.size}" height="${TILE.size}" rx="${TILE.radius}" fill="${tile}"/>` +
    `<g ${strokeAttrs(color, stroke)}>${markPaths().map(d => `<path d="${d}"/>`).join("")}</g></svg>\n`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const root = path.resolve(desktop, "../..");
  fs.mkdirSync(path.join(desktop, "assets"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs/brand"), { recursive: true });
  fs.writeFileSync(path.join(desktop, "assets/EverythingConnect.appicon.svg"), tileSvg({ stroke: STROKE }));
  fs.writeFileSync(path.join(desktop, "assets/EverythingConnect.appicon-small.svg"), tileSvg({ stroke: SMALL_ICON_STROKE }));
  fs.writeFileSync(path.join(desktop, "public/mark.svg"), tileSvg({ stroke: FAVICON_STROKE }));
  fs.writeFileSync(path.join(root, "docs/brand/ec-app-icon.svg"), tileSvg({ stroke: STROKE }));
  fs.writeFileSync(path.join(root, "docs/brand/ec-mark.svg"), markSvg({ color: "#000000", stroke: STROKE }));
  fs.writeFileSync(path.join(root, "docs/brand/ec-mark-ink.svg"), markSvg({ color: "#132220", stroke: STROKE }));
  fs.writeFileSync(path.join(root, "docs/brand/ec-mark-inverse.svg"), markSvg({ color: "#EFEFEF", stroke: STROKE }));
  process.stdout.write("Generated EverythingConnect Tangent-Merged E-C brand assets.\n");
}
