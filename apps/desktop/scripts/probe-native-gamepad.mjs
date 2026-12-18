import { spawn } from "node:child_process";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { buildNativeGamepad } from "./build-native-gamepad.mjs";
import nativeArtifacts from "./native-helper-artifacts.cjs";

const platform = process.platform;
if (platform !== "win32" && platform !== "linux") throw new Error("This gamepad probe requires Windows or Linux.");
const directory = resolve(process.argv[2] ?? "dist/native-gamepad");
const artifact = nativeArtifacts.SIMPLE_NATIVE_ARTIFACTS.gamepad;
buildNativeGamepad({ output: directory });
const manifest = await nativeArtifacts.readSimpleNativeManifest(directory, artifact, platform, process.arch);
const helper = spawn(join(directory, manifest.helper), { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });

await new Promise((accept, reject) => {
  const output = createInterface({ input: helper.stdout });
  const timeout = setTimeout(() => { helper.kill(); reject(new Error("The native helper did not acknowledge probe and stop.")); }, 10_000);
  const label = platform === "win32" ? "Windows" : "Linux";
  let probes = 0;
  const fail = error => { clearTimeout(timeout); helper.kill(); reject(error); };
  helper.once("error", fail);
  helper.stdin.on("error", fail);
  output.on("line", line => {
    try {
      const event = JSON.parse(line);
      if (event.kind !== "log" || event.message !== `${label} gamepad probe complete`) return;
      probes++;
      if (probes === 1) helper.stdin.write("probe\n");
      if (probes === 2) helper.stdin.end("stop\n");
    } catch (error) { fail(error); }
  });
  helper.once("close", (code, signal) => {
    clearTimeout(timeout);
    output.close();
    if (code === 0 && probes === 2) accept();
    else reject(new Error(`Native gamepad helper exited with code ${code} and signal ${signal} after ${probes} probes.`));
  });
});

process.stdout.write(`The ${platform} native gamepad helper built and acknowledged its original probe and stop.\n`);
