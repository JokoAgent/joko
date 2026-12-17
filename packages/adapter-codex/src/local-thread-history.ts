import { lstatSync, realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AdapterContext, NativeSessionBinding } from "@joko/core";
import {
  CodexThreadLocations, historyHomeForRollout, locateDamagedCodexThreadIndex, readFirstRolloutLine,
  type CodexThreadLocation
} from "./thread-locations.js";

export interface LocalCodexHistory {
  readonly accountsDirectory: string;
  /** Captured only after the product has adopted this local native thread. */
  capture(context: AdapterContext, binding: NativeSessionBinding): {
    check(): void;
    completedTurn(): string | undefined;
  } | undefined;
}

export interface PreparedCodexRollout {
  readonly path: string;
  readonly external: boolean;
  check(): void;
}

function unavailable(): never {
  throw new Error("Cannot verify the original Codex history location.");
}

function same(a: string, b: string): boolean {
  return relative(a, b) === "";
}

function stamp(file: string): string {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.size || !same(realpathSync.native(file), file)) unavailable();
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
}

/** The account directory is private to the Backend. Never discover homes
 * from the supplied index, a task's environment, or a remote workspace. */
export function localCodexThreadHistory(
  authority: LocalCodexHistory | undefined, profile: string, context: AdapterContext, binding: NativeSessionBinding, assertCurrent: () => void
) {
  const id = binding.nativeSessionId;
  if (!authority || !id || !/^[a-zA-Z0-9-]{1,100}$/u.test(id) || context.target.remoteWorkspace || context.hostedExecution
    || context.runtimePolicy === "review_read_only") return;
  const owner = authority.capture(context, binding);
  if (!owner) return;
  const accounts = authority.accountsDirectory;
  const index = join(accounts, "thread-index");
  const directory = join(index, "locations");
  const check = () => { context.signal.throwIfAborted(); assertCurrent(); owner.check(); };
  const checkDirectory = () => {
    check();
    if (!same(realpathSync.native(directory), directory)) unavailable();
  };
  const checkHome = (home: string) => {
    if (!isAbsolute(home) || !same(home, profile) && (!same(dirname(home), accounts) || same(home, index))) unavailable();
  };
  const checkPath = (location: CodexThreadLocation) => {
    const file = location.path;
    if (location.threadId !== id || !isAbsolute(file) || resolve(file) !== file || !file.endsWith(".jsonl")) unavailable();
    const home = historyHomeForRollout(file);
    checkHome(home);
    checkHome(location.sqliteHome ?? home);
  };
  let requiredTurn: string | undefined;
  const locate = async () => {
    checkDirectory();
    requiredTurn ??= owner.completedTurn();
    if (!requiredTurn || owner.completedTurn() !== requiredTurn) unavailable();
    const candidate = await locateDamagedCodexThreadIndex({
      threadId: id, accountsDirectory: accounts, sharedHome: profile,
      expectedTurnId: requiredTurn, expectedWorkspace: await realpath(context.target.workspaceRoot),
      isCurrent: () => { checkDirectory(); return owner.completedTurn() === requiredTurn; }
    });
    checkDirectory();
    if (!candidate || owner.completedTurn() !== requiredTurn) unavailable();
    checkPath(candidate);
    return candidate;
  };
  const checkOwner = () => {
    check();
    if (requiredTurn && owner.completedTurn() !== requiredTurn) unavailable();
  };
  const validate = async (file: string, sqliteHome: string) => {
    checkPath({ threadId: id, path: file, sqliteHome });
    const identity = stamp(file);
    const header = JSON.parse(await readFirstRolloutLine(file) ?? "null") as {
      type?: string; payload?: { id?: string; cwd?: string };
    } | null;
    if (header?.type !== "session_meta" || header.payload?.id !== id || typeof header.payload.cwd !== "string"
      || !isAbsolute(header.payload.cwd) || !same(header.payload.cwd, await realpath(context.target.workspaceRoot))) unavailable();
    const external = !same(sqliteHome, profile);
    if (external || !same(historyHomeForRollout(file), profile)) {
      const current = await locate();
      if (!same(current.path, file) || !same(current.sqliteHome!, sqliteHome)) unavailable();
    }
    const assertDispatch = () => {
      checkOwner();
      checkDirectory();
      if (stamp(file) !== identity) unavailable();
    };
    assertDispatch();
    return { path: file, external, check: assertDispatch };
  };
  const recovery = { check: checkOwner, checkDirectory, checkPath, locate };
  return {
    async prepare(): Promise<PreparedCodexRollout | undefined> {
      check();
      try { checkDirectory(); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      let prepared: PreparedCodexRollout | undefined;
      const locations = new CodexThreadLocations(directory, async (_, file, sqliteHome) => {
        // Native archived threads must first follow the explicit unarchive handshake.
        if (relative(historyHomeForRollout(file), file).split(sep)[0] === "sessions") {
          prepared = await validate(file, sqliteHome);
        }
        return file;
      }, recovery);
      await locations.prepareResume(id, async () => undefined);
      prepared?.check();
      return prepared;
    },
    async record(file: string) {
      // Only a native thread read in the active profile may seed an index.
      check();
      checkPath({ threadId: id, path: file, sqliteHome: profile });
      if (!same(historyHomeForRollout(file), profile)) return;
      for (const dir of [accounts, index, directory]) {
        check();
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (!same(await realpath(dir), dir)) unavailable();
      }
      const prepared = await validate(file, profile);
      const locations = new CodexThreadLocations(directory, undefined, { ...recovery, check: prepared.check });
      const previous = await locations.readStorage(id);
      if (previous?.rolloutPath !== file || previous.sqliteHome !== profile) await locations.record(id, file, profile);
    }
  };
}
