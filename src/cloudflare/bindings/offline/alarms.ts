import { WakeTimer } from "./wake-timer.js";
import type { OfflineStore } from "./store.js";
export interface AlarmRecord {
  version: string;
  time: number;
  due: number;
  attempts: number;
}
export type Alarm = AlarmRecord & { binding: string; id: string };
export type AlarmInfo = { retryCount: number; isRetry: boolean };
export function alarmRecord(value: AlarmRecord | number | undefined) {
  if (typeof value === "number")
    return { time: value, due: value, attempts: 0, version: String(value) };
  return value;
}
export class LocalAlarms {
  private readonly timer = new WakeTimer(
    () => this.tick(),
    "Offline alarm failed",
    2000,
  );
  constructor(
    private store: OfflineStore,
    private name: string,
    private fire: (alarm: Alarm) => Promise<void>,
  ) {}
  close() {
    this.timer.close();
  }
  wake(ms = 0) {
    this.timer.wake(ms);
  }
  // The object dispatch lock covers the claim, handler and acknowledgement.
  async deliver(alarm: Alarm, run: (info: AlarmInfo) => Promise<void>) {
    const key = ["alarm", alarm.binding, alarm.id];
    const current = alarmRecord(
      await this.store.read<AlarmRecord | number>(key),
    );
    if (
      !current ||
      current.version !== alarm.version ||
      current.attempts !== alarm.attempts
    )
      return;
    if (current.attempts >= 7) {
      await this.store.remove([key]);
      return;
    }
    const retryCount = current.attempts;
    const backoff = 2000 * 2 ** retryCount;
    // If the host dies before acknowledging the delivery, the next host can retry it.
    const claim = {
      ...current,
      attempts: retryCount + 1,
      due: Date.now() + backoff,
    };
    await this.store.put(key, claim);
    let failed = false;
    try {
      await run({ retryCount, isRetry: retryCount > 0 });
    } catch (error) {
      failed = true;
      if (!this.timer.closed)
        console.error("Offline alarm handler failed", error);
    }
    await this.store.transaction("readwrite", (store) => {
      const read = store.get(key);
      read.onsuccess = () => {
        // A handler may explicitly replace its alarm, including with the same time.
        if (alarmRecord(read.result)?.version !== claim.version) return;
        if (failed && retryCount < 6)
          store.put({ ...claim, due: Date.now() + backoff }, key);
        else store.delete(key);
      };
    });
    if (failed && retryCount < 6) this.wake(backoff);
  }
  private async tick() {
    await navigator.locks.request(
      "cf-workers-native/alarms/" + this.name,
      async () => {
        if (this.timer.closed) return;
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
                rows.push({ binding, id, ...alarmRecord(row.value)! });
                row.continue();
              }
            };
          },
        );
        for (const alarm of alarms) {
          if (this.timer.closed) return;
          if (alarm.due > Date.now()) this.wake(alarm.due - Date.now());
          else await this.fire(alarm);
        }
      },
    );
  }
}
