import { OfflineStore } from "./store.js";
type Query = {
  prefix?: string;
  start?: string;
  startAfter?: string;
  end?: string;
  reverse?: boolean;
  limit?: number;
};
function list(data: Map<string, unknown>, query: Query = {}) {
  if (query.start !== undefined && query.startAfter !== undefined)
    throw new TypeError("Choose start or startAfter");
  if (
    query.limit !== undefined &&
    (!Number.isInteger(query.limit) || query.limit < 1)
  )
    throw new RangeError("Invalid list limit");
  const keys = [...data.keys()]
    .filter(
      (key) =>
        key.startsWith(query.prefix ?? "") &&
        (query.start === undefined || key >= query.start) &&
        (query.startAfter === undefined || key > query.startAfter) &&
        (query.end === undefined || key < query.end),
    )
    .sort();
  if (query.reverse) keys.reverse();
  return new Map(
    keys
      .slice(0, query.limit)
      .map((key) => [key, structuredClone(data.get(key))]),
  );
}
function objectEntries(key: string | Record<string, unknown>, value?: unknown) {
  return typeof key === "string"
    ? [[key, value] as const]
    : Object.entries(key);
}
export class ObjectStorage {
  constructor(
    private store: OfflineStore,
    private binding: string,
    private id: string,
    private lock: string,
    private wake: () => void,
  ) {}
  private key(key: string) {
    return ["do", this.binding, this.id, key];
  }
  private alarmKey() {
    return ["alarm", this.binding, this.id];
  }
  getAlarm() {
    return this.store
      .read<number>(this.alarmKey())
      .then((value) => value ?? null);
  }
  async setAlarm(value: Date | number) {
    const time = Number(value);
    if (!Number.isSafeInteger(time) || time < 0)
      throw new RangeError("Invalid alarm time");
    await this.store.put(this.alarmKey(), time);
    this.wake();
  }
  deleteAlarm() {
    return this.store.remove([this.alarmKey()]);
  }
  get(key: string | string[]) {
    if (typeof key === "string") return this.store.read(this.key(key));
    return this.store.transaction<Map<string, unknown>>(
      "readonly",
      (store, done) => {
        const data = new Map<string, unknown>();
        done(data);
        for (const item of [...new Set(key)].sort()) {
          const read = store.get(this.key(item));
          read.onsuccess = () => {
            if (read.result !== undefined) data.set(item, read.result);
          };
        }
      },
    );
  }
  put(key: string | Record<string, unknown>, value?: unknown) {
    const entries = objectEntries(key, value);
    return navigator.locks.request(this.lock, () =>
      this.store.transaction("readwrite", (store) => {
        for (const [key, value] of entries) store.put(value, this.key(key));
      }),
    );
  }
  delete(key: string | string[]) {
    const keys = typeof key === "string" ? [key] : [...new Set(key)];
    return navigator.locks.request(this.lock, () =>
      this.store.transaction<boolean | number>("readwrite", (store, done) => {
        let count = 0;
        done(typeof key === "string" ? false : 0);
        for (const item of keys) {
          const k = this.key(item),
            r = store.getKey(k);
          r.onsuccess = () => {
            if (r.result !== undefined) {
              store.delete(k);
              count++;
              done(typeof key === "string" ? true : count);
            }
          };
        }
      }),
    );
  }
  private snapshot() {
    return this.store.transaction<Map<string, unknown>>(
      "readonly",
      (store, done) => {
        const range = IDBKeyRange.bound(
          ["do", this.binding, this.id],
          ["do", this.binding, this.id, []],
        );
        const row = store.openCursor(range),
          data = new Map<string, unknown>();
        done(data);
        row.onsuccess = () => {
          if (row.result) {
            data.set((row.result.key as string[])[3], row.result.value);
            row.result.continue();
          }
        };
      },
    );
  }
  async list(query?: Query) {
    return list(await this.snapshot(), query);
  }
  deleteAll() {
    return navigator.locks.request(this.lock, () =>
      this.store.transaction("readwrite", (store) => {
        store.delete(
          IDBKeyRange.bound(
            ["do", this.binding, this.id],
            ["do", this.binding, this.id, []],
          ),
        );
      }),
    );
  }
  transaction<T>(run: (tx: unknown) => Promise<T>) {
    return navigator.locks.request(this.lock, async () => {
      const data = await this.snapshot(),
        writes = new Map<string, unknown>(),
        deleted = new Set<string>();
      let rollback = false;
      const result = await run({
        get: async (key: string | string[]) =>
          typeof key === "string"
            ? structuredClone(data.get(key))
            : new Map(
                [...new Set(key)]
                  .sort()
                  .filter((k) => data.has(k))
                  .map((k) => [k, structuredClone(data.get(k))]),
              ),
        list: async (query?: Query) => list(data, query),
        put: async (k: string | Record<string, unknown>, v: unknown) => {
          for (const [key, value] of objectEntries(k, v)) {
            const copy = structuredClone(value);
            data.set(key, copy);
            writes.set(key, copy);
            deleted.delete(key);
          }
        },
        delete: async (k: string | string[]) => {
          let count = 0;
          for (const key of typeof k === "string" ? [k] : k) {
            if (data.delete(key)) count++;
            writes.delete(key);
            deleted.add(key);
          }
          return typeof k === "string" ? count !== 0 : count;
        },
        rollback: () => {
          rollback = true;
        },
      });
      if (!rollback)
        await this.store.transaction("readwrite", (store) => {
          for (const key of deleted) store.delete(this.key(key));
          for (const [key, value] of writes) store.put(value, this.key(key));
        });
      return result;
    });
  }
}
