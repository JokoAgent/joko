import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { create } from "@bufbuild/protobuf";
import { ExternalSessionImportJobSchema, ExternalSessionImportService } from "@joko/contracts";
import { expect, it, vi } from "vitest";

import { createExternalSessionImportClient, followExternalSessionImport } from "./external-session-import.js";

const requestId = "00abcdef-1111-4222-8333-000000000001";
const keys = ["pi:one", "claude:two"];

it("ignores another batch and recovers a lost stop from the exact terminal receipt only once", async () => {
  const scope = new AbortController();
  const foreign = create(ExternalSessionImportJobSchema, { requestId: "other", status: "done" });
  const final = create(ExternalSessionImportJobSchema, { requestId, status: "cancelled" });
  const getJob = vi.fn(async () => final).mockResolvedValueOnce(foreign);
  const publish = vi.fn(), stopFailed = vi.fn();
  const cancel = followExternalSessionImport({
    scan: vi.fn(), start: vi.fn(), relocate: vi.fn(), getJob,
    cancel: async () => { throw new Error("Missing stop receipt"); },
    async *watch() { yield foreign; }
  }, requestId, scope.signal, publish, stopFailed);
  try {
    await vi.waitFor(() => expect(getJob).toHaveBeenCalledOnce());
    expect(publish).not.toHaveBeenCalled();
    await cancel();
    await cancel();
    expect(getJob).toHaveBeenCalledTimes(2);
    expect(getJob.mock.calls).toEqual([[requestId, expect.any(AbortSignal)], [requestId, expect.any(AbortSignal)]]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(final);
    expect(stopFailed).not.toHaveBeenCalled();
  } finally { scope.abort(); }
});

it.each(["original", "same keys", "different keys", "revoked", "conflict", "legacy"] as const)(
  "binds an import to its direct or recovered start receipt (%s)", async scenario => {
    const started = vi.fn(), queried = vi.fn();
    const scope = new AbortController();
    const transport = createRouterTransport(router => router.service(ExternalSessionImportService, {
      startExternalSessionImport(request) {
        started(request.requestId, request.keys);
        if (scenario === "legacy") return { job: { requestId: "host-assigned", status: "running" } };
        if (scenario === "conflict") throw new ConnectError("Conflict", Code.AlreadyExists);
        throw new ConnectError("Lost start response", Code.Unavailable);
      },
      getExternalSessionImportJob(request) {
        queried(request.requestId);
        if (scenario === "revoked") scope.abort();
        return { job: { requestId: scenario === "same keys" ? "older-job" : requestId, status: "done",
          items: (scenario === "different keys" ? [...keys].reverse() : keys).map(key => ({ key })) } };
      }
    }));
    const client = createExternalSessionImportClient(transport, scope.signal, () => requestId);
    const reply = client.start(keys);
    if (scenario === "original") await expect(reply).resolves.toMatchObject({ requestId, status: "done" });
    else if (scenario === "legacy") await expect(reply).resolves.toMatchObject({ requestId: "host-assigned" });
    else if (scenario === "revoked") await expect(reply).rejects.toMatchObject({ name: "AbortError" });
    else await expect(reply).rejects.toMatchObject({ code: scenario === "conflict" ? Code.AlreadyExists : Code.Unavailable });
    expect(started).toHaveBeenCalledExactlyOnceWith(requestId, keys);
    if (scenario === "conflict" || scenario === "legacy") expect(queried).not.toHaveBeenCalled();
    else expect(queried).toHaveBeenCalledExactlyOnceWith(requestId);
  });
