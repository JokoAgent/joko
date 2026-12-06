import { describe, expect, it, vi } from "vitest";

import {
  materializeWorkspaceGlbSource,
  materializeWorkspaceGltfSource,
  resolveWorkspaceGltfResourcePath
} from "./workspace-gltf-source.js";

describe("workspace glTF source", () => {
  it("resolves only relative resources that remain inside the workspace", () => {
    expect(resolveWorkspaceGltfResourcePath("models/robot/scene.gltf", "../shared/body.bin")).toBe("models/shared/body.bin");
    expect(resolveWorkspaceGltfResourcePath("models/scene.gltf", "textures%2Fbase.png?rev=1")).toBe("models/textures/base.png");
    expect(resolveWorkspaceGltfResourcePath("scene.gltf", "../secret.bin")).toBeUndefined();
    expect(resolveWorkspaceGltfResourcePath("scene.gltf", "C:/secret.bin")).toBeUndefined();
    expect(resolveWorkspaceGltfResourcePath("scene.gltf", "https://example.invalid/model.bin")).toBeUndefined();
    expect(resolveWorkspaceGltfResourcePath("scene.gltf", "\\\\server\\share.bin")).toBeUndefined();
  });

  it("rebinds buffers and images to owned blob URLs and revokes every URL", async () => {
    const blobs: Blob[] = [];
    const revoked: string[] = [];
    const loadResource = vi.fn(async (path: string) => new Blob([path]));
    const source = await materializeWorkspaceGltfSource({
      sourceUrl: "blob:root",
      modelPath: "models/scene.gltf",
      loadResource,
      fetchSource: vi.fn(async () => new Response(JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "scene.bin" }, { uri: "scene.bin" }, { uri: "data:application/octet-stream,%FF+%00" }],
        images: [{ uri: "textures/base.png" }, { uri: "data:image/png;base64,%2Fw==" }, { uri: "data:image/png;base64,%2Fw==" }]
      }))) as typeof fetch,
      createObjectUrl: (blob) => `blob:owned-${blobs.push(blob)}`,
      revokeObjectUrl: (url) => revoked.push(url)
    });
    expect(loadResource.mock.calls.map(([path]) => path)).toEqual(["models/scene.bin", "models/textures/base.png"]);
    expect(source.url).toBe("blob:owned-5");
    expect(blobs[1]!.type).toBe("application/octet-stream");
    expect(new Uint8Array(await blobs[1]!.arrayBuffer())).toEqual(Uint8Array.of(255, 43, 0));
    expect(blobs[3]!.type).toBe("image/png");
    expect(new Uint8Array(await blobs[3]!.arrayBuffer())).toEqual(Uint8Array.of(255));
    expect(JSON.parse(await blobs[4]!.text())).toMatchObject({
      buffers: [{ uri: "blob:owned-1" }, { uri: "blob:owned-1" }, { uri: "blob:owned-2" }],
      images: [{ uri: "blob:owned-3" }, { uri: "blob:owned-4" }, { uri: "blob:owned-4" }]
    });
    source.dispose();
    source.dispose();
    expect(revoked).toEqual(["blob:owned-1", "blob:owned-2", "blob:owned-3", "blob:owned-4", "blob:owned-5"]);
  });

  it("rejects remote resources before asking the workspace loader", async () => {
    const loadResource = vi.fn(async () => new Blob());
    await expect(materializeWorkspaceGltfSource({
      sourceUrl: "blob:root",
      modelPath: "models/scene.gltf",
      loadResource,
      fetchSource: vi.fn(async () => new Response(JSON.stringify({
        asset: { version: "2.0" },
        buffers: [{ uri: "https://example.invalid/scene.bin" }]
      }))) as typeof fetch,
      createObjectUrl: () => "blob:unused",
      revokeObjectUrl: () => undefined
    })).rejects.toThrow(/unavailable resource/u);
    expect(loadResource).not.toHaveBeenCalled();
  });

  it("inspects GLB JSON and blocks external runtime fetches", async () => {
    const loadResource = vi.fn(async () => new Blob());
    const bytes = glbBytes({
      asset: { version: "2.0" },
      images: [{ uri: "https://example.invalid/texture.png" }]
    });
    await expect(materializeWorkspaceGlbSource({
      sourceUrl: "blob:root",
      modelPath: "models/scene.glb",
      loadResource,
      fetchSource: vi.fn(async () => new Response(bytes)) as typeof fetch,
      createObjectUrl: () => "blob:unused",
      revokeObjectUrl: () => undefined
    })).rejects.toThrow(/unavailable resource/u);
    expect(loadResource).not.toHaveBeenCalled();
  });

  it("rebinds an embedded GLB texture while preserving its binary chunk", async () => {
    const blobs: Blob[] = [];
    const revoked: string[] = [];
    const loadResource = vi.fn(async () => new Blob());
    const tail = Uint8Array.of(4, 0, 0, 0, 0x42, 0x49, 0x4e, 0, 11, 12, 13, 14);
    const bytes = glbBytes({
      asset: { version: "2.0" },
      buffers: [{ byteLength: 4 }],
      images: [{ uri: "data:image/png;base64,AA==" }]
    }, tail);
    const source = await materializeWorkspaceGlbSource({
      modelPath: "models/scene.glb", sourceUrl: "blob:root", loadResource,
      fetchSource: async () => new Response(bytes),
      createObjectUrl: (blob) => `blob:owned-${blobs.push(blob)}`,
      revokeObjectUrl: (url) => revoked.push(url)
    });
    expect(loadResource).not.toHaveBeenCalled();
    expect(source.url).toBe("blob:owned-2");
    const output = await blobs[1]!.arrayBuffer();
    const view = new DataView(output);
    expect(view.getUint32(8, true)).toBe(output.byteLength);
    const jsonLength = view.getUint32(12, true);
    expect(JSON.parse(new TextDecoder().decode(new Uint8Array(output, 20, jsonLength)))).toMatchObject({
      buffers: [{ byteLength: 4 }], images: [{ uri: "blob:owned-1" }]
    });
    expect(new Uint8Array(output, 20 + jsonLength)).toEqual(tail);
    source.dispose();
    expect(revoked).toEqual(["blob:owned-1", "blob:owned-2"]);
  });

  it("releases embedded resources if the next workspace read fails", async () => {
    const revokeObjectUrl = vi.fn();
    await expect(materializeWorkspaceGltfSource({
      modelPath: "models/scene.gltf", sourceUrl: "blob:root",
      fetchSource: async () => Response.json({ buffers: [{ uri: "data:application/octet-stream;base64,AA==" }, { uri: "mesh.bin" }] }),
      loadResource: async () => { throw new Error("Missing mesh"); },
      createObjectUrl: () => "blob:embedded", revokeObjectUrl
    })).rejects.toThrow("Missing mesh");
    expect(revokeObjectUrl.mock.calls).toEqual([["blob:embedded"]]);
  });
});

function glbBytes(document: unknown, tail = new Uint8Array()): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(document));
  const paddedLength = Math.ceil(json.byteLength / 4) * 4;
  const output = new Uint8Array(20 + paddedLength + tail.length);
  const view = new DataView(output.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, output.byteLength, true);
  view.setUint32(12, paddedLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  output.set(json, 20);
  output.fill(0x20, 20 + json.byteLength, 20 + paddedLength);
  output.set(tail, 20 + paddedLength);
  return output;
}
