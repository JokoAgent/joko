import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { ExternalSessionImportManager, SOURCE_ADAPTERS } from "@joko/orchestrator/testing";
import type { FixtureOptions, OrchestratorE2eFixture, PairedClient } from "./fixture.js";

export const mobileImportPiTitle = "Pi project history checkpoint";
export const mobileImportCodexTitle = "Codex project history checkpoint";
export const mobileImportCodexAnswer = "The original Codex reply describes the copper key.";
const piId = "mobile-history-pi";
const codexId = "b247e56e-9561-45f1-b68c-98191388f130";
export const mobileImportCodexKey = `codex:${codexId}`;
const estimatedSourceBytes = 512 * 1024 * 1024 + 1;

export function nativeMobileImportFixture() {
  const release = new AbortController();
  const sources: { path: string; bytes: string; title: string; workspace: string }[] = [];

  const createAuxiliaryServices: NonNullable<FixtureOptions["createAuxiliaryServices"]> = async (store, dataDirectory, _artifacts, runtime) => {
    const root = dirname(dataDirectory);
    const home = join(root, "external-import-home");
    const first = join(root, "workspace"), second = join(root, "workspace-two");
    const pi = join(home, ".pi", "agent", "sessions"), codex = join(home, ".codex", "sessions");
    await Promise.all([mkdir(pi, { recursive: true }), mkdir(codex, { recursive: true }), mkdir(second)]);
    const now = new Date(), timestamp = now.toISOString();
    const write = async (path: string, title: string, workspace: string, rows: readonly unknown[]) => {
      const bytes = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
      await writeFile(path, bytes);
      sources.push({ path, bytes, title, workspace });
    };
    await write(join(pi, `${piId}.jsonl`), mobileImportPiTitle, first, [
      { type: "session", version: 3, id: piId, timestamp, cwd: first },
      { type: "message", id: "source-user", parentId: null, timestamp, message: {
        role: "user", content: mobileImportPiTitle, timestamp: now.getTime()
      } }
    ]);
    await write(join(codex, `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${codexId}.jsonl`), mobileImportCodexTitle, second, [
      { type: "session_meta", timestamp, payload: { id: codexId, cwd: second, timestamp, source: "cli" } },
      { type: "response_item", timestamp, payload: { type: "message", role: "user",
        content: [{ type: "input_text", text: mobileImportCodexTitle }] } },
      { type: "response_item", timestamp, payload: { type: "message", role: "assistant",
        content: [{ type: "output_text", text: mobileImportCodexAnswer }] } }
    ]);

    return { externalSessionImport: new ExternalSessionImportManager({ store, dataDirectory, homeDir: home, env: {},
      destinations: { root: join(dataDirectory, "managed-workspaces"), workspaces: () => runtime().workspaces,
        models: backend => runtime().sessionHost.listSelectableTaskModels(backend.id),
        validate: target => runtime().sessionHost.validateTarget(target) },
      jokoPaths: { dataDirectories: [dataDirectory], managedRuntimeHomes: [join(dataDirectory, "pi-agent-home")] },
      adapters: SOURCE_ADAPTERS.map(adapter => {
        const fixtureId = adapter.id === "pi" ? piId : adapter.id === "codex" ? codexId : undefined;
        if (fixtureId === undefined) return adapter;
        return { ...adapter,
          async scan(options) {
            const result = await adapter.scan(options);
            // Exercise the aggregate-size confirmation while parsing the original compact on-disk transcripts.
            return { ...result, sessions: result.sessions.map(session => session.sourceSessionId === fixtureId
              ? { ...session, sizeBytes: estimatedSourceBytes } : session) };
          },
          async *parse(source, context) {
            // Keep the Pi source pending until the native client has observed the running batch.
            if (source.sourceSessionId === piId && !release.signal.aborted) await once(release.signal, "abort", { signal: context?.signal });
            yield* adapter.parse(source, context);
          }
        };
      })
    }) };
  };

  return {
    // The Pi history refers to the original task's existing project. It
    // must not point into a private service-managed dialogue directory.
    fixtureOptions: { rootParent: homedir(), createAuxiliaryServices, initialWorkspaceKind: "project" as const },
    release: () => release.abort(),
    async verify(fixture: OrchestratorE2eFixture, manager: PairedClient, originalId: string): Promise<void> {
      const { sessions } = await manager.clients.session.listSessions({});
      if (sessions.length !== 3 || !sessions.some(session => session.sessionId === originalId)) {
        throw new Error("Cross-project import must add exactly two tasks to the original node.");
      }
      for (const source of sources) {
        const session = sessions.find(item => item.displayName === source.title);
        const descriptor = session ? fixture.application.store.getSession(session.sessionId).descriptor : undefined;
        if (!descriptor) throw new Error(`The imported task ${source.title} did not retain its title.`);
        const target = fixture.application.store.getTarget(descriptor.targetId).descriptor;
        if (target.managed || await realpath(target.workspaceRoot) !== await realpath(source.workspace)) {
          throw new Error(`The imported ${source.title} moved projects.`);
        }
        const original = fixture.application.store.getSession(originalId).descriptor;
        if (source.title === mobileImportPiTitle ? target.id !== original.targetId : target.id === original.targetId || target.trusted) {
          throw new Error(`The imported ${source.title} changed the original project or its trust.`);
        }
        if (fixture.application.store.listRuns({ sessionId: descriptor.id }).length !== 0) throw new Error(`The imported ${source.title} started a Run.`);
        if (await readFile(source.path, "utf8") !== source.bytes) throw new Error(`The source bytes for ${source.title} changed.`);
      }
    }
  };
}
