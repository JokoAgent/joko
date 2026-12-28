import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

/** A two-commit repository served by the host Git over loopback smart HTTP.
 * The caller owns the temporary root and closes the server before cleanup. */
export async function serveProjectGit(root: string, hold?: () => boolean) {
  const repository = await mkdtemp(join(root, "origin-"));
  function git(args: string[], input?: Buffer) {
    return execFileSync("git", ["-c", "core.hooksPath=", "-c", "core.autocrlf=false", ...args], {
      cwd: repository, windowsHide: true, input, timeout: 10_000, stdio: ["pipe", "pipe", "pipe"]
    });
  }
  git(["init", "--template=", "-b", "main"]);
  for (const version of ["first", "second"]) {
    await writeFile(join(repository, "version.txt"), version);
    git(["add", "--", "version.txt"]);
    git(["-c", "user.name=Project Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-m", version]);
  }
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    requests.push(request.method + " " + request.url);
    if (hold?.()) return;
    try {
      if (request.method === "GET" && request.url === "/example.git/info/refs?service=git-upload-pack") {
        const refs = git(["upload-pack", "--stateless-rpc", "--advertise-refs", "."]);
        response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
        response.end(Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), refs]));
      } else if (request.method === "POST" && request.url === "/example.git/git-upload-pack") {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 65_536) throw new Error("Unexpected request size");
          chunks.push(chunk);
        }
        const data = git(["upload-pack", "--stateless-rpc", "."], Buffer.concat(chunks));
        response.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
        response.end(data);
      } else response.writeHead(404).end();
    } catch { response.writeHead(500).end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback server address.");
  return {
    url: "http://127.0.0.1:" + address.port + "/example.git",
    requests,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  };
}
