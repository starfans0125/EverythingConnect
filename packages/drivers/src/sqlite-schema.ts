import { realpathSync, statSync } from "node:fs";
import { capabilityId, type Capability, type Evidence, type JsonSchema } from "@everything-connect/ir";
import { openSqlite, quoteSqliteIdentifier } from "./sqlite.js";

export interface SqliteColumn {
  name: string;
  type: string;
  nullable: boolean;
  primaryKeyOrder: number;
}
export interface SqliteTable { name: string; withoutRowid: boolean; columns: SqliteColumn[] }
export interface SqliteSchemaReport { dbPath: string; tables: SqliteTable[]; truncated: boolean; evidence: Evidence }

export function inspectSqliteDatabase(dbPath: string): SqliteSchemaReport {
  const path = realpathSync(dbPath);
  if (!statSync(path).isFile()) throw new Error("SQLite schema inspection requires a regular database file");
  const db = openSqlite(path, true);
  try {
    const matches = db.prepare(`SELECT m.name, t.wr FROM main.sqlite_master AS m
      JOIN pragma_table_list AS t ON t.name = m.name AND t.schema = 'main' AND t.type = 'table'
      WHERE m.type = 'table' AND substr(m.name, 1, 7) != 'sqlite_'
      ORDER BY m.name COLLATE BINARY LIMIT 129`).all();
    const tables: SqliteTable[] = [];
    let remainingColumns = 4000;
    for (const row of matches.slice(0, 128)) {
      const name = String(row.name);
      const columns = db.prepare("PRAGMA main.table_info(" + quoteSqliteIdentifier(name) + ")").all().map(col => ({
        name: String(col.name), type: String(col.type), nullable: !col.notnull,
        primaryKeyOrder: Number(col.pk),
      }));
      if (columns.length > remainingColumns) break;
      remainingColumns -= columns.length;
      tables.push({ name, withoutRowid: Boolean(row.wr), columns });
    }
    return { dbPath: path, tables, truncated: matches.length > tables.length, evidence: {
      layer: "L1-SYSTEM", source: path, locator: "sqlite_master + PRAGMA table_info", confidence: 1,
      notes: "Observed schema only; virtual, shadow and internal tables are excluded.",
    } };
  } finally { db.close(); }
}

export const sqlitePageInput: JsonSchema = {
  type: "object", properties: {
    limit: { type: "integer", minimum: 1, maximum: 500, default: 50 },
    offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
  },
  required: [], additionalProperties: false,
};

export function sqliteTableCapabilities(schema: SqliteSchemaReport, reservedIds: readonly string[] = []): Capability[] {
  const used = new Set(reservedIds);
  const unique = (base: string) => {
    let id = base;
    for (let n = 2; used.has(id); n++) id = base + "-" + n;
    used.add(id);
    return id;
  };
  return schema.tables.flatMap(table => {
    const quoted = "main." + quoteSqliteIdentifier(table.name);
    const slug = capabilityId(table.name).slice(0, 96);
    const pk = table.columns.filter(col => col.primaryKeyOrder).sort((a, b) => a.primaryKeyOrder - b.primaryKeyOrder);
    const names = new Set(table.columns.map(col => col.name.toLowerCase()));
    const rowid = table.withoutRowid ? undefined : ["_rowid_", "rowid", "oid"].find(name => !names.has(name));
    const order = rowid ? [...pk.map(col => col.name), rowid] : (table.withoutRowid ? pk : table.columns).map(col => col.name);
    const sort = order.map(col => quoteSqliteIdentifier(col) + " COLLATE BINARY").join(", ");
    const base = { safetyLevel: "read-only" as const,
      evidence: [{ ...schema.evidence, locator: "sqlite_master:" + table.name + " / PRAGMA table_info" }] };
    const binding = { type: "sqlite" as const, mode: "read-only" as const, dbPath: schema.dbPath };
    const capabilities: Capability[] = [{ ...base, id: unique("list_" + slug), name: "List " + table.name,
      description: "Read a page of rows ordered by primary key or row identity.", inputSchema: sqlitePageInput,
      binding: { ...binding, sql: "SELECT * FROM " + quoted + " ORDER BY " + sort + " LIMIT ? OFFSET ?",
        params: ["limit", "offset"] } }];
    if (pk.length) {
      const params = pk.map((_, i) => pk.length === 1 ? "key" : "key" + (i + 1));
      capabilities.push({ ...base, id: unique("get_" + slug), name: "Get " + table.name,
        description: "Read rows by primary key (" + pk.map(col => col.name).join(", ") + ").",
        inputSchema: { type: "object", properties: Object.fromEntries(params.map(param => [param, { type: ["string", "number"] }])),
          required: params, additionalProperties: false },
        binding: { ...binding, sql: "SELECT * FROM " + quoted + " WHERE " + pk.map(col => quoteSqliteIdentifier(col.name) + " = ?").join(" AND "), params } });
    }
    return capabilities;
  });
}
