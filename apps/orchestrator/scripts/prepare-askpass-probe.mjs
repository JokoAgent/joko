import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux" && process.platform !== "darwin") process.exit(0);

const source = fileURLToPath(new URL("../native/askpass-probe.c", import.meta.url));
const outputDirectory = new URL("../dist/native/", import.meta.url);
const output = fileURLToPath(new URL("askpass-probe", outputDirectory));
mkdirSync(outputDirectory, { recursive: true });

const platformFlags = process.platform === "darwin" ? ["-mmacosx-version-min=11.0"] : [];
const build = spawnSync("cc", [
  "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", ...platformFlags, source, "-o", output
], { stdio: "inherit" });
if (build.error || build.status !== 0) {
  throw new Error("Building the Unix Askpass identity probe requires the platform C compiler.", { cause: build.error });
}
