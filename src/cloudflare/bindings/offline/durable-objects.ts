import { ObjectStorage } from "./object-storage.js";
import { LocalAlarms, type Alarm, type AlarmInfo } from "./alarms.js";
import type { OfflineStore } from "./store.js";
import { runWithRequestScope } from "../../../shared/request-scope.js";

type Env = Record<string, unknown>;
interface Instance {
  alarm?(info: AlarmInfo): Promise<void>;
  fetch(request: Request): Promise<Response>;
}
export type DurableObjectConstructor = new (
  state: unknown,
  env: Env,
) => Instance;

function namespace(
  store: OfflineStore,
  binding: string,
  ObjectType: DurableObjectConstructor,
  env: Env,
  name: string,
  alarms: LocalAlarms,
) {
  const owner = crypto.randomUUID();
  const instances = new Map<
    string,
    { instance: Instance; storage: ObjectStorage; ready: Promise<unknown> }
  >();
  function dispatch<T>(id: string, run: () => Promise<T>) {
    return navigator.locks.request(
      JSON.stringify(["cf-workers-native", name, binding, id]),
      run,
    );
  }
  async function getInstance(id: string) {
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
      const storage = new ObjectStorage(
        store,
        binding,
        id,
        JSON.stringify(["cf-workers-native/storage", name, binding, id]),
        () => alarms.wake(),
      );
      const instance = new ObjectType(
        {
          id,
          storage,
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
        storage,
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
    return object;
  }
  function get(id: string) {
    return {
      fetch: (input: RequestInfo, init?: RequestInit) =>
        dispatch(id, async () => {
          const { instance, storage } = await getInstance(id);
          try {
            return await instance.fetch(new Request(input, init));
          } finally {
            await storage.flush();
          }
        }),
    };
  }
  return {
    binding: { idFromName: (name: string) => name, get, getByName: get },
    alarm: (alarm: Alarm) =>
      dispatch(alarm.id, () =>
        alarms.deliver(alarm, async (info) => {
          const { instance, storage } = await getInstance(alarm.id);
          if (!instance.alarm) throw new Error("Object has no alarm handler");
          await storage.runAlarm(alarm.version, () =>
            runWithRequestScope(() => instance.alarm!(info), env),
          );
        }),
      ),
  };
}

export function startDurableObjects(
  store: OfflineStore,
  name: string,
  objects: Record<string, string>,
  classes: Record<string, DurableObjectConstructor>,
  bindings: Env,
) {
  const entries = Object.entries(objects);
  if (!entries.length) return;

  const handlers = new Map<string, (alarm: Alarm) => Promise<void>>();
  const alarms = new LocalAlarms(store, name, async (alarm) => {
    await handlers.get(alarm.binding)?.(alarm);
  });
  for (const [binding, type] of entries) {
    const object = namespace(
      store,
      binding,
      classes[type],
      bindings,
      name,
      alarms,
    );
    handlers.set(binding, object.alarm);
    bindings[binding] = object.binding;
  }
  alarms.wake();
  return () => alarms.close();
}
