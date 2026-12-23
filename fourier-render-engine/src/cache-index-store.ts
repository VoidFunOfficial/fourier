import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

export const DEFAULT_INDEX_MAX_BYTES = 32 * 1024 * 1024;
export const INDEX_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** Disposable optimization data, shared by all renderers of one project. */
export class CacheIndexStore {
  readonly path: string;
  readonly #maximumBytes: number;
  readonly #now: () => number;

  constructor(
    cacheRoot: string,
    options: { maximumBytes?: number; now?: () => number } = {},
  ) {
    this.path = join(resolve(cacheRoot), "index", "v2", "index.sqlite");
    this.#maximumBytes = Math.max(
      16_384,
      Math.min(
        DEFAULT_INDEX_MAX_BYTES,
        options.maximumBytes ?? DEFAULT_INDEX_MAX_BYTES,
      ),
    );
    this.#now = options.now ?? Date.now;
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
          namespace TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, accessed INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (namespace, key)
        ) WITHOUT ROWID`);
        const columns = database
          .query<{ name: string }, []>("PRAGMA table_info(records)")
          .all();
        if (!columns.some((column) => column.name === "accessed")) {
          database.exec(
            "ALTER TABLE records ADD COLUMN accessed INTEGER NOT NULL DEFAULT 0",
          );
          database.query("UPDATE records SET accessed = ?").run(this.#now());
        }
        // Media deduplication is retired. The database only describes inputs,
        // dependencies and a previously delivered output, never cache media.
        database.exec("DELETE FROM records WHERE namespace = 'media'");
        database
          .query("DELETE FROM records WHERE accessed < ?")
          .run(this.#now() - INDEX_MAX_AGE_MS);
        this.#trim(database, 0);
        const pageSize =
          database.query<{ page_size: number }, []>("PRAGMA page_size").get()
            ?.page_size ?? 4096;
        database.exec(
          `PRAGMA max_page_count = ${Math.floor(this.#maximumBytes / pageSize)}`,
        );
      }
      return database;
    } catch (error) {
      database.close();
      throw error;
    }
  }

  read(namespace: string, key: string): unknown {
    if (namespace === "media") return undefined;
    let database: Database | undefined;
    try {
      database = this.#open(false);
      const record = database
        ?.query<{ value: Uint8Array }, [string, string]>(
          "SELECT value FROM records WHERE namespace = ? AND key = ?",
        )
        .get(namespace, key);
      if (record === undefined || record === null) return undefined;
      // Legacy indexes remain readable until the next write upgrades them.
      try {
        const stamp = database
          ?.query<{ accessed: number }, [string, string]>(
            "SELECT accessed FROM records WHERE namespace = ? AND key = ?",
          )
          .get(namespace, key);
        if (stamp && stamp.accessed < this.#now() - INDEX_MAX_AGE_MS)
          return undefined;
        database
          ?.query(
            "UPDATE records SET accessed = ? WHERE namespace = ? AND key = ?",
          )
          .run(this.#now(), namespace, key);
      } catch {
        /* Optional LRU touch must not hide a valid legacy record. */
      }
      return decode(record.value);
    } catch {
      // Missing, locked, or damaged indexes never invalidate source/cache media.
      return undefined;
    } finally {
      database?.close();
    }
  }

  write(namespace: string, key: string, value: unknown): boolean {
    return this.writeMany(namespace, [[key, value]]);
  }

  writeMany(
    namespace: string,
    entries: readonly (readonly [string, unknown])[],
  ): boolean {
    if (namespace === "media") return false;
    let database: Database | undefined;
    try {
      const encoded = entries.map(
        ([key, value]) => [key, encode(value)] as const,
      );
      const incoming = encoded.reduce(
        (sum, [key, value]) =>
          sum +
          value.length +
          Buffer.byteLength(key) +
          Buffer.byteLength(namespace) +
          128,
        0,
      );
      if (incoming > this.#maximumBytes / 2) return false;
      database = this.#open(true);
      if (database === undefined) return false;
      this.#trim(database, incoming);
      const insert = database.query(
        "INSERT OR REPLACE INTO records (namespace, key, value, accessed) VALUES (?, ?, ?, ?)",
      );
      database
        .transaction(() => {
          for (const [key, value] of encoded)
            insert.run(namespace, key, value, this.#now());
        })
        .immediate();
      return true;
    } catch {
      return false;
    } finally {
      database?.close();
    }
  }

  #trim(database: Database, incoming: number): void {
    // Reserve space for SQLite pages, B-tree splits and transaction overhead.
    // max_page_count is the hard limit; this LRU target avoids SQLITE_FULL.
    const target = Math.floor(this.#maximumBytes * 0.55) - incoming;
    const rows = database
      .query<{ namespace: string; key: string; bytes: number }, []>(
        "SELECT namespace, key, length(value) + length(CAST(key AS BLOB)) + length(CAST(namespace AS BLOB)) + 128 AS bytes FROM records ORDER BY accessed DESC, namespace, key",
      )
      .all();
    let size = 0;
    let removed = false;
    const remove = database.query(
      "DELETE FROM records WHERE namespace = ? AND key = ?",
    );
    database
      .transaction(() => {
        for (const row of rows) {
          size += row.bytes;
          if (size > target) {
            remove.run(row.namespace, row.key);
            removed = true;
          }
        }
      })
      .immediate();
    const pages =
      database.query<{ page_count: number }, []>("PRAGMA page_count").get()
        ?.page_count ?? 0;
    const pageSize =
      database.query<{ page_size: number }, []>("PRAGMA page_size").get()
        ?.page_size ?? 4096;
    if (removed || pages * pageSize > this.#maximumBytes)
      database.exec("VACUUM");
  }

  entries(namespace: string): Array<{ key: string; value: unknown }> {
    if (namespace === "media") return [];
    let database: Database | undefined;
    try {
      database = this.#open(false);
      const rows =
        database
          ?.query<{ key: string; value: Uint8Array }, [string]>(
            "SELECT key, value FROM records WHERE namespace = ?",
          )
          .all(namespace) ?? [];
      return rows.flatMap((row) => {
        try {
          return [{ key: row.key, value: decode(row.value) }];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    } finally {
      database?.close();
    }
  }

  remove(namespace: string, keys: readonly string[]): void {
    let database: Database | undefined;
    try {
      database = this.#open(false);
      if (database === undefined) return;
      const remove = database.query(
        "DELETE FROM records WHERE namespace = ? AND key = ?",
      );
      database
        .transaction(() => {
          for (const key of keys) remove.run(namespace, key);
        })
        .immediate();
    } catch {
      /* Optional compaction can be retried. */
    } finally {
      database?.close();
    }
  }

  vacuum(): void {
    let database: Database | undefined;
    try {
      database = this.#open(true);
      database?.exec("VACUUM");
    } catch {
      /* Another renderer may be using the index. */
    } finally {
      database?.close();
    }
  }
}

function encode(value: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(value));
  const compressed =
    json.length < 1024 ? json : deflateSync(json, { level: 6 });
  return compressed.length < json.length
    ? Buffer.concat([Buffer.from([1]), compressed])
    : Buffer.concat([Buffer.from([0]), json]);
}

function decode(value: Uint8Array): unknown {
  if (value[0] !== 0 && value[0] !== 1) throw new Error("索引编码无效");
  const bytes =
    value[0] === 1
      ? inflateSync(value.subarray(1), {
          maxOutputLength: DEFAULT_INDEX_MAX_BYTES,
        })
      : value.subarray(1);
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}
