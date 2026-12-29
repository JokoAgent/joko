import { create } from "@bufbuild/protobuf";
import { createServer } from "node:http";
import { once } from "node:events";
import { McpAppOperation, McpAppServiceOperateRequestSchema, McpInitializeIssue_Category as Category } from "@joko/contracts";
import { AppConnection } from "./connection.js";
import { createMcpAppConnectService } from "./connect-service.js";
import type { McpAppSurfaces } from "./surface.js";
import { Code, type HandlerContext } from "@connectrpc/connect";
import { McpAppNativeOperation, McpAppNativeServiceOperateRequestSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import type { McpAppsManager } from "./manager.js";
import type { ConnectionManager } from "../connection-manager.js";
import { createMcpAppNativeService } from "./native-service.js";

function fixture() {
  let current = true;
  const connection = { id: "connection", deviceId: "native-device" };
  const host = { open: vi.fn(async () => ({ viewId: "view", html: "Private View", csp: "default-src 'none'", prefersBorder: true,
    policy: { frameDomains: ["https://frames.example.test"] } })), releaseCaller: vi.fn(async () => {}), teardown: vi.fn(async () => {}),
    readAsset: vi.fn(async () => ({ body: Buffer.from("body{}"), mimeType: "text/css" })),
    dispatch: vi.fn(async () => {}), poll: vi.fn(async () => []), cancelOpen: vi.fn(async () => {}) };
  const manager = { host, nativeDevice: vi.fn(() => true), callerForDevice: vi.fn(() => "device:connection"), retainNativeView: vi.fn() };
  const connections = { authenticate: vi.fn(() => connection),
    isLocalDesktopHostConnection: vi.fn((candidate: typeof connection) => candidate === connection && current), fence: vi.fn(() => { if (!current) throw new Error("revoked"); }), onRevoked: vi.fn(() => () => {}) };
  const operate = createMcpAppNativeService(manager as unknown as McpAppsManager, connections as unknown as ConnectionManager).operate!;
  const request = create(McpAppNativeServiceOperateRequestSchema, { operation: McpAppNativeOperation.OPEN, view: { sessionId: "task", cardId: "card", uiOwnerId: "native-owner", openId: "open" } });
  const context = (headers: Record<string, string> = {}) => ({ requestHeader: new Headers(headers), signal: new AbortController().signal }) as HandlerContext;
  return { manager, connections, host, operate, request, context, revoke: () => { current = false; } };
}
it("classifies real MCP initialization failures without following redirects or publishing HTTP data", async () => {
  let status = 401, challenge = "", redirected = false;
  const server = createServer((request, response) => {
    if (request.url === "/target") redirected = true;
    if (status === 0) { request.socket.destroy(); return; }
    response.writeHead(status, { "www-authenticate": challenge, location: "/target" }).end("secret-body");
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    for (const [result, header, category] of [
      [401, 'Basic realm="tenant, Bearer secret"', Category.UNAUTHORIZED],
      [401, 'Basic realm="secret", bearer=abc', Category.UNAUTHORIZED],
      [401, 'Basic realm="secret", bEaReR scope="read"', Category.BEARER_CHALLENGE],
      [403, 'Bearer realm="secret"', Category.HTTP_CLIENT],
      [307, "", Category.HTTP_REDIRECT], [503, "", Category.HTTP_SERVER], [0, "", Category.NETWORK]
    ] as const) {
      status = result; challenge = header;
      const f = fixture();
      const failed = async () => {
        const connection = new AppConnection({ id: "original", transport: result === 403 ? "sse" : "http",
          url: "http://127.0.0.1:" + address.port + "/private" });
        try { await connection.getClient(); throw new Error("Unexpected success"); }
        finally { await connection.close(); }
      };
      f.host.open.mockImplementation(failed);
      const supply = vi.fn();
      const web = createMcpAppConnectService(f.manager as unknown as McpAppsManager,
        { supply } as unknown as McpAppSurfaces, f.connections as unknown as ConnectionManager).operate!;
      const open = create(McpAppServiceOperateRequestSchema, { ...f.request.view!, operation: McpAppOperation.OPEN });
      for (const reply of [await web(open, f.context()), await f.operate(f.request, f.context())]) {
        expect(reply).toMatchObject({ initializeIssue: { category, ...(result && { httpStatus: result }) } });
        expect(JSON.stringify(reply)).not.toMatch(/secret|private|Bearer|127\.0\.0\.1|target|Private View/u);
      }
      expect(supply).not.toHaveBeenCalled(); expect(f.manager.retainNativeView).not.toHaveBeenCalled();
      expect(redirected).toBe(false);
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it("excludes browser fetch and non-native devices before reading private documents", async () => {
  const f = fixture();
  for (const name of ["origin", "sec-fetch-mode", "sec-fetch-site", "sec-fetch-dest"]) {
    await expect(f.operate(f.request, f.context({ [name]: "cors" }))).rejects.toMatchObject({ code: Code.PermissionDenied });
  }
  f.manager.nativeDevice.mockReturnValue(false);
  await expect(f.operate(f.request, f.context())).rejects.toMatchObject({ code: Code.PermissionDenied });
  expect(f.host.open).not.toHaveBeenCalled();
});
it("binds private native documents and transport to the original authenticated device and task", async () => {
  const f = fixture(), response = await f.operate(f.request, f.context());
  expect(response.document).toMatchObject({ html: "Private View", viewId: "view", frameDomains: ["https://frames.example.test"] });
  expect(f.manager.callerForDevice).toHaveBeenCalledWith("connection", "native-device", "native-owner");
  expect(f.host.open).toHaveBeenCalledWith("device:connection", "task", "card", {}, "open", false, expect.any(Function));
  expect(f.manager.retainNativeView).toHaveBeenCalledWith("view", expect.any(Function));
  f.request.operation = McpAppNativeOperation.MESSAGE; f.request.view!.viewId = "view";
  f.request.messageJson = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await f.operate(f.request, f.context());
  expect(f.host.dispatch).toHaveBeenCalledWith("device:connection", "task", "view", { jsonrpc: "2.0", id: 1, method: "tools/list" });
});
it("binds local page access to the original live desktop connection, independently of client flags", async () => {
  const f = fixture();
  f.manager.callerForDevice.mockReturnValue("window:connection:native-owner");
  await f.operate(f.request, f.context());
  const proof = (f.host.open.mock.calls[0] as unknown[])[6] as () => boolean;
  expect(proof()).toBe(true);
  expect(f.connections.isLocalDesktopHostConnection).toHaveBeenCalledWith(f.connections.authenticate.mock.results[0]?.value);
  f.revoke();
  expect(proof()).toBe(false);
});

it("fences package assets to the native desktop window and drops a read after revocation", async () => {
  const f = fixture();
  f.request.supportsPackageAssets = true;
  f.request.view!.viewId = "view";
  f.request.operation = McpAppNativeOperation.READ_ASSET;
  f.request.assetPath = "theme/style.css";
  await expect(f.operate(f.request, f.context())).rejects.toMatchObject({ code: Code.InvalidArgument });
  expect(f.host.readAsset).not.toHaveBeenCalled();
  f.manager.callerForDevice.mockReturnValue("window:connection:native-owner");
  const result = await f.operate(f.request, f.context());
  expect(f.host.readAsset).toHaveBeenCalledExactlyOnceWith("window:connection:native-owner", "task", "view", "theme/style.css", expect.any(AbortSignal));
  expect(result.assetMimeType).toBe("text/css");
  f.host.readAsset.mockImplementationOnce(async () => { f.revoke(); return { body: Buffer.from("private"), mimeType: "text/css" }; });
  await expect(f.operate(f.request, f.context())).rejects.toMatchObject({ code: Code.FailedPrecondition });
});
it("reclaims a late native open when the Connection is revoked during resource loading", async () => {
  const f = fixture();
  f.host.open.mockImplementation(async () => { f.revoke(); return { viewId: "view", html: "Private View", csp: "", prefersBorder: true, policy: { frameDomains: [] } }; });
  await expect(f.operate(f.request, f.context())).rejects.toMatchObject({ code: Code.FailedPrecondition });
  expect(f.host.teardown).toHaveBeenCalledWith("device:connection", "task", "view");
  expect(f.manager.retainNativeView).not.toHaveBeenCalled();
});
