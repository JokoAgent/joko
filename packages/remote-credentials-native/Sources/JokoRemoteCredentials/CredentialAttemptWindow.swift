import Darwin
import Foundation

/// Shared by replacement host helpers. Only five nonsecret timestamps can be
/// persisted; password/account/attempt/session material never enters this file.
enum CredentialAttemptWindow {
  private struct State: Codable {
    let boot: UUID
    let attempts: [TimeInterval]
  }

  static func admit(directory: URL) throws {
    try admit(directory: directory, uptime: ProcessInfo.processInfo.systemUptime, boot: bootSession())
  }

  static func admit(directory: URL, uptime: TimeInterval, boot: UUID) throws {
    guard uptime.isFinite, uptime >= 0 else { throw CredentialError.unavailable }
    let folder = try CredentialPrivateState.openDirectory(directory)
    defer { close(folder) }
    let lockName = "credential-attempt-window.lock"
    let stateName = "credential-attempt-window.json"
    let descriptor = CredentialPrivateState.openFile(in: folder, name: lockName, flags: O_RDWR | O_CREAT)
    guard descriptor >= 0 else { throw CredentialError.unavailable }
    defer { close(descriptor) }
    guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { throw CredentialError.unavailable }
    defer { _ = flock(descriptor, LOCK_UN) }
    try CredentialPrivateState.requireFile(descriptor, in: folder, named: lockName, maximumBytes: 0)
    var attempts: [TimeInterval] = []
    var migrating = false
    let existing = CredentialPrivateState.openFile(in: folder, name: stateName, flags: O_RDONLY)
    if existing >= 0 {
      defer { close(existing) }
      try CredentialPrivateState.requireFile(existing, in: folder, named: stateName, maximumBytes: 1024)
      var bytes = [UInt8](repeating: 0, count: 1025)
      let count = read(existing, &bytes, bytes.count)
      guard count > 0, count <= 1024 else { throw CredentialError.unavailable }
      let payload = Data(bytes.prefix(count))
      if let state = try? JSONDecoder().decode(State.self, from: payload) {
        guard valid(state.attempts) else { throw CredentialError.unavailable }
        if state.boot == boot {
          guard state.attempts.allSatisfy({ $0 <= uptime }) else { throw CredentialError.unavailable }
          attempts = state.attempts.filter { uptime - $0 < 60 }
        }
      } else {
        guard let legacy = try? JSONDecoder().decode([TimeInterval].self, from: payload),
          valid(legacy) else { throw CredentialError.unavailable }
        // Keep the remaining quota safe through the upgrade without comparing wall time to uptime.
        attempts = Array(repeating: uptime, count: legacy.count)
        migrating = true
      }
    } else if errno != ENOENT { throw CredentialError.unavailable }
    let admitted = attempts.count < 5
    if admitted { attempts.append(uptime) }
    if admitted || migrating {
      try publish(State(boot: boot, attempts: attempts), in: folder, name: stateName)
    }
    guard admitted else { throw CredentialError.unavailable }
  }

  private static func valid(_ attempts: [TimeInterval]) -> Bool {
    attempts.count <= 5 && attempts.allSatisfy({ $0.isFinite && $0 >= 0 }) && attempts == attempts.sorted()
  }

  private static func publish(_ state: State, in folder: Int32, name: String) throws {
    let bytes = try JSONEncoder().encode(state)
    let temporary = ".credential-attempt-window-" + UUID().uuidString.lowercased()
    let output = CredentialPrivateState.openFile(in: folder, name: temporary, flags: O_WRONLY | O_CREAT | O_EXCL)
    guard output >= 0 else { throw CredentialError.unavailable }
    defer { close(output); unlinkat(folder, temporary, 0) }
    guard bytes.withUnsafeBytes({ write(output, $0.baseAddress, $0.count) }) == bytes.count,
      fsync(output) == 0 else { throw CredentialError.unavailable }
    try CredentialPrivateState.requireFile(output, in: folder, named: temporary, maximumBytes: 1024)
    guard renameat(folder, temporary, folder, name) == 0, fsync(folder) == 0 else { throw CredentialError.unavailable }
  }

  private static func bootSession() throws -> UUID {
    var bytes = [CChar](repeating: 0, count: 37)
    var length = bytes.count
    let result = bytes.withUnsafeMutableBufferPointer {
      sysctlbyname("kern.bootsessionuuid", $0.baseAddress, &length, nil, 0)
    }
    guard result == 0, length == bytes.count, bytes.last == 0,
      let text = String(bytes: bytes.dropLast().map({ UInt8(bitPattern: $0) }), encoding: .utf8),
      let id = UUID(uuidString: text) else {
      throw CredentialError.unavailable
    }
    return id
  }
}
