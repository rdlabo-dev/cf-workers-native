// Producers and handlers may request another wake while a delivery is running.
// Keep the earliest deadline; delivery itself is serialized by the binding's Web Lock.
export class WakeTimer {
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = Infinity;
  private stopped = false;

  constructor(
    private run: () => Promise<void>,
    private errorMessage: string,
    private retryDelay: number,
  ) {}

  get closed() {
    return this.stopped;
  }

  wake(ms = 0) {
    const delay = Math.max(0, ms);
    const deadline = Date.now() + delay;
    if (this.stopped || deadline >= this.deadline) return;
    this.deadline = deadline;
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.deadline = Infinity;
        void this.run().catch((error) => {
          if (this.stopped) return;
          console.error(this.errorMessage, error);
          this.wake(this.retryDelay);
        });
      },
      Math.min(delay, 2147483647),
    );
  }

  close() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}
