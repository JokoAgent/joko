import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import type { E2eClients } from "./connect-clients.js";
import { waitFor } from "./fixture.js";

export function originalLoginWorker(stateFile: string): string {
  return `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"));
  const reply = (data) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...data }) + "\\n");
  if ("accountDir" in params) throw Error("The original login does not have an isolated directory.");
  if (method === "accountStatus") return reply({ result: { state: "signed-in", identity: { name: state.name }, fingerprint: state.fingerprint } });
  if (method === "usage" && state.amount) return reply({ result: { updatedAt: 123000, balances: [{ currency: "USD", amount: state.amount }] } });
  if (method === "usage") return reply({ error: { code: -32000, message: "Quota temporarily unavailable" } });
  throw Error("Unexpected native method for an identity-only engine.");
});
`;
}

export async function exerciseOriginalLoginUsage(stateFile: string, clients: E2eClients, backendId: string) {
  const change = (name: string, fingerprint?: string, amount?: string) => writeFile(stateFile, JSON.stringify({ name, fingerprint, amount }));
  const read = async () => (await clients.backend.getPluginEngineAccounts({ backendId, refresh: true })).pool!;
  await change("Owner", "one", "12.00");
  const initial = await waitFor(() => read().catch(() => undefined), pool => pool?.accounts[0]?.identity === "Owner", "the approved original login");
  expect(initial).toMatchObject({ methods: [], accounts: [{ original: true, quota: { balances: [{ currency: "USD", amount: "12.00" }] } }] });
  await change("Owner", "one");
  expect((await read()).accounts[0]?.quota?.balances[0]?.amount).toBe("12.00");
  await change("Replacement", "two");
  const replacement = (await read()).accounts[0];
  expect(replacement?.identity).toBe("Replacement");
  expect(replacement?.quota).toBeUndefined();
  await change("Replacement", "two", "5.00");
  expect((await read()).accounts[0]?.quota?.balances[0]?.amount).toBe("5.00");
  await change("Replacement");
  const unidentified = (await read()).accounts[0];
  expect(unidentified?.identity).toBe("Replacement");
  expect(unidentified?.quota).toBeUndefined();
}
