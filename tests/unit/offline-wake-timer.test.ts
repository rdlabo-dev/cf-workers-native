import { afterEach, expect, it, vi } from "vitest";
import { WakeTimer } from "../../src/cloudflare/bindings/offline/wake-timer.js";

afterEach(() => vi.useRealTimers());

it("keeps the earliest wake and cancels the superseded timer", async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {});
  const timer = new WakeTimer(run, "Delivery failed", 1000);
  timer.wake(50);
  timer.wake(5);
  timer.wake(20);
  await vi.advanceTimersByTimeAsync(4);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(50);
  expect(run).toHaveBeenCalledTimes(1);
});

it("does not schedule a retry if an in-flight delivery fails after close", async () => {
  vi.useFakeTimers();
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((_, reject) => {
    fail = reject;
  });
  const run = vi.fn(() => pending);
  const timer = new WakeTimer(run, "Delivery failed", 1000);
  timer.wake();
  await vi.advanceTimersByTimeAsync(0);
  timer.close();
  fail(new Error("Host closed"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(run).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
