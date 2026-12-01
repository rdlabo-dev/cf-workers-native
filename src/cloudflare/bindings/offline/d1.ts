import initialize, {
  type Database,
  type Value,
} from "sql.js/dist/sql-wasm-browser.js";
import type { OfflineStore } from "./store.js";

function scalar(db: Database, sql: string) {
  return Number(db.exec(sql)[0].values[0][0]);
}
function binding(value: unknown): Value {
  if (value === null || typeof value === "number" || typeof value === "string")
    return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value))
    return new Uint8Array(
      value.buffer,
      value.byteOffset,
      value.byteLength,
    ).slice();
  if (
    Array.isArray(value) &&
    value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  )
    return Uint8Array.from(value);
  throw new TypeError("Unsupported D1 bind parameter");
}
class Statement {
  constructor(
    readonly db: LocalD1,
    readonly sql: string,
    readonly values: Value[] = [],
  ) {}
  bind(...values: unknown[]) {
    return new Statement(this.db, this.sql, values.map(binding));
  }
  async all() {
    return (await this.db.batch([this]))[0];
  }
  run() {
    return this.all();
  }
  async first(column?: string) {
    const row = (await this.all()).results[0];
    if (!row) return null;
    if (column === undefined) return row;
    if (!Object.hasOwn(row, column))
      throw new Error("Unknown D1 result column " + column);
    return row[column];
  }
  async raw(options?: { columnNames?: boolean }) {
    const { columns, rows } = await this.db.transact((db) => this.execute(db));
    return options?.columnNames ? [columns, ...rows] : rows;
  }
  execute(db: Database) {
    const start = performance.now();
    const schema = scalar(db, "PRAGMA schema_version");
    const before = scalar(db, "SELECT total_changes()");
    const statement = db.prepare(this.sql);
    try {
      statement.bind(this.values);
      const columns = statement.getColumnNames();
      const rows = [];
      while (statement.step())
        rows.push(
          statement
            .get()
            .map((v) => (v instanceof Uint8Array ? Array.from(v) : v)),
        );
      const changes = scalar(db, "SELECT total_changes()") - before;
      const duration = performance.now() - start;
      const meta = {
        changes,
        duration,
        timings: { sql_duration_ms: duration },
        changed_db:
          changes !== 0 || scalar(db, "PRAGMA schema_version") !== schema,
        size_after:
          scalar(db, "PRAGMA page_count") * scalar(db, "PRAGMA page_size"),
        last_row_id: scalar(db, "SELECT last_insert_rowid()"),
      };
      return {
        columns,
        rows,
        result: {
          success: true,
          meta,
          results: rows.map((row) =>
            Object.fromEntries(columns.map((name, i) => [name, row[i]])),
          ),
        },
      };
    } finally {
      statement.free();
    }
  }
}
export class LocalD1 {
  private engine?: ReturnType<typeof initialize>;
  constructor(
    private readonly store: OfflineStore,
    private readonly name: string,
    private readonly wasm: string,
    private readonly migrations: [string, string][],
  ) {}
  // Every read observes the latest committed snapshot on this device.
  withSession() {
    return {
      prepare: this.prepare.bind(this),
      batch: this.batch.bind(this),
      getBookmark: () => null,
    };
  }
  prepare(sql: string) {
    return new Statement(this, sql);
  }
  batch(statements: Statement[]) {
    return this.transact((db) =>
      statements.map((statement) => {
        if (!(statement instanceof Statement) || statement.db !== this)
          throw new TypeError(
            "D1 batch requires statements from the same binding",
          );
        return statement.execute(db).result;
      }),
    );
  }
  exec(sql: string) {
    return this.transact((db) => {
      const start = performance.now();
      let count = 0;
      for (const statement of db.iterateStatements(sql)) {
        while (statement.step()) {
          /* Consume all rows before the next statement. */
        }
        count++;
      }
      return { count, duration: performance.now() - start };
    });
  }
  async transact<T>(run: (db: Database) => T) {
    const engine = await (this.engine ??= initialize({
      wasmBinary: Uint8Array.from(atob(this.wasm), (c) => c.charCodeAt(0)),
    }));
    return this.store.transaction<T>("readwrite", (store, finish, fail) => {
      const key = ["d1", this.name];
      const request = store.get(key);
      request.onsuccess = () => {
        let db: Database | undefined;
        try {
          const previous: Uint8Array | undefined = request.result;
          db = new engine.Database(previous);
          db.run("PRAGMA foreign_keys=ON");
          db.run("BEGIN");
          if (this.migrations.length) {
            db.run(
              "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
            );
            const applied = new Set(
              db.exec("SELECT name FROM d1_migrations")[0]?.values.flat() ?? [],
            );
            for (const [name, sql] of this.migrations) {
              if (applied.has(name)) continue;
              db.run(sql);
              const insert = db.prepare(
                "INSERT INTO d1_migrations(name) VALUES (?)",
              );
              try {
                insert.bind([name]);
                insert.step();
              } finally {
                insert.free();
              }
            }
          }
          const result = run(db);
          db.run("COMMIT");
          const bytes = db.export();
          if (
            !previous ||
            previous.length !== bytes.length ||
            bytes.some((byte, i) => byte !== previous[i])
          )
            store.put(bytes, key);
          finish(result);
        } catch (error) {
          fail(error);
        } finally {
          db?.close();
        }
      };
    });
  }
}
