import { createCipheriv } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { downloadWeComMedia } from "./download.js";

const { dns, request } = vi.hoisted(() => ({
  dns: vi.fn<(hostname: string, options: { all: true }) => Promise<LookupAddress[]>>(),
  request: vi.fn<(options: RequestOptions, receive: (response: IncomingMessage) => void) => EventEmitter>()
}));
vi.mock("node:dns/promises", async (original) => ({ ...await original<typeof import("node:dns/promises")>(), lookup: dns }));
vi.mock("node:https", async (original) => ({ ...await original<typeof import("node:https")>(), request }));

const coordinate = { providerUrl: "https://files.example/attachment", aesKey: null, fileName: "attachment.txt",
  mimeType: null, maximumBytes: 16 };

beforeEach(() => {
  dns.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  request.mockReset();
});

describe("WeCom attachment download", () => {
  it("pins each checked connection, keeps the filename and uses the SDK to decrypt the attachment", async () => {
    const key = Buffer.alloc(32, 7);
    const plaintext = Buffer.from("meeting notes");
    const padding = 32 - plaintext.length;
    const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16)).setAutoPadding(false);
    const ciphertext = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.alloc(padding, padding)])), cipher.final()]);
    dns.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "93.184.216.35", family: 4 }]);
    respondWith(302, { location: "https://cdn.example/notes" });
    respondWith(200, { "content-disposition": "attachment; filename*=UTF-8''meeting%20notes.txt" }, ciphertext);

    expect(await downloadWeComMedia({ ...coordinate, aesKey: key.toString("base64") }, new AbortController().signal))
      .toEqual({ buffer: plaintext, filename: "meeting notes.txt" });
    expect(dns.mock.calls.map(([hostname]) => hostname)).toEqual(["files.example", "cdn.example"]);
    expect(request).toHaveBeenNthCalledWith(1, expect.objectContaining({ hostname: "93.184.216.34", servername: "files.example", path: "/attachment" }), expect.any(Function));
    expect(request).toHaveBeenNthCalledWith(2, expect.objectContaining({ hostname: "93.184.216.35", servername: "cdn.example", path: "/notes" }), expect.any(Function));
  });

  it("stops a chunked body at the byte limit", async () => {
    respondWith(200, {}, Buffer.from("example"), Buffer.from(" attachment text"));
    await expect(downloadWeComMedia(coordinate, new AbortController().signal)).rejects.toMatchObject({ code: "payload_too_large" });
  });

  it("requires a public DNS answer before requesting any bytes", async () => {
    dns.mockResolvedValueOnce([{ address: "198.51.100.1", family: 4 }]);
    await expect(downloadWeComMedia(coordinate, new AbortController().signal)).rejects.toMatchObject({ code: "provider_rejected" });
    expect(request).not.toHaveBeenCalled();
  });
});

function respondWith(statusCode: number, headers: IncomingHttpHeaders, ...chunks: Buffer[]): void {
  request.mockImplementationOnce((_options, receive) => Object.assign(new EventEmitter(), {
    end: () => receive(Object.assign(Readable.from(chunks), { statusCode, headers }) as unknown as IncomingMessage)
  }));
}
