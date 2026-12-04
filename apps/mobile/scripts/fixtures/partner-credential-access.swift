import Foundation
import Security

@main
enum PartnerCredentialAccessChecks {
  static func main() throws {
    let paired = "joko.mobile.connection-credential.v1.already-paired"
    let transport = "joko.mobile.connection-transport.v1.already-paired"
    let entries = "joko.mobile.entries.v1.already-paired"
    let pairedKeys = [paired, transport, entries]
    let ordinary = kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
    let car = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    func item(_ key: String, _ protection: String) -> [String: Any] {
      [kSecAttrAccount as String: Data(key.utf8), kSecAttrGeneric as String: Data(key.utf8),
       kSecAttrAccessible as String: protection, kSecAttrAccessGroup as String: "original.group"]
    }
    func exercise(_ rows: [[String: Any]], locked: Bool = false, enabled: Bool = true) throws -> (ready: Bool, updates: [String: String]) {
      var visits: [String] = [], updates: [String: String] = [:]
      let ready = try JokoCarPlayCredentialAccess.prepare(unlocked: !locked, carPlay: enabled, query: { query in
        let service = query[kSecAttrService as String] as! String
        precondition(query[kSecReturnData as String] == nil && query[kSecReturnAttributes as String] as? Bool == true)
        precondition(service == "app:no-auth" || service == "app")
        visits.append(service)
        return service == "app" ? (errSecItemNotFound, []) : (errSecSuccess, rows)
      }, update: { match, changes in
        let account = match[kSecAttrAccount as String] as! Data
        let key = String(decoding: account, as: UTF8.self)
        precondition(!locked && pairedKeys.contains(key))
        precondition(match[kSecAttrAccessGroup as String] as? String == "original.group")
        precondition(match[kSecAttrGeneric as String] as? Data == account)
        precondition(match[kSecAttrAccessible as String] == nil && changes.count == 1)
        updates[key] = changes[kSecAttrAccessible as String] as? String
        return errSecSuccess
      })
      if ready { precondition(visits == ["app:no-auth", "app"]) }
      return (ready, updates)
    }
    let scoped = pairedKeys.map { item($0, ordinary) } + [item(paired + "\n", ordinary), item("joko.mobile.speaker-profile", ordinary)]
    let upgrade = try exercise(scoped)
    precondition(upgrade.ready && upgrade.updates == Dictionary(uniqueKeysWithValues: pairedKeys.map { ($0, car) }))
    let downgrade = try exercise(pairedKeys.map { item($0, car) }, enabled: false)
    precondition(downgrade.ready && downgrade.updates == Dictionary(uniqueKeysWithValues: pairedKeys.map { ($0, ordinary) }))
    let lockedOld = try exercise(scoped, locked: true)
    precondition(!lockedOld.ready && lockedOld.updates.isEmpty)
    let lockedCar = try exercise([item(paired, car)], locked: true)
    precondition(lockedCar.ready && lockedCar.updates.isEmpty)
    let locatorOnly = try exercise([item(transport, car), item(entries, car)], locked: true)
    precondition(!locatorOnly.ready && locatorOnly.updates.isEmpty)
    var biometric = item(paired, ordinary)
    biometric[kSecAttrAccessControl as String] = SecAccessControlCreateWithFlags(nil, ordinary as CFString, .userPresence, nil)!
    let preserved = try exercise([biometric])
    precondition(!preserved.ready && preserved.updates.isEmpty)
    let firstUnlock = try JokoCarPlayCredentialAccess.prepare(unlocked: false, query: { _ in (errSecInteractionNotAllowed, []) })
    precondition(!firstUnlock)
  }
}
