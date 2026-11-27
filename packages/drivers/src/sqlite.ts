import { resolve } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { createRequire } from "node:module";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { inputValue, type Binding, type Inputs, type JsonSchema } from "@everything-connect/ir";
import { checkDeadline, deadline, MAX_OUTPUT_BYTES, type DriverExecutionContext, type DriverOutcome } from "./core.js";

type Authorizer = (action: number, first: string | null, second: string | null) => number;
type AuthorizableDb = DatabaseSync & { setAuthorizer?: (callback: Authorizer) => void };
const pragmaWithArgument = new Set(["table_info", "table_xinfo", "index_info", "index_xinfo", "index_list", "foreign_key_list"]);
const pragmaWithoutArgument = new Set(["application_id", "user_version", "schema_version", "table_list", "database_list",
  "journal_mode", "foreign_keys", "query_only", "page_size", "page_count", "freelist_count", "encoding", "compile_options"]);

const require = createRequire(import.meta.url);
export function openSqlite(dbPath: string, readOnly: boolean, timeout = 1000): DatabaseSync {
  return connectSqlite(dbPath, readOnly, timeout, !readOnly);
}

function connectSqlite(dbPath: string, readOnly: boolean, timeout: number, authorizeWrites: boolean, onWrite?: () => void): DatabaseSync {
  // Keep non-SQLite packages importable on older Node 22 runtimes.
  let sqlite: typeof import("node:sqlite");
  try { sqlite = require("node:sqlite"); }
  catch { throw new Error("SQLite bindings require Node.js 24.10 or newer"); }
  const { DatabaseSync } = sqlite;
  if (typeof (DatabaseSync.prototype as AuthorizableDb).setAuthorizer !== "function") {
    throw new Error("SQLite bindings require a Node.js runtime with node:sqlite setAuthorizer (24.10+)");
  }
  const c = sqlite.constants as Record<string, number>;
  const db: AuthorizableDb = new DatabaseSync(dbPath, { open: true, readOnly, timeout,
    allowExtension: false, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA trusted_schema = OFF" + (readOnly ? "; PRAGMA query_only = ON" : ""));
    const reads = new Set([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
    db.setAuthorizer!((action, first, second) => {
      if (action === c.SQLITE_INSERT || action === c.SQLITE_UPDATE || action === c.SQLITE_DELETE) onWrite?.();
      if (action === c.SQLITE_ATTACH || action === c.SQLITE_DETACH ||
          (action === c.SQLITE_FUNCTION && second?.toLowerCase() === "load_extension")) return c.SQLITE_DENY;
      if (action === c.SQLITE_PRAGMA) {
        const pragma = first?.toLowerCase() ?? "";
        return pragmaWithArgument.has(pragma) || (second === null && pragmaWithoutArgument.has(pragma)) ? c.SQLITE_OK : c.SQLITE_DENY;
      }
      return authorizeWrites || reads.has(action) ? c.SQLITE_OK : c.SQLITE_DENY;
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function prepareBindingStatement(db: DatabaseSync, sql: string) {
  if (sql.includes("\0")) throw new Error("SQLite statements cannot contain NUL");
  const statement = db.prepare(sql);
  const tail = sql.slice(statement.sourceSQL.length);
  if (!/^[\s;]*$/.test(tail.replace(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, ""))) {
    throw new Error("A SQLite binding must contain exactly one statement");
  }
  return statement;
}

export function verifySqliteBindingSql(dbPath: string, binding: Binding<"sqlite">): void {
  // Permit writable statements to compile, but keep the file read-only and never step the statement.
  const db = connectSqlite(dbPath, true, 1000, binding.mode === "read-write");
  try { prepareBindingStatement(db, binding.sql); }
  finally { db.close(); }
}

function bindValue(value: unknown): SQLInputValue {
  if (value === null || typeof value === "string") return value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number" && Number.isFinite(value)) return Number.isSafeInteger(value) ? BigInt(value) : value;
  throw new Error("SQLite parameters must be strings, finite numbers, booleans, or null");
}

function jsonScalar(value: Exclude<SQLOutputValue, Uint8Array>): string | number | null {
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  return value;
}

const blobEnvelopeBytes = Buffer.byteLength(JSON.stringify({ encoding: "base64", data: "" }));
const outputLimit = () => new Error("SQLite result exceeds the output budget");

function decodeRow(row: Record<string, SQLOutputValue>, remaining: number) {
  let bytes = 2; // Object braces.
  const fields = Object.entries(row).map(([name, value], index) => {
    bytes += Buffer.byteLength(JSON.stringify(name)) + 1 + (index ? 1 : 0);
    if (value instanceof Uint8Array) {
      bytes += blobEnvelopeBytes + 4 * Math.ceil(value.byteLength / 3);
      if (bytes > remaining) throw outputLimit();
      const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
      return [name, { encoding: "base64", data }];
    }
    const scalar = jsonScalar(value);
    if (typeof scalar === "string" && scalar.length > remaining - bytes) throw outputLimit();
    bytes += Buffer.byteLength(JSON.stringify(scalar));
    if (bytes > remaining) throw outputLimit();
    return [name, scalar];
  });
  return { value: Object.fromEntries(fields), bytes };
}

function lookupSqliteParam(input: Inputs, key: string, schema?: JsonSchema): unknown {
  if (Object.hasOwn(input, key) && input[key] !== undefined) return input[key];
  const props = schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? schema.properties as Record<string, { default?: unknown }> : undefined;
  const def = props && Object.hasOwn(props, key) ? props[key]?.default : undefined;
  if (def !== undefined) return def;
  return inputValue(input, key);
}

// Recognize placeholders only outside SQLite string/identifier literals and comments.
function bindings(sql: string, params: string[] | undefined, input: Inputs, schema?: JsonSchema): {
  display: unknown[] | Record<string, unknown>; positional: SQLInputValue[]; named?: Record<string, SQLInputValue>;
} {
  let positionalCount = 0;
  const names = new Set<string>();
  const tokens = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_\u0080-\uffff][\w\u0080-\uffff$]*|\?\d*|[:@$][\w\u0080-\uffff$]+/g;
  for (const [token] of sql.matchAll(tokens)) {
    if (token === "?") positionalCount++;
    else if (/^:[A-Za-z_][A-Za-z0-9_]*$/.test(token)) names.add(token);
    else if (/^[?@$:]/.test(token)) throw new Error("SQLite supports ? and :name parameters only");
  }
  if (names.size && positionalCount) throw new Error("Use either positional or named SQLite parameters, not both");
  if (names.size) {
    if (params && params.length !== names.size) throw new Error("SQLite params do not match named placeholders");
    const values = [...names].map((name, index) => [name, lookupSqliteParam(input, params?.[index] ?? name.slice(1), schema)] as const);
    return { display: Object.fromEntries(values.map(([name, value]) => [name.slice(1), value])), positional: [],
      named: Object.fromEntries(values.map(([name, value]) => [name, bindValue(value)])) };
  }
  if ((params?.length ?? 0) !== positionalCount) throw new Error("SQLite params do not match positional placeholders");
  const values = (params ?? []).map(key => lookupSqliteParam(input, key, schema));
  return { display: values, positional: values.map(bindValue) };
}

export function quoteSqliteIdentifier(name: string): string {
  if (name.includes("\0")) throw new Error("SQLite identifiers cannot contain NUL");
  return '"' + name.replace(/"/g, '""') + '"';
}

export class SqliteDriver {
  async execute(binding: Binding<"sqlite">, input: Inputs, ctx: DriverExecutionContext = {}, schema?: JsonSchema): Promise<DriverOutcome> {
    const signal = deadline(ctx);
    checkDeadline(signal);
    let yieldAt = performance.now() + 8;
    const { sql } = binding;
    if (sql.includes("\0")) throw new Error("SQLite statements cannot contain NUL");
    const dbPath = binding.dbPath === ":memory:" ? binding.dbPath : resolve(ctx.cwd ?? process.cwd(), binding.dbPath);
    const readOnly = binding.mode !== "read-write";
    const { display: boundParams, positional, named } = bindings(sql, binding.params, input, schema);
    checkDeadline(signal);
    if (ctx.dryRun) return { ok: true, output: { dbPath, sql, boundParams, readOnly } };
    let writes = false;
    const db = connectSqlite(dbPath, readOnly, Math.min(1000, ctx.timeoutMs ?? 1000), !readOnly, () => { writes = true; });
    try {
      checkDeadline(signal);
      const statement = prepareBindingStatement(db, sql);
      statement.setReadBigInts(true);
      // SQLite can retain earlier row changes after OR FAIL or when a RETURNING cursor is abandoned.
      // Keep them provisional until the result has been fully consumed and checked.
      checkDeadline(signal);
      const transactional = writes;
      if (transactional) db.exec("BEGIN");
      let output: unknown;
      if (statement.columns().length) {
        const rows = [];
        let bytes = 2; // JSON array brackets
        const cursor = named ? statement.iterate(named) : statement.iterate(...positional);
        for (const row of cursor) {
          if (performance.now() >= yieldAt) {
            await yieldToLoop();
            yieldAt = performance.now() + 8;
          }
          checkDeadline(signal);
          if (rows.length >= 10_000) throw outputLimit();
          if (rows.length) bytes++;
          const decoded = decodeRow(row, MAX_OUTPUT_BYTES - bytes);
          bytes += decoded.bytes;
          rows.push(decoded.value);
        }
        output = rows;
      } else {
        if (readOnly) throw new Error("A read-only SQLite binding must return rows");
        const result = named ? statement.run(named) : statement.run(...positional);
        output = { changes: jsonScalar(result.changes), lastInsertRowid: jsonScalar(result.lastInsertRowid) };
      }
      // A single native step may have consumed the entire slice before returning the first row.
      if (performance.now() >= yieldAt) await yieldToLoop();
      checkDeadline(signal);
      if (transactional) db.exec("COMMIT");
      return { ok: true, output };
    } finally { db.close(); }
  }
}
