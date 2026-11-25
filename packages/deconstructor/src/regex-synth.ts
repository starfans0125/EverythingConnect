/**
 * Deterministic bounded regular-expression witness generator for JSON Schema `pattern` constraints.
 * Pure static AST walk — never runs unbounded backtracking or executes arbitrary code.
 */

type RegexNode =
  | { kind: "alt"; branches: RegexNode[] }
  | { kind: "seq"; items: RegexNode[] }
  | { kind: "repeat"; inner: RegexNode; min: number; max: number }
  | { kind: "literal"; value: string }
  | { kind: "charset"; chars: string[]; negated: boolean }
  | { kind: "negLookahead"; forbiddenStart?: string }
  | { kind: "noop" };

const PRINTABLE_POOL = "a1A0bcdefghijklmnopqrstuvwxyz23456789BCDEFGHIJKLMNOPQRSTUVWXYZ_-./:@+~=";
const MAX_STEPS = 4096;
const MAX_REPEAT = 48;

function expandEscape(source: string, index: number, inClass: boolean): { node: RegexNode; next: number } {
  const ch = source[index];
  if (ch === undefined) return { node: { kind: "noop" }, next: index };
  if (ch === "d") return { node: { kind: "charset", chars: [..."0123456789"], negated: false }, next: index + 1 };
  if (ch === "D") return { node: { kind: "charset", chars: [..."0123456789"], negated: true }, next: index + 1 };
  if (ch === "w") return { node: { kind: "charset", chars: [..."a1A0bcdefghijklmnopqrstuvwxyzBCDEFGHIJKLMNOPQRSTUVWXYZ23456789_"], negated: false }, next: index + 1 };
  if (ch === "W") return { node: { kind: "charset", chars: [..."a1A0bcdefghijklmnopqrstuvwxyzBCDEFGHIJKLMNOPQRSTUVWXYZ23456789_"], negated: true }, next: index + 1 };
  if (ch === "s") return { node: { kind: "literal", value: " " }, next: index + 1 };
  if (ch === "S") return { node: { kind: "charset", chars: [" ", "\t", "\r", "\n"], negated: true }, next: index + 1 };
  if (!inClass && (ch === "b" || ch === "B")) return { node: { kind: "noop" }, next: index + 1 };
  if (ch === "n") return { node: { kind: "literal", value: "\n" }, next: index + 1 };
  if (ch === "r") return { node: { kind: "literal", value: "\r" }, next: index + 1 };
  if (ch === "t") return { node: { kind: "literal", value: "\t" }, next: index + 1 };
  if (ch === "f") return { node: { kind: "literal", value: "\f" }, next: index + 1 };
  if (ch === "v") return { node: { kind: "literal", value: "\v" }, next: index + 1 };
  if (ch === "0") return { node: { kind: "literal", value: "\0" }, next: index + 1 };
  if (ch === "x" && /^[0-9a-fA-F]{2}/.test(source.slice(index + 1, index + 3))) {
    const code = Number.parseInt(source.slice(index + 1, index + 3), 16);
    return { node: { kind: "literal", value: String.fromCharCode(code) }, next: index + 3 };
  }
  if (ch === "u") {
    const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(source.slice(index + 1));
    if (braced) {
      const code = Number.parseInt(braced[1], 16);
      return { node: { kind: "literal", value: code <= 0x10ffff ? String.fromCodePoint(code) : "a" }, next: index + 1 + braced[0].length };
    }
    if (/^[0-9a-fA-F]{4}/.test(source.slice(index + 1, index + 5))) {
      const code = Number.parseInt(source.slice(index + 1, index + 5), 16);
      return { node: { kind: "literal", value: String.fromCharCode(code) }, next: index + 5 };
    }
  }
  return { node: { kind: "literal", value: ch }, next: index + 1 };
}

function parseRegexAst(pattern: string): RegexNode | undefined {
  let pos = 0;
  let steps = 0;

  function parseAlt(): RegexNode {
    const branches: RegexNode[] = [parseSeq()];
    while (pos < pattern.length && pattern[pos] === "|" && ++steps < MAX_STEPS) {
      pos++;
      branches.push(parseSeq());
    }
    return branches.length === 1 ? branches[0] : { kind: "alt", branches };
  }

  function parseSeq(): RegexNode {
    const items: RegexNode[] = [];
    while (pos < pattern.length && ++steps < MAX_STEPS) {
      const ch = pattern[pos];
      if (ch === ")" || ch === "|") break;
      let atom = parseAtom();
      atom = parseQuantifier(atom);
      if (atom.kind !== "noop") items.push(atom);
    }
    return items.length === 1 ? items[0] : { kind: "seq", items };
  }

  function parseCharClass(): RegexNode {
    pos++; // skip '['
    const negated = pattern[pos] === "^";
    if (negated) pos++;
    const excluded = new Set<number>();
    const included = new Set<number>();
    const target = negated ? excluded : included;

    const addChar = (code: number) => { target.add(code); };
    const readClassAtom = (): { single?: number; set?: number[] } => {
      if (pattern[pos] === "\\") {
        pos++;
        const { node, next } = expandEscape(pattern, pos, true);
        pos = next;
        if (node.kind === "literal") return { single: node.value.charCodeAt(0) };
        if (node.kind === "charset") {
          const pool = node.negated
            ? [...PRINTABLE_POOL].filter(c => !node.chars.includes(c))
            : node.chars;
          return { set: pool.map(c => c.charCodeAt(0)) };
        }
        return {};
      }
      const code = pattern.charCodeAt(pos++);
      return { single: code };
    };

    let first = true;
    while (pos < pattern.length && ++steps < MAX_STEPS) {
      if (pattern[pos] === "]" && !first) { pos++; break; }
      first = false;
      const start = readClassAtom();
      if (start.single !== undefined && pattern[pos] === "-" && pattern[pos + 1] !== undefined && pattern[pos + 1] !== "]") {
        pos++; // skip '-'
        const end = readClassAtom();
        if (end.single !== undefined && end.single >= start.single) {
          const lo = Math.max(0, start.single), hi = Math.min(127, end.single);
          for (let code = lo; code <= hi; code++) addChar(code);
          continue;
        }
        addChar(start.single);
        addChar("-".charCodeAt(0));
        if (end.single !== undefined) addChar(end.single);
        continue;
      }
      if (start.single !== undefined) addChar(start.single);
      if (start.set) for (const c of start.set) addChar(c);
    }

    if (negated) {
      const allowed = [...PRINTABLE_POOL].filter(ch => !excluded.has(ch.charCodeAt(0)));
      return { kind: "charset", chars: allowed.length ? allowed : ["a"], negated: false };
    }
    const ordered = [...PRINTABLE_POOL].filter(ch => included.has(ch.charCodeAt(0)));
    for (const code of included) {
      if (code >= 0x20 && code <= 0x7e) {
        const ch = String.fromCharCode(code);
        if (!ordered.includes(ch)) ordered.push(ch);
      }
    }
    return { kind: "charset", chars: ordered.length ? ordered : ["a"], negated: false };
  }

  function parseAtom(): RegexNode {
    const ch = pattern[pos];
    if (ch === "^" || ch === "$") { pos++; return { kind: "noop" }; }
    if (ch === ".") { pos++; return { kind: "charset", chars: [..."a1A0_-"], negated: false }; }
    if (ch === "\\") {
      pos++;
      const { node, next } = expandEscape(pattern, pos, false);
      pos = next;
      return node;
    }
    if (ch === "[") return parseCharClass();
    if (ch === "(") {
      pos++;
      let kind: "group" | "posLookahead" | "negLookahead" = "group";
      if (pattern[pos] === "?") {
        const next = pattern[pos + 1];
        if (next === ":") pos += 2;
        else if (next === "=") { pos += 2; kind = "posLookahead"; }
        else if (next === "!") { pos += 2; kind = "negLookahead"; }
        else if (next === "<" && (pattern[pos + 2] === "=" || pattern[pos + 2] === "!")) {
          pos += 3;
          kind = pattern[pos - 1] === "=" ? "posLookahead" : "negLookahead";
        } else if (next === "<") {
          const close = pattern.indexOf(">", pos + 2);
          pos = close >= 0 ? close + 1 : pos + 2;
        } else {
          // Inline flags (?i:...)
          const colon = pattern.indexOf(":", pos + 1);
          if (colon >= 0 && colon - pos <= 8) pos = colon + 1;
        }
      }
      const inner = parseAlt();
      if (pattern[pos] === ")") pos++;
      if (kind === "negLookahead") {
        const forbidden = inner.kind === "literal" ? inner.value[0]
          : inner.kind === "seq" && inner.items[0]?.kind === "literal" ? inner.items[0].value[0] : undefined;
        return { kind: "negLookahead", forbiddenStart: forbidden };
      }
      if (kind === "posLookahead") return { kind: "noop" };
      return inner;
    }
    pos++;
    return { kind: "literal", value: ch };
  }

  function parseQuantifier(atom: RegexNode): RegexNode {
    if (pos >= pattern.length) return atom;
    const ch = pattern[pos];
    let min = 1, max = 1, matched = false;
    if (ch === "?") { min = 0; max = 1; pos++; matched = true; }
    else if (ch === "*") { min = 0; max = 2; pos++; matched = true; }
    else if (ch === "+") { min = 1; max = 2; pos++; matched = true; }
    else if (ch === "{") {
      const quant = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
      if (quant) {
        min = Math.min(Number(quant[1]), MAX_REPEAT);
        max = quant[2] === undefined ? min : quant[2] === "" ? Math.min(Math.max(min, 1), MAX_REPEAT) : Math.min(Number(quant[2]), MAX_REPEAT);
        if (max < min) max = min;
        pos += quant[0].length;
        matched = true;
      }
    }
    if (matched && pattern[pos] === "?") pos++; // non-greedy modifier
    return matched ? { kind: "repeat", inner: atom, min, max } : atom;
  }

  const ast = parseAlt();
  return steps < MAX_STEPS ? ast : undefined;
}

function emitWitness(node: RegexNode, pickIndex: number, minLen: number, forbiddenNext?: string): string {
  switch (node.kind) {
    case "noop":
    case "negLookahead":
      return "";
    case "literal":
      return node.value;
    case "charset": {
      const pool = node.negated
        ? [...PRINTABLE_POOL].filter(c => !node.chars.includes(c))
        : node.chars;
      const filtered = forbiddenNext ? pool.filter(c => c !== forbiddenNext) : pool;
      const list = filtered.length ? filtered : pool.length ? pool : ["a"];
      return list[pickIndex % list.length];
    }
    case "alt": {
      const branch = node.branches[pickIndex % node.branches.length];
      return emitWitness(branch, pickIndex, minLen, forbiddenNext);
    }
    case "seq": {
      let out = "";
      let nextForbidden = forbiddenNext;
      for (const item of node.items) {
        if (item.kind === "negLookahead") {
          nextForbidden = item.forbiddenStart;
          continue;
        }
        const piece = emitWitness(item, pickIndex, minLen, nextForbidden);
        out += piece;
        if (piece.length) nextForbidden = undefined;
      }
      return out;
    }
    case "repeat": {
      const count = node.min > 0 ? node.min
        : (pickIndex > 0 && node.max > 0 ? 1 : (minLen > 0 && node.max > 0 ? Math.min(node.max, 1) : 0));
      let out = "";
      for (let i = 0; i < count; i++) {
        out += emitWitness(node.inner, pickIndex, 0, i === 0 ? forbiddenNext : undefined);
      }
      return out;
    }
  }
}

/** Generate deterministic candidate strings matching `pattern` within `[minLength, maxLength]`. */
export function synthesizeRegexSamples(pattern: string, minLength = 0, maxLength = 4096): string[] {
  if (!pattern || pattern.length > 512) return [];
  let re: RegExp;
  try { re = new RegExp(pattern); } catch { return []; }
  const ast = parseRegexAst(pattern);
  const candidates = new Set<string>();
  const tryAdd = (value: string) => {
    if (value.length >= minLength && value.length <= maxLength && re.test(value)) candidates.add(value);
  };
  if (ast) {
    for (let variant = 0; variant < 6; variant++) {
      const witness = emitWitness(ast, variant, minLength);
      tryAdd(witness);
      // If witness is shorter than minLength, try expanding repeat counts via minimal character padding only if pattern allows.
      if (witness.length < minLength && witness.length > 0 && minLength <= 64) {
        tryAdd(witness + "a".repeat(minLength - witness.length));
        tryAdd(witness + "0".repeat(minLength - witness.length));
      }
    }
  }
  // Domain-aware fallback witnesses for common software patterns (URLs, paths, UUIDs, ObjectIds, numbers, tokens).
  for (const fallback of [
    "https://example.com/sample", "http://127.0.0.1:8080/sample", "/tmp/sample.txt", "/tmp/sample.blend",
    "sample.blend", "sample.pdf", "00000000-0000-4000-8000-000000000001", "507f1f77bcf86cd799439011",
    "1", "42", "sample_token_1234", "notes://open", "obsidian://open", "a", "sample",
  ]) tryAdd(fallback);
  return [...candidates].slice(0, 8);
}
