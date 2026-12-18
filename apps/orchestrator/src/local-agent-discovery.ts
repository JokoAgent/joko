import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { acquireCrossProcessFileLocksSync } from "./cross-process-file-lock.js";

/** Publishes only the committed, persistent profile's loopback endpoint. */
export class LocalAgentDiscovery {
  readonly #file: string;
  readonly #lock: string;
  #owner: { id: string; lease: NonNullable<ReturnType<typeof acquireCrossProcessFileLocksSync>> } | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #port: number | undefined;

  constructor(private readonly directory: string) {
    this.#file = join(directory, "discovery.json");
    this.#lock = join(directory, "host.lock");
  }

  start(address: AddressInfo | string | null): void {
    if (this.#closed || this.#port !== undefined || !address || typeof address === "string" || address.address !== "127.0.0.1"
      || !Number.isInteger(address.port) || address.port < 1 || address.port > 65535) return;
    this.#port = address.port;
    this.#publish(1_000);
  }

  get instance(): string | undefined {
    if (!this.#owner) return undefined;
    if (this.#owner.lease.isHeld()) return this.#owner.id;
    this.#owner.lease.release();
    this.#owner = undefined;
    this.#schedule(1_000);
    return undefined;
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#retry);
    const owner = this.#owner;
    if (!owner) return;
    this.#owner = undefined;
    try {
      if (owner.lease.isHeld() && regularFile(this.#file) && lstatSync(this.#file).size <= 1024
        && JSON.parse(readFileSync(this.#file, "utf8")).instance === owner.id && owner.lease.isHeld()) unlinkSync(this.#file);
    } catch { /* A missing or replaced record does not belong to this lifetime. */ }
    finally { owner.lease.release(); }
  }

  #schedule(delay: number): void {
    if (this.#closed) return;
    this.#retry = setTimeout(() => this.#publish(Math.min(30_000, delay * 2)), delay);
    this.#retry.unref();
  }

  #publish(delay: number): void {
    if (this.#closed) return;
    let lease: ReturnType<typeof acquireCrossProcessFileLocksSync>;
    let temporary: string | undefined;
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const directory = lstatSync(this.directory);
      if (!directory.isDirectory() || directory.isSymbolicLink()
        || process.platform !== "win32" && (directory.mode & 0o077) !== 0) throw new Error("Untrusted discovery directory.");
      regularFile(this.#lock);
      lease = acquireCrossProcessFileLocksSync([this.#lock], { label: "local-agent-host" });
      if (!lease) throw new Error("Local agent discovery is in use.");
      regularFile(this.#file);
      const id = randomUUID();
      const path = join(this.directory, id + ".tmp");
      writeFileSync(path, JSON.stringify({ protocol: 1, port: this.#port, instance: id }), { flag: "wx", mode: 0o600 });
      temporary = path;
      if (!lease.isHeld()) throw new Error("Local agent discovery changed.");
      renameSync(path, this.#file);
      this.#owner = { id, lease };
    } catch {
      if (temporary) try { unlinkSync(temporary); } catch { /* Never remove a different publisher's file. */ }
      lease?.release();
      this.#schedule(delay);
    }
  }
}

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Invalid local agent discovery file.");
  return true;
}
