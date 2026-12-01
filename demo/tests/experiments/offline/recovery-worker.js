import { offlineWorker } from "../../../../dist/cloudflare/bindings/offline/runtime.js";
import { startSchedules } from "../../../../dist/cloudflare/bindings/offline/scheduled.js";
import { OfflineStore } from "../../../../dist/cloudflare/bindings/offline/store.js";

const workerName = "offline-recovery";
const crons = ["0 0 1 1 *", "0 0 2 1 *"];
class Counter {
  constructor(state) {
    this.state = state;
    state.blockConcurrencyWhile(async () => {
      this.count = (await state.storage.get("count")) ?? 0;
    });
  }
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/get-alarm")
      return Response.json(await this.state.storage.getAlarm());
    if (path === "/write-read") {
      const s = this.state.storage;
      await s.put("value", 1);
      const [, single, multiple, listed] = await Promise.all([
        s.put("value", 2),
        s.get("value"),
        s.get(["value"]),
        s.list(),
      ]);
      return Response.json([
        single,
        multiple.get("value"),
        listed.get("value"),
      ]);
    }
    if (path === "/alarm") {
      await this.state.storage.setAlarm(Date.now() + 200);
      return new Response();
    }
    await this.state.storage.put("count", ++this.count);
    return new Response(String(this.count));
  }
  async alarm({ retryCount, isRetry }) {
    const id = this.state.id.toString();
    if (id === "legacy" || id === "retry-limit" || id === "resume") {
      const observations = JSON.parse(localStorage.getItem(id) ?? "[]");
      observations.push([
        retryCount,
        isRetry,
        await this.state.storage.getAlarm(),
      ]);
      localStorage.setItem(id, JSON.stringify(observations));
      if (id === "legacy" && observations.length === 1) {
        if ((await this.state.storage.getAlarm()) === null) {
          await this.state.storage.setAlarm(42);
          localStorage.setItem(
            "nextAlarm",
            String(await this.state.storage.getAlarm()),
          );
        }
      }
      if (id === "retry-limit" || (id === "resume" && !isRetry)) {
        throw new Error("Test alarm delivery failure");
      }
      return;
    }
    if (id === "a-poison") throw new Error("First alarm fails permanently");
    localStorage.setItem("healthyAlarm", "fired");
  }
}
const handlers = {
  async queue(batch) {
    const message = batch.messages[0];
    if (batch.queue === "dead-letters") {
      localStorage.setItem("deadLetter", message.body);
      return;
    }
    localStorage.setItem("queueAttempt", String(message.attempts));
    // The host tab closes before this handler can acknowledge the message.
    await new Promise(() => {});
  },
  async scheduled(event) {
    if (event.cron === crons[0])
      throw new Error("First schedule fails permanently");
    localStorage.setItem("healthyCron", String(event.scheduledTime));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/variant") {
      const cache = caches.default;
      const language = url.searchParams.get("lang");
      const key = new Request("https://app.invalid/article", {
        headers: { "accept-language": language },
      });
      if (url.searchParams.has("put")) {
        await cache.put(
          key,
          new Response(language, { headers: { vary: "Accept-Language" } }),
        );
        return new Response();
      }
      if (url.searchParams.has("delete"))
        return new Response(String(await cache.delete(key)));
      return (await cache.match(key)) ?? new Response("miss");
    }
    if (url.pathname === "/job") {
      await env.JOBS.send("poison");
      return new Response();
    }
    return env.COUNTERS.getByName(url.searchParams.get("id")).fetch(request);
  },
};
const plan = {
  name: workerName,
  objects: { COUNTERS: "Counter" },
  kv: [],
  r2: [],
  producers: { JOBS: { queue: "jobs" } },
  consumers: [
    { queue: "jobs", max_retries: 1, dead_letter_queue: "dead-letters" },
    { queue: "dead-letters" },
  ],
};
const seed = new OfflineStore(workerName);
if (!localStorage.getItem("initialized")) {
  // Seed two missed schedules to test catch-up without advancing real time.
  await seed.put(["alarm", "COUNTERS", "legacy"], 42);
  await seed.put(["alarm", "COUNTERS", "retry-limit"], {
    version: "last-delivery",
    time: 42,
    due: 42,
    attempts: 6,
  });
  for (const cron of crons) await seed.put(["cron", cron], 123456);
  await seed.put(["cache", "default", "https://app.invalid/article"], {
    status: 200,
    statusText: "OK",
    headers: [["vary", "Accept-Language"]],
    bytes: new TextEncoder().encode("en").buffer,
    expires: Date.now() + 300000,
    vary: [["Accept-Language", "en"]],
  });
  localStorage.setItem("initialized", "yes");
}
seed.close();
const runtime = offlineWorker(
  handlers,
  plan,
  { Counter },
  () => ({}),
  (store, fire) => startSchedules(store, workerName, crons, fire),
);
runtime.start({});
window.call = async (path) => {
  const response = await runtime.fetch(
    new Request(new URL(path, location.href)),
    {},
    {},
  );
  return response.text();
};
