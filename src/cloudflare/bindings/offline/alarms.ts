import type { OfflineStore } from "./store.js";
type Alarm = { binding: string; id: string; time: number };
export class LocalAlarms {
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private deadline = Infinity;
  private retries = new Map<string, number>();
  constructor(
    private store: OfflineStore,
    private name: string,
    private fire: (alarm: Alarm) => Promise<void>,
  ) {}
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
  wake(ms = 0) {
    const next = Date.now() + Math.max(0, ms);
    if (this.closed || next >= this.deadline) return;
    this.deadline = next;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.deadline = Infinity;
        void this.tick().catch((error) => {
          if (!this.closed) console.error("Offline alarm failed", error);
          this.wake(2000);
        });
      },
      Math.min(2147483647, Math.max(0, ms)),
    );
  }
  private async tick() {
    await navigator.locks.request(
      "cf-workers-native/alarms/" + this.name,
      async () => {
        if (this.closed) return;
        const alarms = await this.store.transaction<Alarm[]>(
          "readonly",
          (store, done) => {
            const scan = store.openCursor(
                IDBKeyRange.bound(["alarm"], ["alarm", []]),
              ),
              rows: Alarm[] = [];
            done(rows);
            scan.onsuccess = () => {
              const row = scan.result;
              if (row) {
                const [, binding, id] = row.key as string[];
                rows.push({ binding, id, time: row.value });
                row.continue();
              }
            };
          },
        );
        const retries = new Map<string, number>();
        for (const alarm of alarms) {
          if (this.closed) return;
          const key = JSON.stringify([alarm.binding, alarm.id, alarm.time]);
          const retry = this.retries.get(key);
          const due = Math.max(alarm.time, retry ?? 0);
          if (due > Date.now()) {
            if (retry !== undefined) retries.set(key, retry);
            this.wake(due - Date.now());
            continue;
          }
          try {
            await this.fire(alarm);
          } catch (error) {
            if (!this.closed)
              console.error("Offline alarm handler failed", error);
            retries.set(key, Date.now() + 2000);
            this.wake(2000);
          }
        }
        this.retries = retries;
      },
    );
  }
}
