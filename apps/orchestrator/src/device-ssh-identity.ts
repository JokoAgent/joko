import { createHash } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import type { PrepareDeviceSshIdentityRequest } from "@joko/contracts";
import { SshKeyError, type SshKeyManager } from "@joko/remote-ssh";
import type { OperationalStore } from "@joko/store";
import { deviceSshKey } from "./device-ssh-authorized-keys.js";

const SCOPE = "device-ssh-identity";
interface Identity { readonly keyId: string; readonly fingerprint: string }

// Only the private Desktop RPC calls this function. Key filenames, comments
// and private material never come from the peer or renderer.
export async function prepareDeviceSshIdentity(
  store: OperationalStore, keys: Pick<SshKeyManager, "generate" | "readPublic">,
  input: PrepareDeviceSshIdentityRequest, signal: AbortSignal, check: () => void
) {
  check();
  const parts = [input.localDeviceId, input.peerServerId, input.controllerDeviceId, input.targetDeviceId];
  if (parts.some(id => !/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,255}$/u.test(id)) || input.controllerDeviceId === input.targetDeviceId) {
    throw new ConnectError("Choose a paired SSH computer.", Code.InvalidArgument);
  }
  const owner = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const saved = store.findSetting<Identity>("service", SCOPE, owner)?.value;
  if (input.replaceFingerprint && saved?.fingerprint !== input.replaceFingerprint) {
    throw new ConnectError("The SSH key changed. Refresh the paired computer.", Code.Aborted);
  }

  const read = async (item: Identity) => {
    const key = deviceSshKey(await keys.readPublic(item.keyId, item.fingerprint, signal), "");
    check();
    if (key.fingerprint !== item.fingerprint) throw new SshKeyError("key_changed");
    return { ...item, publicKey: key.identity, needsRepair: false };
  };
  if (saved) {
    try { return await read(saved); }
    catch (error) {
      check();
      if (!(error instanceof SshKeyError) || !["not_found", "key_changed", "invalid_key"].includes(error.code)) throw error;
      if (!input.replaceFingerprint) return { ...saved, publicKey: "", needsRepair: true };
    }
  }

  check();
  const key = await keys.generate({ name: "joko-device-" + owner.slice(0, 24), comment: "Joko paired computer" }, signal);
  const identity = { keyId: key.id, fingerprint: key.sha256Fingerprint };
  // Once exclusive creation completes, keep its receipt even if the initiating
  // window closes. A later retry can reuse the same public identity.
  store.setSetting("service", SCOPE, owner, identity);
  check();
  return await read(identity);
}
