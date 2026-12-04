// Licensed under the Apache License, Version 2.0; see apps/mobile/third-party/partner-voice/NOTICE.
import Foundation
import Security

// Only the already-paired connection's credential and routes are available after first unlock.
enum JokoCarPlayCredentialAccess {
  static func protection(for key: String) -> String? {
    guard key.range(of: #"\Ajoko\.mobile\.(?:connection-(?:credential|transport)|entries)\.v1\.[a-zA-Z0-9_-]{1,128}\z"#, options: .regularExpression) != nil else { return nil }
    return kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
  }

  /// iOS Keychain returns a default `SecAccessControl` (`accc`) for every item even when
  /// only `kSecAttrAccessible` was set with no biometric/passcode flags. Accept `nil`, a
  /// flagless `SecAccessControl` created with `SecAccessControlCreateWithFlags(..., [], ...)`,
  /// or iOS Keychain's empty-constraints default `<SecAccessControlRef: <accessible>>`, and
  /// reject any item carrying authentication or other ACL constraints.
  static func isUnconstrainedAccessControl(
    _ value: Any?,
    accessible: String,
    describe: (CFTypeRef) -> String? = { CFCopyDescription($0) as String? }
  ) -> Bool {
    guard let value else { return true }
    let ref = value as AnyObject
    guard CFGetTypeID(ref) == SecAccessControlGetTypeID() else { return false }
    if let plain = SecAccessControlCreateWithFlags(nil, accessible as CFString, [], nil),
       CFEqual(ref, plain) {
      return true
    }
    return describe(ref) == "<SecAccessControlRef: \(accessible)>"
  }

  static func prepare(
    unlocked: Bool,
    carPlay: Bool = true,
    query: ([String: Any]) -> (OSStatus, [[String: Any]]) = { query in
      var result: CFTypeRef?
      let status = SecItemCopyMatching(query as CFDictionary, &result)
      return (status, result as? [[String: Any]] ?? [])
    },
    update: ([String: Any], [String: Any]) -> OSStatus = {
      SecItemUpdate($0 as CFDictionary, $1 as CFDictionary)
    }
  ) throws -> Bool {
    var foundDevice = false
    // Expo tries these two services for non-authenticated items. Do not touch :auth.
    for service in ["app:no-auth", "app"] {
      let (status, items) = query([
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecReturnAttributes as String: true,
        kSecMatchLimit as String: kSecMatchLimitAll,
      ])
      if status == errSecItemNotFound { continue }
      if status == errSecInteractionNotAllowed { return false }
      guard status == errSecSuccess else { throw failure(status) }
      for item in items {
        guard let account = item[kSecAttrAccount as String],
          let key = (account as? String) ?? (account as? Data).flatMap({ String(data: $0, encoding: .utf8) }),
          item[kSecAttrGeneric as String] as? Data == Data(key.utf8),
          let carProtection = protection(for: key) else { continue }
        let target = carPlay ? carProtection : kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String
        let current = item[kSecAttrAccessible as String] as? String
        if current == target {
          foundDevice = foundDevice || key.hasPrefix("joko.mobile.connection-credential.v1.")
          continue
        }
        if !carPlay && current != carProtection { continue }
        // Do not weaken a biometric/passcode policy if a future writer introduces one.
        guard unlocked,
          let current,
          (carPlay ? (current == kSecAttrAccessibleWhenUnlocked as String || current == kSecAttrAccessibleWhenUnlockedThisDeviceOnly as String) : current == carProtection),
          isUnconstrainedAccessControl(item[kSecAttrAccessControl as String], accessible: current) else {
          if unlocked { return false }
          continue
        }
        // Match the primary-key attributes used by expo-secure-store without kSecAttrAccessible
        // in the search query, which can cause SecItemUpdate to miss or fail on iOS.
        var match: [String: Any] = [
          kSecClass as String: kSecClassGenericPassword,
          kSecAttrService as String: service,
          kSecAttrAccount as String: account,
          kSecAttrGeneric as String: Data(key.utf8),
        ]
        if let group = item[kSecAttrAccessGroup as String] { match[kSecAttrAccessGroup as String] = group }
        let changed = update(match, [kSecAttrAccessible as String: target])
        if changed == errSecInteractionNotAllowed { return false }
        guard changed == errSecSuccess || changed == errSecItemNotFound else { throw failure(changed) }
      }
    }
    // A cold car scene still has to read the selected paired credential.
    return unlocked || foundDevice
  }

  private static func failure(_ status: OSStatus) -> NSError {
    NSError(domain: "JokoCarPlayCredentialAccess", code: Int(status), userInfo: nil)
  }
}
