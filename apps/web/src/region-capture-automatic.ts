export type ScrollState = "manual" | "starting" | "automatic" | "unavailable";

/** Advance only after a frame has been examined. Revoking a run invalidates
 * its pending start or wheel acknowledgement, including after a fast restart. */
export class CaptureAutoScroll {
  private state: ScrollState = "manual";
  private generation = 0;
  private waiting = false;
  private still = 0;

  constructor(private readonly request: (command: "start" | "stop" | "step") => Promise<boolean>,
    private readonly publish: (state: ScrollState) => void) {}

  private set(state: ScrollState) {
    this.state = state;
    this.publish(state);
  }

  async toggle() {
    if (this.state === "automatic" || this.state === "starting") { this.stop(); return; }
    const generation = ++this.generation;
    this.set("starting");
    const enabled = await this.request("start").catch(() => false);
    if (this.generation !== generation) return;
    this.still = 0;
    this.set(enabled ? "automatic" : "unavailable");
  }

  stop() {
    if (this.state !== "starting" && this.state !== "automatic") return;
    this.generation++;
    this.waiting = false;
    this.set("manual");
    void this.request("stop").catch(() => false);
  }

  sample(offset: number | undefined) {
    if (this.state !== "automatic") return;
    if (offset === undefined || (offset === 0 && ++this.still >= 8)) { this.stop(); return; }
    if (offset) this.still = 0;
    if (this.waiting) return;
    this.waiting = true;
    const generation = this.generation;
    void this.request("step").catch(() => false).then(accepted => {
      if (this.generation !== generation) return;
      this.waiting = false;
      if (!accepted) {
        this.stop();
        this.set("unavailable");
      }
    });
  }
}
