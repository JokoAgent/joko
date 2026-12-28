import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { discoverProjectArtwork } from "./project-artwork.js";

const svg = '<svg width="48" height="62" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="5" width="38" height="50" fill="#528"/></svg>';
const missing = { image: null, source: "", kind: "none", candidate: false };
type Assets = Record<string, Buffer | string>;
function fixture(local: Assets, online: Assets = {}) {
  const check = vi.fn();
  const read = vi.fn(async (path: string) => local[path] === undefined ? undefined : Buffer.from(local[path]));
  const fetch = vi.fn(async (url: URL) => online[url.href] === undefined ? undefined : { url, body: Buffer.from(online[url.href]!) });
  return { check, read, fetch, directoryName: "foo" };
}
describe("project artwork", () => {
  it("uses the first decodable manifest asset, crops to a static PNG and keeps private inputs off the network", async () => {
    const input = fixture({
      "package.json": JSON.stringify({ homepage: "https://example.com", build: { icon: "../../../../secret.png" } }),
      "app.json": JSON.stringify({ expo: { icon: "bad.svg" } }),
      "bad.svg": svg.replace("/>", ' href="file:///private.txt"/>'),
      "public/manifest.json": JSON.stringify({ icons: [{ src: "C:\\downloads\\hidden.png" }, { src: "./mark.svg" }] }),
      "public/mark.svg": svg, "favicon.svg": svg
    });
    const result = await discoverProjectArtwork(input);
    expect(result).toMatchObject({ kind: "local", source: "public/mark.svg", candidate: false });
    expect(result.image).toMatch(/^data:image\/png;base64,/u);
    const thumbnail = Buffer.from(result.image!.split(",")[1]!, "base64");
    expect(await sharp(thumbnail).metadata()).toMatchObject({ format: "png", width: 96, height: 96 });
    expect(input.fetch).not.toHaveBeenCalled();
    expect(input.read.mock.calls.flat()).not.toContain("favicon.svg");
    expect(input.read.mock.calls.flat().join(" ")).not.toMatch(/hidden|secret/u);
  });

  it("extracts a PNG from a bounded ICO and ignores invalid entries", async () => {
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    const header = Buffer.alloc(38);
    header.writeUInt32LE(65536, 0);
    header.writeUInt16LE(2, 4);
    header.writeUInt32LE(0xffffffff, 14);
    header.writeUInt32LE(png.length, 30);
    header.writeUInt32LE(header.length, 34);
    const actual = await discoverProjectArtwork(fixture({ "favicon.ico": Buffer.concat([header, png]) }));
    expect(actual).toMatchObject({ kind: "local", source: "favicon.ico", candidate: false });
    for (const bad of [header, Buffer.alloc(1024 * 1024 + 1), svg.replace('width="48"', 'width="8000000"'),
      svg.replace("<rect", "<script/> <rect"), svg.replace("<rect", '<use href="#external"/> <rect')]) {
      await expect(discoverProjectArtwork(fixture({ "favicon.svg": bad }))).resolves.toEqual(missing);
    }
  });

  it("uses only one uniquely named linked package and ignores traversal, image links and ambiguous matches", async () => {
    const readme = "[one](<src/pkg%20a/README.md#foo>)\n[escape](a/%2e%2e/b)\n![image](src/b)";
    const assets = { "src/pkg a/package.json": '{"name":"@test/FOO"}', "src/pkg a/favicon.svg": svg, "src/b/package.json": '{"name":"foo"}' };
    const unique = fixture({ "README.md": readme, ...assets });
    await expect(discoverProjectArtwork(unique)).resolves.toMatchObject({ source: "src/pkg a/favicon.svg", kind: "local" });
    expect(unique.read.mock.calls.flat()).not.toContain("src/b/package.json");
    await expect(discoverProjectArtwork(fixture({ "README.md": readme + "\n[second](src/b)", ...assets }))).resolves.toEqual(missing);
  });

  it("discards private and credential-bearing URLs and honors a website manifest before a GitHub candidate", async () => {
    const pkg = JSON.stringify({ homepage: "https://example.com/landing", repository: "git+https://github.com/acme/foo.git" });
    const input = fixture({ "package.json": pkg }, {
      "https://example.com/landing": '<link rel="icon" href="http://example.com/unsafe"><link href="https://127.0.0.1/x" rel="icon">'
        + '<link rel="icon" href="https://account:pw@example.com/b"><link rel="manifest" href="/assets/site.webmanifest">',
      "https://example.com/assets/site.webmanifest": JSON.stringify({ icons: [{ src: "./mark.svg#src" }] }),
      "https://example.com/assets/mark.svg": svg
    });
    await expect(discoverProjectArtwork(input)).resolves.toMatchObject({ kind: "website", source: "https://example.com", candidate: false });
    expect(input.fetch.mock.calls.map(([url]) => url.href)).toEqual([
      "https://example.com/landing", "https://example.com/assets/site.webmanifest", "https://example.com/assets/mark.svg"
    ]);
  });

  it("does not substitute an account avatar for the project's identity", async () => {
    const config = '[remote "fork"]\n url = https://github.com/other/code.git\n[remote "origin"]\n\turl = git@github.com:acme/foo.git\n';
    const input = fixture({ ".git/config": config }, {
      "https://api.github.com/repos/acme/foo": JSON.stringify({ owner: { avatar_url: "https://avatars.githubusercontent.com/u/25" } }),
      "https://avatars.githubusercontent.com/u/25": svg
    });
    await expect(discoverProjectArtwork(input)).resolves.toMatchObject({ kind: "github", source: "https://github.com/acme", candidate: true });
    const { fetch, ...offline } = input;
    await expect(discoverProjectArtwork(offline)).resolves.toEqual(missing);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("discards an in-flight reply when the owner changes", async () => {
    const input = fixture({ "package.json": '{"homepage":"https://example.com/"}' });
    input.fetch.mockImplementationOnce(async url => {
      input.check.mockImplementation(() => { throw new Error("revoked"); });
      return { url, body: Buffer.from(svg) };
    });
    await expect(discoverProjectArtwork(input)).rejects.toThrow("revoked");
    expect(input.fetch).toHaveBeenCalledOnce();
  });
});
