import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import initSqlJs from "sql.js";
import type { Database as SqlJsDatabase, SqlValue } from "sql.js";

export type Row = Record<string, unknown>;

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

function normalizeParams(params: unknown[]): SqlValue[] {
  return params.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === "boolean") return value ? 1 : 0;
    if (typeof value === "number" || typeof value === "string" || value instanceof Uint8Array) {
      return value;
    }
    return String(value);
  });
}

export class LedgerDb {
  private readonly raw: SqlJsDatabase;
  private readonly filePath: string;
  private txDepth = 0;

  constructor(raw: SqlJsDatabase, filePath: string) {
    this.raw = raw;
    this.filePath = filePath;
    this.raw.run("PRAGMA foreign_keys = ON");
  }

  get<T extends Row = Row>(sql: string, params: unknown[] = []): T | undefined {
    const stmt = this.raw.prepare(sql);
    try {
      if (params.length) stmt.bind(normalizeParams(params));
      if (stmt.step()) {
        return stmt.getAsObject() as T;
      }
      return undefined;
    } finally {
      stmt.free();
    }
  }

  all<T extends Row = Row>(sql: string, params: unknown[] = []): T[] {
    const stmt = this.raw.prepare(sql);
    try {
      if (params.length) stmt.bind(normalizeParams(params));
      const rows: T[] = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject() as T);
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  run(sql: string, params: unknown[] = []): RunResult {
    const stmt = this.raw.prepare(sql);
    try {
      if (params.length) stmt.bind(normalizeParams(params));
      stmt.step();
    } finally {
      stmt.free();
    }
    const changes = this.raw.getRowsModified();
    const idRow = this.get<{ id: number }>("SELECT last_insert_rowid() AS id");
    return { changes, lastInsertRowid: Number(idRow?.id ?? 0) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    const isOutermost = this.txDepth === 0;
    if (isOutermost) {
      this.raw.run("BEGIN");
    }
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      if (isOutermost) {
        this.raw.run("COMMIT");
        this.persist();
      }
      return result;
    } catch (error) {
      this.txDepth = Math.max(0, this.txDepth - 1);
      if (isOutermost) {
        try {
          this.raw.run("ROLLBACK");
        } catch {
          // Ignore rollback error if SQLite already aborted the transaction.
        }
      }
      throw error;
    }
  }

  persist(): void {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const data = Buffer.from(this.raw.export());
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, data, { mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      // Ephemeral/read-only filesystem fallback: keep database active in memory.
    }
  }
}

export function isIntegrityError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /constraint failed|UNIQUE|FOREIGN KEY|CHECK/i.test(error.message);
}

const SQL_WASM_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "node_modules",
  "sql.js",
  "dist",
);

export async function openDatabase(dbPath: string): Promise<LedgerDb> {
  const SQL = await initSqlJs({
    locateFile: (file: string) => {
      const localPath = path.join(SQL_WASM_DIR, file);
      return fs.existsSync(localPath) ? localPath : file;
    },
  });
  let raw: SqlJsDatabase | undefined;
  if (dbPath && fs.existsSync(dbPath)) {
    try {
      const fileBuf = fs.readFileSync(dbPath);
      if (fileBuf.length > 0) {
        raw = new SQL.Database(new Uint8Array(fileBuf));
      }
    } catch (error) {
      console.error("Failed to open existing SQLite file, starting fresh:", error);
    }
  }
  return new LedgerDb(raw ?? new SQL.Database(), dbPath);
}
