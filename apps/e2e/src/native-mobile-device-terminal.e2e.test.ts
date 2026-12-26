import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Code } from "@connectrpc/connect";
import { CapabilitySupport, DeviceKind, TerminalStatus, TerminalUpdateKind } from "@joko/contracts";
import { expect, it } from "vitest";
import { OrchestratorE2eFixture } from "./fixture.js";
import { registerNativeTerminalComputer } from "./native-mobile-device-terminal-fixture.js";

it("publishes the mobile fixture's original terminal owner through pairing and fences a revoked grant", async () => {
  const fixture = await OrchestratorE2eFixture.start({ deviceTerminals: true });
  try {
    const { targetDeviceId } = await registerNativeTerminalComputer(fixture);
    const phone = await fixture.pair("Terminal phone", DeviceKind.MOBILE);
    const client = phone.clients.deviceTerminal;
    await expect(fixture.anonymous.deviceTerminal.listDeviceTerminals({ targetDeviceId }))
      .rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(client.getDeviceTerminalCapabilities({ targetDeviceId }))
      .resolves.toMatchObject({ support: CapabilitySupport.SUPPORTED, maximumTerminals: 4 });
    await expect(client.listDeviceTerminals({ targetDeviceId })).resolves.toMatchObject({ terminals: [] });
    fixture.application.store.setDeviceControlRelation({ controllerDeviceId: phone.deviceId, targetDeviceId, inboundAllowed: false });
    await expect(client.listDeviceTerminals({ targetDeviceId })).rejects.toMatchObject({ code: Code.PermissionDenied });
  } finally { await fixture.close(); }
});

it("recovers only the original create receipt among other running shells over a new phone transport", async () => {
  const fixture = await OrchestratorE2eFixture.start({ deviceTerminals: true });
  const options = { signal: AbortSignal.timeout(25_000) };
  try {
    const target = { targetDeviceId: (await registerNativeTerminalComputer(fixture)).targetDeviceId };
    const phone = await fixture.pair("Terminal phone", DeviceKind.MOBILE);
    const api = phone.clients.deviceTerminal;
    const request = { ...target, requestId: randomUUID(), shellId: "", columns: 45, rows: 24,
      initialPalette: { ansiRgb: Array.from({ length: 16 }, (_, index) => index * 0x101010),
        foregroundRgb: 0xf4f4f4, backgroundRgb: 0x161616, cursorRgb: 0xff9800 } };
    const other = (await api.createDeviceTerminal({ ...request, requestId: randomUUID() }, options)).terminal!;
    // Discard the second response. There is no terminal ID to use on the new transport.
    await api.createDeviceTerminal(request, options);
    const fresh = fixture.clients(phone.authKey).deviceTerminal;
    const before = (await fresh.listDeviceTerminals(target, options)).terminals;
    expect(before).toHaveLength(2);
    expect(before.every(row => row.status === TerminalStatus.RUNNING)).toBe(true);
    const original = before.find(row => row.id !== other.id)!;
    await expect(fresh.createDeviceTerminal({ ...request, columns: 91 }, options)).rejects.toMatchObject({ code: Code.AlreadyExists });
    const recovered = (await fresh.createDeviceTerminal(request, options)).terminal!;
    expect(recovered).toMatchObject({ id: original.id, generation: original.generation, targetId: target.targetDeviceId, sessionId: "" });
    await fresh.closeDeviceTerminal({ terminal: { ...target, terminalId: recovered.id, generation: recovered.generation } }, options);
    await expect(fresh.createDeviceTerminal(request, options)).rejects.toMatchObject({ code: Code.NotFound });
    expect((await fresh.listDeviceTerminals(target, options)).terminals.map(row => row.id)).toEqual([other.id]);
    await fresh.closeDeviceTerminal({ terminal: { ...target, terminalId: other.id, generation: other.generation } }, options);
  } finally { await fixture.close(); }
}, 35_000);

it("claims the original phone view over the public stream and reads a unique file through the default PTY", async () => {
  const requests: { method: string; status?: number }[] = [];
  const fixture = await OrchestratorE2eFixture.start({ deviceTerminals: true,
    observeDeviceTerminal(method, status) { requests.push(status === undefined ? { method } : { method, status }); } });
  const lifetime = new AbortController();
  const options = { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(25_000)]) };
  try {
    const target = { targetDeviceId: (await registerNativeTerminalComputer(fixture)).targetDeviceId };
    const { clients: { deviceTerminal: client } } = await fixture.pair("Terminal phone", DeviceKind.MOBILE);
    const output = "Original PTY reply " + randomUUID().slice(0, 10);
    await writeFile(join(fixture.rootDirectory, "native-terminal-reply.txt"), output + "\n");
    const palette = { ansiRgb: Array.from({ length: 16 }, (_, index) => index * 0x101010),
      foregroundRgb: 0xf4f4f4, backgroundRgb: 0x161616, cursorRgb: 0xff9800 };
    const { terminal: row } = await client.createDeviceTerminal({ ...target, requestId: randomUUID(), initialPalette: palette,
      shellId: "", columns: 45, rows: 24 }, options);
    expect(row).toMatchObject({ targetId: target.targetDeviceId, sessionId: "", status: TerminalStatus.RUNNING });
    const terminal = { ...target, terminalId: row!.id, generation: row!.generation };
    await client.keepDeviceTerminalAlive({ terminal }, options);
    const viewId = randomUUID();
    let claimed = false, text = "";
    for await (const { update } of client.watchDeviceTerminal({ terminal, appearance: { palette, viewId, viewRevision: 1n } }, options)) {
      expect(update).toBeDefined();
      if (update!.terminal) expect(update!.terminal).toMatchObject({ id: row!.id, targetId: target.targetDeviceId, generation: row!.generation });
      if (!claimed) {
        expect(update!.kind).toBe(TerminalUpdateKind.RESET);
        const reply = await client.claimDeviceTerminalView({ terminal, expectedAppearanceRevision: update!.appearanceRevision,
          appearance: { palette, viewId, viewRevision: 2n } }, options);
        expect(reply.accepted).toBe(true);
        claimed = true;
        await client.resizeDeviceTerminal({ terminal, viewId, columns: 45, rows: 24 }, options);
        const command = process.platform === "win32" ? "type native-terminal-reply.txt" : "cat native-terminal-reply.txt";
        const ack = await client.writeDeviceTerminal({ terminal, writerId: viewId, inputSequence: 1n, data: command + "\r" }, options);
        expect(ack.nextInputSequence).toBe(2n);
      }
      text += update!.data;
      if (text.includes(output)) break;
    }
    expect(claimed).toBe(true);
    expect(text).toContain(output);
    await client.closeDeviceTerminal({ terminal }, options);
    expect((await client.listDeviceTerminals(target, options)).terminals).toEqual([]);
    for (const method of ["CreateDeviceTerminal", "WriteDeviceTerminal", "CloseDeviceTerminal"]) {
      expect(requests.filter(row => row.method === method)).toEqual([{ method }, { method, status: 200 }]);
    }
  } finally { lifetime.abort(); await fixture.close(); }
}, 35_000);
