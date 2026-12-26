import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { OperationState, PermissionMode, RunState } from "@joko/contracts";
import { expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

it("moves a real Pi on-demand turn from the pinned query to a normal isolated write exactly once", { timeout: 150_000 }, async () => {
  const calls: { tools: string[]; last: string }[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: ({ request }) => {
    const tools = (request.body["tools"] as { function: { name: string } }[] ?? []).map(row => row.function.name).sort();
    const last = JSON.stringify((request.body["messages"] as unknown[]).at(-1));
    calls.push({ tools, last });
    if (calls.length === 1) return { kind: "tool", name: "joko_project_query", callId: randomUUID(),
      arguments: { operation: "snapshot_read", arguments_json: JSON.stringify({ path: "README.md" }) } };
    if (calls.length === 2) return { kind: "tool", name: "joko_request_worktree", callId: randomUUID(), arguments: {} };
    if (calls.length === 3) return { kind: "text", text: "Preparing the worktree." };
    if (calls.length === 4) return { kind: "tool", name: "write", callId: randomUUID(),
      arguments: { path: "result.txt", content: "isolated result\n" } };
    return { kind: "text", text: "Wrote the result." };
  } });
  try {
    const owner = await fixture.pair();
    const root = fixture.workspaceDirectory;
    const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: root, windowsHide: true })).stdout.trim();
    await git("init", "-b", "main");
    await git("config", "user.email", "project@example.test");
    await git("config", "user.name", "Project test");
    await writeFile(join(root, "README.md"), "original-boundary-4407\n");
    await git("add", "README.md");
    await git("commit", "-m", "original project");
    const pin = await git("rev-parse", "HEAD");
    const availability = await owner.clients.worktree.probeTargetWorktree({ targetId: "workspace-real-pi" });
    expect(availability.onDemandAvailable).toBe(true);
    const create = createSessionMutation({ backendId: "pi", targetId: "workspace-real-pi", displayName: "Pinned project",
      providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS,
      useWorktree: true, worktreeSourceRef: "main" });
    if (create.payload.case !== "createSession") throw new Error("Missing task creation.");
    create.payload.value.worktreeOnDemand = true;
    const receipt = await submit(owner.clients.operation, owner.connectionId, create);
    expect(receipt.state, receipt.error?.message).toBe(OperationState.SUCCEEDED);
    const sessionId = sessionIdFrom(receipt);
    const store = fixture.application.store;
    const before = store.getSession(sessionId).descriptor;
    expect(before.worktree).toMatchObject({ checkoutPending: true, sourceCommit: pin });
    const isolated = before.worktree!.path;
    await expect(readFile(join(isolated, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await git("checkout", "-b", "later");
    await writeFile(join(root, "README.md"), "unrelated-changes\n");
    await git("commit", "-am", "advance project");
    await git("branch", "-f", "main", "HEAD");
    const text = "Read the original README and write the result into the isolated project.";
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(sessionId, BigInt(before.binding.generation), text)));
    await waitFor(async () => store.getRun(runId).descriptor, run => run.endedAt !== undefined, "Checkout and resume", 75_000);
    const observed = await owner.clients.run.getRun({ runId });
    expect(observed.run?.state, JSON.stringify(calls)).toBe(RunState.SUCCEEDED);
    expect(calls).toHaveLength(5);
    for (const call of calls.slice(0, 3)) expect(call.tools).toEqual(["joko_project_query", "joko_request_worktree"]);
    expect(calls[1]!.last).toContain("original-boundary-4407");
    expect(calls[1]!.last).not.toContain("unrelated-changes");
    expect(calls[2]!.last).toContain("Checkout requested");
    expect(calls[3]!.last).toContain(text);
    expect(calls[3]!.tools).toContain("write");
    expect(calls[3]!.tools).not.toContain("joko_request_worktree");
    const after = store.getSession(sessionId).descriptor;
    expect(after.binding).toEqual({ ...before.binding, generation: before.binding.generation + 1 });
    expect(after.worktree?.checkoutPending).toBeUndefined();
    expect(after.worktree?.sourceCommit).toBe(pin);
    expect(await readFile(join(isolated, "result.txt"), "utf8")).toBe("isolated result\n");
    await expect(readFile(join(root, "result.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(store.listRuns({ sessionId })).toHaveLength(1);
    expect(store.listAttempts(runId)).toHaveLength(2);
    expect(store.listEvents({ sessionId, limit: 500 }).filter(event => event.payload.type === "done")).toHaveLength(1);
  } finally { await fixture.close(); }
});
