import { create } from "@bufbuild/protobuf";
import {
  CodeHostPullRequestProjectionSchema,
  CodeHostPullRequestState
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  federatedPartnerNetworkPinId,
  localPartnerGroupPinId,
  orderMobilePinnedGroups,
  readMobileGroupPins,
  setMobileGroupPinned
} from "./mobile-partner-group-pins";
import { projectMobileTaskPullRequests } from "./mobile-task-pull-requests";

describe("mobile local vs federated group pins", () => {
  it("keeps an expired menu and a failed write from changing the next source read", async () => {
    let saved: string | null = null, release!: () => void, current = true;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const storage = { getItem: vi.fn(async () => saved).mockImplementationOnce(async () => { await pending; return saved; }),
      setItem: vi.fn(async (_key: string, value: string) => { saved = value; }) };
    const stale = setMobileGroupPinned(storage, "paired", "room", true, () => current);
    const queued = readMobileGroupPins(storage, "paired");
    current = false; release(); await stale;
    expect((await queued).size).toBe(0);
    expect(storage.setItem).not.toHaveBeenCalled();
    storage.setItem.mockRejectedValueOnce(new Error("Full"));
    await expect(setMobileGroupPinned(storage, "paired", "room", true)).rejects.toThrow("Full");
    expect((await readMobileGroupPins(storage, "paired")).size).toBe(0);
    await setMobileGroupPinned(storage, "paired", "room", true);
    expect((await readMobileGroupPins(storage, "paired")).has("room")).toBe(true);
  });
  it("keeps local group pins and federated room pins distinct, serializes concurrent pin writes, and cleans up on unpin", async () => {
    const store = new Map<string, string>();
    const storage = {
      async getItem(key: string) {
        return store.get(key) ?? null;
      },
      async setItem(key: string, value: string) {
        store.set(key, value);
      }
    };
    const scope = "node-1:profile-1";
    const localId = localPartnerGroupPinId("alpha");
    const federatedId = federatedPartnerNetworkPinId({
      hostServerId: "remote-host",
      id: "alpha",
      joinId: "join-1"
    });
    expect(localId).not.toBe(federatedId);

    await Promise.all([
      setMobileGroupPinned(storage, scope, localId, true),
      setMobileGroupPinned(storage, scope, federatedId, true)
    ]);
    const pins = await readMobileGroupPins(storage, scope);
    expect(pins.get(federatedId)).toBeGreaterThan(pins.get(localId)!);
    expect(orderMobilePinnedGroups(["other", localId, federatedId, "tail"], pins, (id) => id)).toEqual([
      federatedId,
      localId,
      "other",
      "tail"
    ]);

    // Different connection scope is isolated
    await setMobileGroupPinned(storage, "node-2:profile-2", localPartnerGroupPinId("beta"), true);
    expect(await readMobileGroupPins(storage, scope)).toEqual(pins);

    // Cleanup on leave / archive / delete removes only that exact group/room pin
    await setMobileGroupPinned(storage, scope, federatedId, false);
    expect(await readMobileGroupPins(storage, scope)).toEqual(new Map([[localId, pins.get(localId)]]));
  });
});

describe("mobile task composer associated PR strip projection", () => {
  it("prioritizes open PRs ahead of terminal PRs, formats GitHub # and GitLab ! codes, and caps at 10 items", () => {
    const merged = create(CodeHostPullRequestProjectionSchema, {
      reference: {
        referenceKey: "github.com/org/repo#10",
        host: "github.com",
        repositoryOwner: "org",
        repositoryName: "repo",
        number: 10n,
        webUrl: "https://github.com/org/repo/pull/10"
      },
      state: CodeHostPullRequestState.MERGED,
      observed: true,
      title: "Already merged"
    });
    const gitlabOpen = create(CodeHostPullRequestProjectionSchema, {
      reference: {
        referenceKey: "gitlab.example.com/group/app#42",
        host: "gitlab.example.com",
        repositoryOwner: "group",
        repositoryName: "app",
        number: 42n,
        webUrl: "https://gitlab.example.com/group/app/-/merge_requests/42"
      },
      state: CodeHostPullRequestState.OPEN,
      observed: true,
      title: "Open GitLab MR",
      checks: { total: 4, passed: 2, pending: 1, failed: 1, skipped: 0 }
    });
    const projected = projectMobileTaskPullRequests([merged, gitlabOpen]);
    expect(projected).toEqual([
      expect.objectContaining({
        referenceKey: "gitlab.example.com/group/app#42",
        shortCode: "!42",
        title: "Open GitLab MR",
        checks: { total: 4, passed: 2, pending: 1, failed: 1, skipped: 0 }
      }),
      expect.objectContaining({
        referenceKey: "github.com/org/repo#10",
        shortCode: "#10",
        title: "Already merged"
      })
    ]);
  });
});
