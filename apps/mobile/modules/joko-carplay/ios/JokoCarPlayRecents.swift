import Foundation

/// Only short titles, display states and scene-local opaque handles cross the bridge.
struct CarPlayRecents {
  struct Entry: Equatable {
    let id: String
    let title: String
    let status: String
    let canRead: Bool
    let canResume: Bool

    init?(_ row: [String: String]) {
      guard let id = row["id"], !id.isEmpty, id.count <= 80,
            let title = row["title"], !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            title.count <= 26, let status = row["status"],
            ["phoneOnly", "offlineShort", "running", "task", "conversation"].contains(status) else { return nil }
      self.id = id
      self.title = title
      self.status = status
      canRead = status == "task" || status == "conversation"
      canResume = row["mode"] == nil && (canRead || status == "running")
    }
  }

  private(set) var rows: [Entry] = []
  private(set) var reading: String?
  private(set) var request: String?

  func entry(_ id: String) -> Entry? { rows.first { $0.id == id } }

  /// Return true if a row replacement invalidated speech already in progress.
  mutating func replace(_ values: [[String: String]]) -> Bool {
    var seen = Set<String>()
    rows = values.prefix(8).compactMap { value in
      guard let entry = Entry(value), seen.insert(entry.id).inserted else { return nil }
      return entry
    }
    guard let reading, entry(reading)?.canRead != true else { return false }
    stop()
    return true
  }

  mutating func select(_ id: String, read: Bool) -> Bool {
    guard reading == nil, let row = entry(id), (read ? row.canRead : row.canResume) else { return false }
    if read { reading = id }
    return true
  }

  mutating func begin(_ id: String, requestID: String, text: String) -> Bool {
    guard reading == id, request == nil, entry(id)?.canRead == true,
          !requestID.isEmpty, requestID.count <= 80, text.count <= 50,
          !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
    request = requestID
    return true
  }

  mutating func stop() {
    reading = nil
    request = nil
  }
}
