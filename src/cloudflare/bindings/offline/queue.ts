import type { OfflineStore } from "./store.js";
import type { WorkerContext } from "../../workers/types.js";
import { runWithRequestScope } from "../../../shared/request-scope.js";

export type Consumer = {
  queue: string;
  max_batch_size?: number;
  max_retries?: number;
  retry_delay?: number;
  dead_letter_queue?: string;
};
type RecordData = {
  id: string;
  body: unknown;
  timestamp: Date;
  due: number;
  attempts: number;
};
type Options = { delaySeconds?: number; contentType?: string };
type Item = Options & { body: unknown };
export type QueueHandler = (
  batch: unknown,
  env: Record<string, unknown>,
  ctx: WorkerContext,
) => unknown;
function delay(seconds = 0) {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 43200)
    throw new RangeError("Invalid queue delaySeconds");
  return seconds * 1000;
}
export class LocalQueues {
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private deadline = Infinity;
  constructor(
    private store: OfflineStore,
    private name: string,
    private consumers: Consumer[],
    private handler: QueueHandler,
    private env: Record<string, unknown>,
  ) {}
  private key(queue: string, id: string) {
    return ["queue", queue, id];
  }
  producer(queue: string, defaultDelay = 0) {
    const sendBatch = async (items: Item[], options: Options = {}) => {
      if (items.length > 100)
        throw new RangeError("A queue batch accepts up to 100 messages");
      const rows = items.map((item) => {
        const type = item.contentType ?? options.contentType ?? "v8";
        let body = item.body;
        if (type === "json") body = JSON.parse(JSON.stringify(body));
        else if (
          (type === "text" && typeof body !== "string") ||
          (type === "bytes" && !(body instanceof ArrayBuffer))
        )
          throw new TypeError("Invalid queue message body");
        else if (!["bytes", "text", "v8"].includes(type))
          throw new TypeError("Invalid queue message contentType");
        const timestamp = new Date();
        return {
          id: crypto.randomUUID(),
          timestamp,
          body,
          attempts: 0,
          due:
            timestamp.getTime() +
            delay(item.delaySeconds ?? options.delaySeconds ?? defaultDelay),
        };
      });
      await this.store.transaction("readwrite", (store) => {
        for (const row of rows) store.put(row, this.key(queue, row.id));
      });
      this.wake();
    };
    return {
      send: (body: unknown, options?: Options) =>
        sendBatch([{ body }], options),
      sendBatch,
    };
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
  wake(ms = 0) {
    if (this.closed || !this.consumers.length) return;
    const deadline = Date.now() + Math.max(0, ms);
    if (deadline >= this.deadline) return;
    this.deadline = deadline;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.deadline = Infinity;
        void this.drain().catch((error) => {
          if (!this.closed) {
            console.error("Local queue delivery failed", error);
            this.wake(1000);
          }
        });
      },
      Math.max(0, Math.min(ms, 2147483647)),
    );
  }
  private async drain() {
    await navigator.locks.request(
      "cf-workers-native/queue/" + this.name,
      async () => {
        if (this.closed) return;
        let soon = Infinity;
        for (const consumer of this.consumers) {
          const range = IDBKeyRange.bound(
            ["queue", consumer.queue],
            ["queue", consumer.queue, []],
          );
          const rows = await this.store.transaction<RecordData[]>(
            "readonly",
            (store, done) => {
              const read = store.getAll(range);
              read.onsuccess = () => done(read.result);
            },
          );
          rows.sort(
            (a, b) =>
              a.due - b.due ||
              a.timestamp.getTime() - b.timestamp.getTime() ||
              a.id.localeCompare(b.id),
          );
          const due = rows
            .filter((row) => row.due <= Date.now())
            .slice(0, consumer.max_batch_size ?? 10);
          if (due.length) {
            await this.deliver(consumer, due);
            soon = 0;
          } else if (rows.length)
            soon = Math.min(soon, rows[0].due - Date.now());
        }
        // Keep the earliest pending delivery if a producer woke us during a handler.
        if (Number.isFinite(soon)) this.wake(soon);
      },
    );
  }
  private discardOrDeadLetter(
    store: IDBObjectStore,
    consumer: Consumer,
    row: RecordData,
  ) {
    store.delete(this.key(consumer.queue, row.id));
    if (consumer.dead_letter_queue)
      store.put(
        { ...row, due: Date.now(), attempts: 0 },
        this.key(consumer.dead_letter_queue, row.id),
      );
  }
  private async deliver(consumer: Consumer, due: RecordData[]) {
    const rows: RecordData[] = [];
    await this.store.transaction("readwrite", (store) => {
      for (const row of due) {
        // Process termination can leave the last permitted attempt in-flight.
        if (row.attempts > (consumer.max_retries ?? 3)) {
          this.discardOrDeadLetter(store, consumer, row);
          continue;
        }
        row.attempts++;
        store.put(row, this.key(consumer.queue, row.id));
        rows.push(row);
      }
    });
    if (!rows.length) return;
    const actions = new Map<string, number | "ack">();
    const decide = (id: string, value: number | "ack") => {
      if (!actions.has(id)) actions.set(id, value);
    };
    const messages = rows.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      body: structuredClone(row.body),
      attempts: row.attempts,
      ack: () => decide(row.id, "ack"),
      retry: (options?: Options) =>
        decide(row.id, delay(options?.delaySeconds ?? consumer.retry_delay)),
    }));
    const pending: Promise<unknown>[] = [];
    const ctx = {
      props: {},
      waitUntil: (p: Promise<unknown>) => {
        pending.push(Promise.resolve(p));
      },
      passThroughOnException() {},
    };
    let failed = false;
    try {
      await runWithRequestScope(
        () =>
          this.handler(
            {
              queue: consumer.queue,
              messages,
              ackAll: () => messages.forEach((m) => m.ack()),
              retryAll: (o?: Options) => messages.forEach((m) => m.retry(o)),
            },
            this.env,
            ctx,
          ),
        this.env,
      );
    } catch {
      failed = true;
    }
    for (let i = 0; i < pending.length; i++)
      await pending[i].catch(() => {
        failed = true;
      });
    await this.store.transaction("readwrite", (store) => {
      for (const row of rows) {
        const key = this.key(consumer.queue, row.id);
        const action =
          actions.get(row.id) ??
          (failed ? delay(consumer.retry_delay ?? 1) : "ack");
        if (action !== "ack" && row.attempts <= (consumer.max_retries ?? 3))
          store.put({ ...row, due: Date.now() + action }, key);
        else if (action === "ack") store.delete(key);
        else this.discardOrDeadLetter(store, consumer, row);
      }
    });
  }
}
