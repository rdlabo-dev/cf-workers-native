// The SQLite snapshot and each binary object are independently atomic records.
// A read/modify/write runs in one IDB transaction, including across WebViews.
export class OfflineStore {
  private connection?: Promise<IDBDatabase>;
  constructor(private readonly name: string) {}
  private closed = false;
  close() {
    this.closed = true;
    void this.connection?.then(
      (db) => db.close(),
      () => {},
    );
  }
  private open() {
    if (this.closed) throw new Error("Offline store is closed");
    return (this.connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(
        "cf-workers-native/offline/" + this.name,
        1,
      );
      request.onupgradeneeded = () =>
        request.result.createObjectStore("records");
      request.onerror = () => {
        this.connection = undefined;
        reject(request.error);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          this.connection = undefined;
        };
        resolve(db);
      };
    }));
  }
  async transaction<T>(
    mode: IDBTransactionMode,
    run: (
      store: IDBObjectStore,
      finish: (value: T) => void,
      reject: (reason: unknown) => void,
    ) => void,
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction("records", mode, { durability: "strict" });
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () =>
        reject(tx.error ?? new Error("Offline transaction aborted"));
      const fail = (error: unknown) => {
        tx.abort();
        reject(error);
      };
      try {
        run(
          tx.objectStore("records"),
          (value) => {
            result = value;
          },
          fail,
        );
      } catch (error) {
        fail(error);
      }
    });
  }
  read<T>(key: IDBValidKey) {
    return this.transaction<T | undefined>("readonly", (store, finish) => {
      const request = store.get(key);
      request.onsuccess = () => finish(request.result);
    });
  }
  put(key: IDBValidKey, value: unknown) {
    return this.transaction<void>("readwrite", (store) => {
      store.put(value, key);
    });
  }
  remove(keys: IDBValidKey[]) {
    return this.transaction<void>("readwrite", (store) => {
      for (const key of keys) store.delete(key);
    });
  }
}
