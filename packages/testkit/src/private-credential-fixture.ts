import { execFile } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

export async function makeWindowsDirectoryPrivate(path: string): Promise<void> {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
    "$acl = New-Object System.Security.AccessControl.DirectorySecurity; " +
    "$acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); " +
    "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(" +
    "$sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); " +
    "[System.IO.Directory]::SetAccessControl($env:JOKO_ACL_FIXTURE, $acl)"
  ], { windowsHide: true, env: { ...process.env, JOKO_ACL_FIXTURE: path } });
}

export async function writePrivateFixture(path: string, content: string): Promise<void> {
  if (process.platform !== "win32") {
    await writeFile(path, content, { mode: 0o600, flag: "wx" }); await chmod(path, 0o600); return;
  }
  // Match remote-ssh/create-private-file's atomic FileSecurity creation. An
  // inherited private DACL and chmod alone do not select the file owner when
  // the Windows host runs with an elevated token.
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; " +
    "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
    "$acl = New-Object System.Security.AccessControl.FileSecurity; " +
    "$acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); " +
    "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'Allow'))); " +
    "$file = [System.IO.FileStream]::new($env:JOKO_ACL_FIXTURE, [System.IO.FileMode]::CreateNew, " +
    "[System.Security.AccessControl.FileSystemRights]::FullControl, [System.IO.FileShare]::ReadWrite, 4096, [System.IO.FileOptions]::None, $acl); " +
    "$file.Dispose()"
  ], { windowsHide: true, env: { ...process.env, JOKO_ACL_FIXTURE: path } });
  await writeFile(path, content, { flag: "r+" });
}
