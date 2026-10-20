import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

/** Disposable optimization data, shared by all renderers of one project. */
export class CacheIndexStore {
  readonly path: string;

  constructor(cacheRoot: string) {
    this.path = join(resolve(cacheRoot), "index", "v2", "index.sqlite");
  }

  #open(write: boolean): Database | undefined {
    if (!write && !existsSync(this.path)) return undefined;
    if (write) mkdirSync(dirname(this.path), { recursive: true });
    const database = new Database(this.path, { create: write, strict: true });
    try {
      database.exec("PRAGMA busy_timeout = 1000");
      if (write) {
        // DELETE journaling leaves just one file at rest. Each operation closes
        // its connection, including on failure; no process-wide handle cache.
        database.exec(`CREATE TABLE IF NOT EXISTS records (
          namespace TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL,
          PRIMARY KEY (namespace, key)
        ) WITHOUT ROWID`);
      }
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  read(namespace: string, key: string): unknown {
    let database: Database | undefined;
    try {
      database = this.#open(false);
      const record = database?.query<{ value: Uint8Array }, [string, string]>(
        "SELECT value FROM records WHERE namespace = ? AND key = ?",
      ).get(namespace, key);
      return record === undefined || record === null ? undefined : decode(record.value);
    } catch {
      // Missing, locked, or damaged indexes never invalidate source/cache media.
      return undefined;
    } finally { database?.close(); }
  }

  write(namespace: string, key: string, value: unknown): boolean {
    return this.writeMany(namespace, [[key, value]]);
  }

  writeMany(namespace: string, entries: readonly (readonly [string, unknown])[]): boolean {
    let database: Database | undefined;
    try {
      const encoded = entries.map(([key, value]) => [key, encode(value)] as const);
      database = this.#open(true);
      if (database === undefined) return false;
      const insert = database.query("INSERT OR REPLACE INTO records (namespace, key, value) VALUES (?, ?, ?)");
      database.transaction(() => {
        for (const [key, value] of encoded) insert.run(namespace, key, value);
      }).immediate();
      return true;
    } catch { return false; }
    finally { database?.close(); }
  }

  entries(namespace: string): Array<{ key: string; value: unknown }> {
    let database: Database | undefined;
    try {
      database = this.#open(false);
      const rows = database?.query<{ key: string; value: Uint8Array }, [string]>(
        "SELECT key, value FROM records WHERE namespace = ?",
      ).all(namespace) ?? [];
      return rows.flatMap((row) => {
        try { return [{ key: row.key, value: decode(row.value) }]; }
        catch { return []; }
      });
    } catch { return []; }
    finally { database?.close(); }
  }

  remove(namespace: string, keys: readonly string[]): void {
    let database: Database | undefined;
    try {
      database = this.#open(false);
      if (database === undefined) return;
      const remove = database.query("DELETE FROM records WHERE namespace = ? AND key = ?");
      database.transaction(() => { for (const key of keys) remove.run(namespace, key); }).immediate();
    } catch { /* Optional compaction can be retried. */ }
    finally { database?.close(); }
  }

  vacuum(): void {
    let database: Database | undefined;
    try { database = this.#open(false); database?.exec("VACUUM"); }
    catch { /* Another renderer may be using the index. */ }
    finally { database?.close(); }
  }
}

function encode(value: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(value));
  const compressed = json.length < 1024 ? json : deflateSync(json, { level: 6 });
  return compressed.length < json.length
    ? Buffer.concat([Buffer.from([1]), compressed])
    : Buffer.concat([Buffer.from([0]), json]);
}

function decode(value: Uint8Array): unknown {
  if (value[0] !== 0 && value[0] !== 1) throw new Error("索引编码无效");
  const bytes = value[0] === 1
    ? inflateSync(value.subarray(1), { maxOutputLength: 64 * 1024 * 1024 })
    : value.subarray(1);
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}
