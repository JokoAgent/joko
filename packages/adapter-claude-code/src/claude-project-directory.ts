export const MAXIMUM_PROJECT_KEY_LENGTH = 200;

export function claudeProjectKeyStem(path: string): string {
  return nativeProjectPath(path).replace(/[^a-zA-Z0-9]/g, "-");
}

export function claudeProjectDirectoryName(path: string): string {
  const stem = claudeProjectKeyStem(path);
  if (stem.length <= MAXIMUM_PROJECT_KEY_LENGTH) return stem;
  // The pinned Agent SDK hashes the canonical workspace before sanitizing it.
  const workspace = nativeProjectPath(path);
  let hash = 0;
  for (let index = 0; index < workspace.length; index += 1) {
    hash = (Math.imul(31, hash) + workspace.charCodeAt(index)) | 0;
  }
  return `${stem.slice(0, MAXIMUM_PROJECT_KEY_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

function nativeProjectPath(path: string): string {
  return process.platform === "darwin" ? path.normalize("NFC") : path;
}
