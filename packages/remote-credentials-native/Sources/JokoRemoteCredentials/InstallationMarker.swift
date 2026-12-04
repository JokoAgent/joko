import Foundation
import Darwin

/// Nonsecret marker outside Keychain. It must not migrate with backups: a new
/// installation must never adopt another controller's keys or saved passwords.
public enum InstallationMarker {
  public static func loadOrCreate(directory: URL) throws -> UUID {
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
        attributes: [.posixPermissions: 0o700])
      let folder = try CredentialPrivateState.openDirectory(directory)
      defer { close(folder) }
      var directory = directory
      var values = URLResourceValues(); values.isExcludedFromBackup = true
      try directory.setResourceValues(values)
      let name = "installation-id"
      let temporary = ".installation-id-" + UUID().uuidString
      let descriptor = CredentialPrivateState.openFile(in: folder, name: temporary, flags: O_WRONLY | O_CREAT | O_EXCL)
      guard descriptor >= 0 else { throw CredentialError.unavailable }
      defer { close(descriptor); unlinkat(folder, temporary, 0) }
      do {
        let id = UUID(), bytes = Array(id.uuidString.lowercased().utf8)
        guard bytes.withUnsafeBytes({ write(descriptor, $0.baseAddress, $0.count) }) == bytes.count,
          fsync(descriptor) == 0 else { throw CredentialError.unavailable }
        try CredentialPrivateState.requireFile(descriptor, in: folder, named: temporary, maximumBytes: 36)
        if renameatx_np(folder, temporary, folder, name, UInt32(RENAME_EXCL)) == 0 {
          guard fsync(folder) == 0 else { throw CredentialError.unavailable }
          return id
        }
        switch InstallationPublish.decide(errno: errno) {
        case .adoptedExisting:
          break
        case .linkCompleteFile:
          if linkat(folder, temporary, folder, name, 0) == 0 {
            guard unlinkat(folder, temporary, 0) == 0, fsync(folder) == 0 else { throw CredentialError.unavailable }
            return id
          }
          guard errno == EEXIST else { throw CredentialError.unavailable }
        case .unavailable:
          throw CredentialError.unavailable
        }
      }
      let existing = CredentialPrivateState.openFile(in: folder, name: name, flags: O_RDONLY)
      guard existing >= 0 else { throw CredentialError.unavailable }
      defer { close(existing) }
      try CredentialPrivateState.requireFile(existing, in: folder, named: name, maximumBytes: 36)
      var bytes = [UInt8](repeating: 0, count: 37)
      guard read(existing, &bytes, bytes.count) == 36,
        let text = String(bytes: bytes.prefix(36), encoding: .utf8),
        let id = UUID(uuidString: text), id.uuidString.lowercased() == text else { throw CredentialError.unavailable }
      return id
    } catch { throw CredentialError.unavailable }
  }

}
