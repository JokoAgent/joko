import { createConnection, type Socket } from "node:net";
import { endianness } from "node:os";

// The idle protocol is event driven. A wl_display.sync before each sample
// drains pending resume events without blocking the Electron main thread.
const DISPLAY = 1;
const REGISTRY = 2;
const DISCOVERY = 3;
const SEAT = 4;
const NOTIFIER = 5;
const WATCH = 6;
const TIMEOUT_MS = 250;

function words(...values: number[]): Buffer {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => data.writeUInt32LE(value, index * 4));
  return data;
}

interface Sample {
  readonly finish: (value?: number) => void;
  readonly promise: Promise<number | undefined>;
}

export class WaylandIdleClock {
  readonly #channel: Socket;
  readonly #now: () => number;
  readonly #reusable: number[] = [];
  readonly #retired = new Set<number>();
  #nextId = WATCH + 1;
  #reply: number | undefined = DISCOVERY;
  #seat: number | undefined;
  #notifier: number | undefined;
  #version = 0;
  #watching = false;
  #devices: number | undefined;
  #idleStart: number | "active" | undefined;
  #buffer: Buffer = Buffer.alloc(0);
  #pending: Sample | undefined;
  #startup: NodeJS.Timeout;

  constructor(path: string, now: () => number = () => performance.now()) {
    if (endianness() !== "LE") throw new Error("Unsupported Wayland byte order.");
    this.#now = now;
    this.#channel = createConnection(path);
    this.#channel.unref();
    this.#startup = setTimeout(() => this.close(), TIMEOUT_MS);
    this.#channel.once("connect", () => {
      this.#send(DISPLAY, 1, words(REGISTRY));
      this.#send(DISPLAY, 0, words(DISCOVERY));
    });
    this.#channel.on("data", (chunk: Buffer) => this.#receive(chunk));
    this.#channel.on("error", () => this.close());
    this.#channel.once("close", () => this.close());
  }

  get closed(): boolean { return this.#channel.destroyed; }

  close(): void {
    clearTimeout(this.#startup);
    this.#channel.destroy();
    this.#pending?.finish();
  }

  sample(): Promise<number | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    if (this.#pending) return this.#pending.promise;
    let complete!: (value?: number) => void;
    const promise = new Promise<number | undefined>(resolve => { complete = resolve; });
    const timer = setTimeout(() => this.close(), TIMEOUT_MS);
    this.#pending = { promise, finish: value => {
      clearTimeout(timer);
      this.#pending = undefined;
      complete(value);
    } };
    if (this.#reply === undefined) this.#requestSample();
    return promise;
  }

  #requestSample(): void {
    if (this.#retired.size > 16) return this.close();
    this.#reply = this.#reusable.pop() ?? this.#nextId++;
    this.#send(DISPLAY, 0, words(this.#reply));
  }

  #send(object: number, opcode: number, payload: Buffer): void {
    if (!this.closed) this.#channel.write(Buffer.concat([words(object, (payload.length + 8) * 65536 + opcode), payload]));
  }

  #bind(name: number, type: string, version: number, id: number): void {
    const length = type.length + 1;
    const label = Buffer.alloc(Math.ceil(length / 4) * 4);
    label.write(type, "ascii");
    this.#send(REGISTRY, 0, Buffer.concat([words(name, length), label, words(version, id)]));
  }

  #receive(chunk: Buffer): void {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    while (!this.closed && this.#buffer.length >= 8) {
      const length = this.#buffer.readUInt16LE(6);
      if (length < 8 || length % 4) return this.close();
      if (this.#buffer.length < length) return;
      const frame = this.#buffer.subarray(0, length);
      this.#buffer = this.#buffer.subarray(length);
      this.#event(frame.readUInt32LE(0), frame.readUInt16LE(4), frame.subarray(8));
    }
  }

  #global(body: Buffer): void {
    if (body.length < 16) return this.close();
    const name = body.readUInt32LE(0);
    const length = body.readUInt32LE(4);
    if (!name || !length || Math.ceil(length / 4) * 4 + 12 !== body.length || body[7 + length] !== 0) return this.close();
    const type = body.toString("utf8", 8, 7 + length);
    const version = body.readUInt32LE(body.length - 4);
    if (type !== "wl_seat" && type !== "ext_idle_notifier_v1") return;
    if (!version || name === this.#seat || name === this.#notifier) return this.close();
    if (type === "wl_seat" && !this.#seat) this.#seat = name;
    else if (type === "ext_idle_notifier_v1" && !this.#notifier) {
      this.#notifier = name;
      this.#version = Math.min(version, 2);
    } else this.close();
  }

  #event(object: number, opcode: number, body: Buffer): void {
    if (object === REGISTRY && opcode === 0) return this.#global(body);
    if (object === REGISTRY && opcode === 1 && body.length === 4) {
      const name = body.readUInt32LE(0);
      if (name === this.#seat || name === this.#notifier) this.close();
      return;
    }
    if (object === DISPLAY && opcode === 1 && body.length === 4) {
      const id = body.readUInt32LE(0);
      if (!this.#retired.delete(id)) return this.close();
      this.#reusable.push(id);
      return;
    }
    if (object === this.#reply && opcode === 0 && body.length === 4) {
      this.#retired.add(object);
      this.#reply = undefined;
      if (!this.#watching) {
        this.#watching = true;
        clearTimeout(this.#startup);
        if (!this.#seat || !this.#notifier) return this.close();
        this.#bind(this.#seat, "wl_seat", 1, SEAT);
        this.#bind(this.#notifier, "ext_idle_notifier_v1", this.#version, NOTIFIER);
        // Prefer input-only notifications when the compositor supports v2.
        this.#send(NOTIFIER, this.#version === 2 ? 2 : 1, words(WATCH, 0, SEAT));
        if (this.#pending) this.#requestSample();
      } else {
        const elapsed = this.#idleStart === "active" ? 0
          : typeof this.#idleStart === "number" ? this.#now() - this.#idleStart : NaN;
        this.#pending?.finish(this.#devices && Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed) : undefined);
      }
      return;
    }
    if (!this.#watching) return this.close();
    if (object === SEAT && opcode === 0 && body.length === 4) {
      const devices = body.readUInt32LE(0) & 7;
      if (!devices || (this.#devices !== undefined && this.#devices !== devices)) return this.close();
      this.#devices = devices;
      return;
    }
    if (object === WATCH && !body.length) {
      if (opcode === 0 && typeof this.#idleStart !== "number") {
        this.#idleStart = this.#now();
        return;
      }
      if (opcode === 1 && typeof this.#idleStart === "number") {
        this.#idleStart = "active";
        return;
      }
    }
    this.close();
  }
}
