import { ObjectStorage } from "./object-storage.js";
import { LocalAlarms } from "./alarms.js";
import { LocalStorageKV } from "../kv/index.js";
import { installOfflineCaches } from "./cache.js";
import { LocalImages } from "./images.js";
import { LocalQueues, type Consumer, type QueueHandler } from "./queue.js";
import { LocalBucket } from "./r2.js";
import { OfflineStore } from "./store.js";
import { runWithRequestScope } from "../../../shared/request-scope.js";
import type { WorkerContext, WorkerHandler } from "../../workers/types.js";

export interface OfflineAssets {
  binding?: string;
  files: Record<string, [string, string]>;
  workerFirst: boolean | string[];
  spa: boolean;
}
export interface OfflinePlan {
  name: string;
  kv: string[];
  r2: string[];
  objects: Record<string, string>;
  producers: Record<string, { queue: string; delaySeconds?: number }>;
  consumers: Consumer[];
  images?: string;
  assets?: OfflineAssets;
}
type Env = Record<string, unknown>;
interface Instance {
  alarm?(): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
type Constructor = new (state: unknown, env: Env) => Instance;

function namespace(
  store: OfflineStore,
  binding: string,
  ObjectType: Constructor,
  env: Env,
  name: string,
  alarms: LocalAlarms,
) {
  const owner = crypto.randomUUID();
  const instances = new Map<
    string,
    { instance: Instance; ready: Promise<unknown> }
  >();
  function dispatch<T>(id: string, run: (instance: Instance) => Promise<T>) {
    return navigator.locks.request(
      JSON.stringify(["cf-workers-native", name, binding, id]),
      async () => {
        const ownerKey = ["do-owner", binding, id];
        let object = instances.get(id);
        if (object && (await store.read(ownerKey)) !== owner) {
          instances.delete(id);
          object = undefined;
        }
        if (!object) {
          // A different WebView may have changed the object's persisted state
          // since our last dispatch. Transfer ownership before initialization.
          await store.put(ownerKey, owner);
          const state = { ready: Promise.resolve() as Promise<unknown> };
          const instance = new ObjectType(
            {
              id,
              storage: new ObjectStorage(
                store,
                binding,
                id,
                JSON.stringify([
                  "cf-workers-native/storage",
                  name,
                  binding,
                  id,
                ]),
                () => alarms.wake(),
              ),
              blockConcurrencyWhile: (run: () => Promise<unknown>) => {
                const result = run();
                state.ready = Promise.all([state.ready, result]).then(() => {});
                void state.ready.catch(() => {});
                return result;
              },
              getWebSockets: () => [],
            },
            env,
          );
          object = {
            instance,
            get ready() {
              return state.ready;
            },
          };
          instances.set(id, object);
        }
        try {
          await object.ready;
        } catch (error) {
          instances.delete(id);
          throw error;
        }
        return run(object.instance);
      },
    );
  }
  function get(id: string) {
    return {
      fetch: (input: RequestInfo, init?: RequestInit) =>
        dispatch(id, (instance) => instance.fetch(new Request(input, init))),
    };
  }
  return {
    binding: { idFromName: (name: string) => name, get, getByName: get },
    alarm: (id: string, time: number) =>
      dispatch(id, async (instance) => {
        const key = ["alarm", binding, id];
        if ((await store.read(key)) !== time) return;
        if (!instance.alarm) throw new Error("Object has no alarm handler");
        // Keep the record until success so process death triggers redelivery.
        await runWithRequestScope(() => instance.alarm!(), env);
        await store.transaction("readwrite", (records) => {
          const get = records.get(key);
          get.onsuccess = () => {
            if (get.result === time) records.delete(key);
          };
        });
      }),
  };
}
function assetResponse(
  assets: OfflineAssets,
  request: Request,
  fallback: boolean,
) {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const pathname = new URL(request.url).pathname;
  if (/%2f/i.test(pathname)) return;
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return;
  }
  const file =
    assets.files[path] ??
    assets.files[path.replace(/\/?$/, "/index.html")] ??
    (fallback && assets.spa ? assets.files["/index.html"] : undefined);
  if (!file) return;
  const [type, encoded] = file;
  return new Response(
    request.method === "HEAD"
      ? null
      : Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)),
    { headers: { "content-type": type } },
  );
}
type Module = WorkerHandler & {
  queue?: QueueHandler;
  scheduled?: (controller: unknown, env: Env, ctx: WorkerContext) => unknown;
};
type Entrypoint = new (ctx: WorkerContext, env: Env) => Module;
export function offlineWorker(
  worker: Module | Entrypoint,
  plan: OfflinePlan,
  classes: Record<string, Constructor>,
  databases: (store: OfflineStore) => Env,
  schedules?: (
    store: OfflineStore,
    fire: (cron: string, time: number) => Promise<void>,
  ) => () => void,
): WorkerHandler & { start(supplied: Env): void; close(): void } {
  const store = new OfflineStore(plan.name);
  const entry = (ctx: WorkerContext, bindings: Env) =>
    typeof worker === "function" ? new worker(ctx, bindings) : worker;
  let env: Env | undefined;
  let stopSchedules: (() => void) | undefined;
  let releaseCaches: (() => void) | undefined;
  let alarms: LocalAlarms | undefined;
  let queues: LocalQueues | undefined;
  const assets = plan.assets;
  return {
    close() {
      queues?.close();
      alarms?.close();
      stopSchedules?.();
      releaseCaches?.();
      store.close();
    },
    start(supplied: Env) {
      if (env) return;
      const handlers = typeof worker === "function" ? worker.prototype : worker;
      if (schedules && !handlers.scheduled)
        throw new Error("Offline cron requires a scheduled handler");
      const bindings = Object.assign(
        Object.create(null),
        supplied,
        databases(store),
      );
      if (plan.images) bindings[plan.images] = new LocalImages();
      if (plan.consumers.length) {
        if (!handlers.queue)
          throw new Error("Offline queue requires a queue handler");
        queues = new LocalQueues(
          store,
          plan.name,
          plan.consumers,
          (batch, env, ctx) => entry(ctx, env).queue!(batch, env, ctx),
          bindings,
        );
        for (const [name, queue] of Object.entries(plan.producers))
          bindings[name] = queues.producer(queue.queue, queue.delaySeconds);
        queues.wake();
      }
      for (const name of plan.kv)
        bindings[name] = new LocalStorageKV(
          JSON.stringify([plan.name, name]),
        ).create();
      for (const name of plan.r2) bindings[name] = new LocalBucket(store, name);
      if (Object.keys(plan.objects).length) {
        const handlers = new Map<string, ReturnType<typeof namespace>>();
        alarms = new LocalAlarms(
          store,
          plan.name,
          async ({ binding, id, time }) => {
            await handlers.get(binding)?.alarm(id, time);
          },
        );
        for (const [name, type] of Object.entries(plan.objects)) {
          const object = namespace(
            store,
            name,
            classes[type],
            bindings,
            plan.name,
            alarms,
          );
          handlers.set(name, object);
          bindings[name] = object.binding;
        }
        alarms.wake();
      }
      if (assets?.binding)
        bindings[assets.binding] = {
          fetch: (input: RequestInfo, init?: RequestInit) =>
            assetResponse(assets, new Request(input, init), true) ??
            new Response(null, { status: 404 }),
        };
      env = bindings;
      releaseCaches = installOfflineCaches(store, bindings);
      if (schedules) {
        stopSchedules = schedules(store, async (cron, scheduledTime) => {
          const pending: Promise<unknown>[] = [];
          const context = {
            props: {},
            passThroughOnException() {
              throw new Error("No remote fallback in offline execution");
            },
            waitUntil: (promise: Promise<unknown>) => {
              pending.push(promise);
            },
          };
          let retry = true;
          try {
            await runWithRequestScope(
              () =>
                entry(context, bindings).scheduled!(
                  {
                    cron,
                    scheduledTime,
                    noRetry() {
                      retry = false;
                    },
                  },
                  bindings,
                  context,
                ),
              bindings,
            );
            await Promise.all(pending);
          } catch (error) {
            if (retry) throw error;
            console.error(
              "Offline scheduled handler failed without retry",
              error,
            );
          }
        });
      }
    },
    async fetch(request: Request, supplied: Env, ctx: WorkerContext) {
      // Only the rendering host that receives requests should start consumers.
      if (!env) this.start(supplied);
      if (assets) {
        const path = new URL(request.url).pathname;
        const first =
          assets.workerFirst === true ||
          (Array.isArray(assets.workerFirst) &&
            assets.workerFirst.some((pattern) =>
              pattern.endsWith("*")
                ? path.startsWith(pattern.slice(0, -1))
                : path === pattern,
            ));
        if (!first) {
          const asset = assetResponse(
            assets,
            request,
            request.headers.get("sec-fetch-mode") === "navigate",
          );
          if (asset) return asset;
        }
      }
      return runWithRequestScope(
        () => entry(ctx, env!).fetch(request, env!, ctx),
        env,
      );
    },
  };
}
