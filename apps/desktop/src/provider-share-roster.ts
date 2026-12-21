import type { ProviderSharingOwned } from "@joko/contracts";
import { captureUserSelectedFile, streamUserSelectedFile, type UserSelectedFileReceipt } from "@joko/device-peer/private-files";

function csvCell(value: string): string {
  const escapeFormula = /^(?:'|[\t\r\n]|\s*[=+@＝＋－＠-])/u.test(value);
  return '"' + (escapeFormula ? "'" : "") + value.replaceAll('"', '""') + '"';
}

function roster(shares: readonly ProviderSharingOwned[], shareId: string, capturedAt: string) {
  const matches = shares.filter(share => share.shareId === shareId);
  const share = matches[0];
  if (!share || matches.length !== 1 || !share.members.length || share.members.length !== share.memberNotes.length) {
    throw new Error("The local member roster is unavailable.");
  }
  const notes = new Map(share.memberNotes.map(note => [note.memberId, note]));
  const lines = ["share_id,member_id,display_name,note,status,captured_at"];
  const membership = share.members.map(member => {
    const note = notes.get(member.memberId);
    if (!member.memberId || !member.person || !note || (member.status !== "active" && member.status !== "paused")) {
      throw new Error("The local member roster is incomplete.");
    }
    notes.delete(member.memberId);
    lines.push([shareId, member.memberId, member.person.name, note.text, member.status, capturedAt].map(csvCell).join(","));
    return [member.memberId, member.homeServerId, String(member.generation), String(member.joinedAtMs), String(note.revision)];
  });
  return {
    csv: "\uFEFF" + lines.join("\r\n") + "\r\n",
    identity: JSON.stringify([share.backendId, share.providerId, String(share.generation), String(share.revision), membership])
  };
}

/** Only the local main process supplies the directory, save picker and destination. */
export async function exportProviderShareRoster(
  shareId: string,
  readOwned: () => Promise<readonly ProviderSharingOwned[]>,
  choose: (defaultPath: string) => Promise<string | undefined>,
  assertCurrent: () => void
): Promise<UserSelectedFileReceipt | undefined> {
  const capturedAt = new Date().toISOString();
  const read = async () => {
    assertCurrent();
    const shares = await readOwned();
    assertCurrent();
    return roster(shares, shareId, capturedAt);
  };
  const prepared = await read();
  assertCurrent();
  const path = await choose("joko-member-roster-" + capturedAt.replace(/[:.]/gu, "-") + ".csv");
  if (!path) return undefined;
  assertCurrent();
  const destination = await captureUserSelectedFile(path);
  assertCurrent();
  const bytes = new TextEncoder().encode(prepared.csv);
  return streamUserSelectedFile(destination, bytes.byteLength, [bytes], async () => {
    const latest = await read();
    if (prepared.identity !== latest.identity || prepared.csv !== latest.csv) {
      throw new Error("The local member roster changed.");
    }
    assertCurrent();
  });
}
