import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { HandoffDriver } from "@joko/contracts";
import { type OrchestratorE2eFixture, waitFor } from "./fixture.js";

/** Synthetic local QR window. The actual coordinator owns the request, private
 * picture and permissions. Never open a URL or connect to a sign-in service. */
export async function mobileLoginQrWindow() {
  const load = createRequire(new URL("../../mobile/package.json", import.meta.url));
  const text = "https://login.example.invalid/paired-qr";
  const qr = load("qrcode-generator")(0, "M");
  qr.addData(text);
  qr.make();
  const size = (qr.getModuleCount() + 8) * 8;
  const jpeg: Buffer = await load("sharp")(Buffer.from(qr.createSvgTag(8, 32))).jpeg({ quality: 95 }).toBuffer();
  const sha256 = createHash("sha256").update(jpeg).digest("hex");
  const app = { pid: 73, app: "Garden", bundleId: "test.joko.garden" };
  const window = { index: 0, title: "Sign in", frame: [100, 50, 400, 500] };
  let writes = 0;
  const driver: HandoffDriver = {
    permission: async () => "granted", requestPermission: async () => {}, commandLine: async () => "",
    windows: async () => ({ frontmost: app.pid, apps: [{ ...app, windows: [{ ...window, focused: true, minimized: false }] }] }),
    snapshot: async () => ({ ...app, window, frontmost: true, nodes: [
      { ref: "0", role: "AXStaticText", depth: 1, fp: "scan", value: "Scan to sign in", enabled: true },
      { ref: "1", role: "AXButton", depth: 1, fp: "switch", title: "Switch account", enabled: true }
    ] }),
    act: async () => { writes++; throw new Error("The QR was not an input action."); },
    qr: async target => {
      if (target.pid !== app.pid || target.window.index !== window.index || target.window.title !== window.title) return null;
      return { text, capture: { jpeg: Buffer.from(jpeg), width: size, height: size, area: [170, 140, 210, 210], windowFrame: window.frame } };
    }
  };
  return {
    source: { driver, hostPid: 1 }, sha256,
    async open(fixture: OrchestratorE2eFixture, sessionId: string) {
      const { inputHandoff, store } = fixture.application;
      if (!inputHandoff) throw new Error("Missing the paired private input service.");
      const { targetId, binding } = store.getSession(sessionId).descriptor;
      const generation = binding.generation;
      const scope = () => JSON.stringify([store.listRuns({ sessionId }).map(run => run.descriptor.id),
        store.listQueueItems({ sessionId }).map(item => item.operationId)]);
      const initial = scope();
      const started = await inputHandoff.start({ sessionId, targetId, generation },
        { purpose: "Sign in to Garden", target: { app: app.app } });
      if (!started.ok) throw new Error("The paired task refused the ordinary QR.");
      const read = () => inputHandoff.list(sessionId).find(row => row.requestId === started.requestId);
      const original = await waitFor(async () => read(), row => row?.qr === "scan" && row.picture === true, "the paired login QR");
      if (!original || original.accountVerification) throw new Error("Expected an ordinary sign-in code.");
      return () => {
        const row = read();
        const current = store.getSession(sessionId).descriptor;
        if (row?.revision !== original.revision || row.qr !== "scan" || row.accountVerification || row.terminal
          || current.targetId !== targetId || current.binding.generation !== generation || writes || initial !== scope()) {
          throw new Error("Sharing changed the original window, input request or task.");
        }
        inputHandoff.cleanupSession(sessionId);
        if (scope() !== initial) throw new Error("Closing the QR fixture sent a task input.");
      };
    }
  };
}

/** Only return fixed failure codes. Request identities stay inside the fixture. */
export function privateVerificationFailure(
  phase: "start" | "checked" | "cancelled",
  card: { checks: number; ends: number },
  tasks: readonly { sessionId: string; generation: bigint; requestId: string }[],
  original: { sessionId: string; generation: bigint; requestId: string | undefined }
) {
  if (card.checks !== (phase === "start" ? 0 : 1)) return card.checks === 0 ? "missing-check" : "unexpected-check";
  if (card.ends !== (phase === "cancelled" ? 1 : 0)) return card.ends === 0 ? "missing-end" : "unexpected-end";
  if (phase === "cancelled") return tasks.length === 0 ? undefined : "task-count";
  const [task] = tasks;
  if (!task || tasks.length !== 1) return "task-count";
  if (task.sessionId !== original.sessionId || task.generation !== original.generation) return "scope-changed";
  if (!original.requestId || task.requestId !== original.requestId) return "request-changed";
  return undefined;
}

/** Only the verifier is simulated. No browser, account or model is contacted. */
export async function provisionMobileVerification(fixture: OrchestratorE2eFixture, sessionId: string, signal: AbortSignal) {
  const { store, inputHandoff } = fixture.application;
  if (!inputHandoff) throw new Error("Missing the private input service.");
  const { targetId, binding } = store.getSession(sessionId).descriptor;
  let checks = 0, ends = 0;
  const verification = await inputHandoff.startVerification({ sessionId, targetId, generation: binding.generation }, {
    url: "https://accounts.google.com/v3/signin/continue?plt=fixture-only&authuser=&continue=" +
      encodeURIComponent("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini"),
    check: () => { checks++; },
    ended: () => { ends++; }
  }, signal);
  if (!verification) throw new Error("The original task did not accept a verification request.");
  return { get checks() { return checks; }, get ends() { return ends; } };
}
