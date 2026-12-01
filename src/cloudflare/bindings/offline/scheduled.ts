import { CronExpressionParser } from "cron-parser/dist/CronExpressionParser.js";
import type { OfflineStore } from "./store.js";

export function nextSchedule(cron: string, after: number) {
  const fields = cron.trim().toUpperCase().split(/\s+/);
  if (
    fields.length !== 5 ||
    fields.some((field) => field.includes("?")) ||
    fields[2].includes("W")
  )
    throw new Error("Unsupported offline cron expression: " + cron);
  // Cloudflare uses Quartz weekday numbers (Sunday=1). Leave steps and
  // occurrence numbers after / and # intact.
  fields[4] = fields[4].replace(/(^|[,-])(\d+)/g, (_all, separator, number) => {
    const weekday = Number(number);
    if (weekday < 1 || weekday > 7)
      throw new RangeError("Invalid Cloudflare weekday: " + number);
    return separator + (weekday - 1);
  });
  return CronExpressionParser.parse(fields.join(" "), {
    tz: "UTC",
    currentDate: after,
  })
    .next()
    .getTime();
}
// Mobile platforms can suspend the host. Keep the oldest missed invocation
// and coalesce subsequent missed periods when the app becomes active again.
export function startSchedules(
  store: OfflineStore,
  name: string,
  crons: string[],
  fire: (cron: string, time: number) => Promise<void>,
) {
  let closed = false,
    timer: ReturnType<typeof setTimeout>;
  const retries = new Map<string, number>();
  const tick = async () => {
    let next = Infinity;
    await navigator.locks.request(
      "cf-workers-native/cron/" + name,
      async () => {
        for (const cron of crons) {
          if (closed) return;
          const retry = retries.get(cron);
          if (retry !== undefined && retry > Date.now()) {
            next = Math.min(next, retry);
            continue;
          }
          const key = ["cron", cron];
          let due = await store.read<number>(key);
          if (due === undefined) {
            due = nextSchedule(cron, Date.now());
            await store.put(key, due);
          }
          if (due <= Date.now()) {
            try {
              await fire(cron, due);
              retries.delete(cron);
            } catch (error) {
              if (!closed)
                console.error("Offline scheduled handler failed", error);
              const retryAt = Date.now() + 30000;
              retries.set(cron, retryAt);
              next = Math.min(next, retryAt);
              continue;
            }
            due = nextSchedule(cron, Date.now());
            await store.put(key, due);
          }
          next = Math.min(next, due);
        }
      },
    );
    return Math.max(0, Math.min(next - Date.now(), 2147483647));
  };
  const run = () => {
    void tick()
      .catch((error) => {
        if (!closed) console.error("Offline scheduled handler failed", error);
        return 30000;
      })
      .then((ms) => {
        if (!closed) timer = setTimeout(run, ms);
      });
  };
  run();
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}
