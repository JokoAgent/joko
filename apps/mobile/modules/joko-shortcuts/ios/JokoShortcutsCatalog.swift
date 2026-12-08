import Foundation
import UniformTypeIdentifiers

public struct JokoShortcutNode: Codable, Sendable, Hashable {
  public let id: String
  public let name: String
  public let online: Bool
  public let platform: String?

  public init(id: String, name: String, online: Bool, platform: String? = nil) {
    self.id = id
    self.name = name
    self.online = online
    self.platform = platform
  }
}

public struct JokoShortcutPartner: Codable, Sendable, Hashable {
  public let id: String
  public let partnerId: String
  public let name: String
  public let profileId: String?
  public let hostName: String?
  public let hostOnline: Bool?
  public let isDefault: Bool?

  public init(
    id: String,
    partnerId: String,
    name: String,
    profileId: String? = nil,
    hostName: String? = nil,
    hostOnline: Bool? = nil,
    isDefault: Bool? = nil
  ) {
    self.id = id
    self.partnerId = partnerId
    self.name = name
    self.profileId = profileId
    self.hostName = hostName
    self.hostOnline = hostOnline
    self.isDefault = isDefault
  }
}

public struct JokoShortcutTaskStatus: Codable, Sendable, Hashable {
  public let waitingCount: Int
  public let unreadCount: Int
  public let runningCount: Int
  public let updatedAtMs: Double
  public let topTaskTitle: String?
  public let topTaskNodeName: String?
  public let topTaskLink: String?
  public let topTaskKind: String?

  public init(
    waitingCount: Int,
    unreadCount: Int,
    runningCount: Int,
    updatedAtMs: Double,
    topTaskTitle: String? = nil,
    topTaskNodeName: String? = nil,
    topTaskLink: String? = nil,
    topTaskKind: String? = nil
  ) {
    self.waitingCount = waitingCount
    self.unreadCount = unreadCount
    self.runningCount = runningCount
    self.updatedAtMs = updatedAtMs
    self.topTaskTitle = topTaskTitle
    self.topTaskNodeName = topTaskNodeName
    self.topTaskLink = topTaskLink
    self.topTaskKind = topTaskKind
  }
}

public struct JokoShortcutCatalog: Codable, Sendable {
  public let version: Int
  public let ownerKey: String?
  public let updatedAtMs: Double
  public let defaultProfileId: String?
  public let nodes: [JokoShortcutNode]
  public let partners: [JokoShortcutPartner]
  public let taskStatus: JokoShortcutTaskStatus?

  public init(
    version: Int = 1,
    ownerKey: String?,
    updatedAtMs: Double,
    defaultProfileId: String?,
    nodes: [JokoShortcutNode],
    partners: [JokoShortcutPartner],
    taskStatus: JokoShortcutTaskStatus?
  ) {
    self.version = version
    self.ownerKey = ownerKey
    self.updatedAtMs = updatedAtMs
    self.defaultProfileId = defaultProfileId
    self.nodes = nodes
    self.partners = partners
    self.taskStatus = taskStatus
  }
}

public struct JokoShortcutStagedAttachment: Codable, Sendable {
  public let uri: String
  public let name: String
  public let mimeType: String
  public let size: Int
  public let kind: String

  public init(uri: String, name: String, mimeType: String, size: Int, kind: String) {
    self.uri = uri
    self.name = name
    self.mimeType = mimeType
    self.size = size
    self.kind = kind
  }
}

public struct JokoShortcutQuotaItem: Sendable {
  public let title: String
  public let remainingPercent: Int
  public let resetsAtMs: Int64?
}

public struct JokoShortcutQuotaReading: Sendable {
  public let nodeName: String
  public let items: [JokoShortcutQuotaItem]
  public let todayTokens: Double?
  public let todayDate: String?
}

private struct StoredHomeSurfaceEnvelope: Decodable {
  struct Quota: Decodable {
    let title: String
    let remaining: Int
    let resetsAt: Int64?
  }

  struct Usage: Decodable {
    let day: String
    let totalTokens: String
  }

  let owner: String
  let expiresAt: Int64
  let quotas: [Quota]
  let usage: Usage?
}

public enum JokoShortcutsStore {
  public enum AttachmentError: Error {
    case tooManyFiles
    case invalidFileSize
  }

  public static let catalogFileName = "joko-shortcuts-catalog.json"
  public static let homeSurfaceFileName = "home-surfaces-v1.json"
  public static let attachmentsFolderName = "joko-shortcut-attachments"
  public static let maxAttachments = 20
  public static let maxAttachmentBytes = 100 * 1024 * 1024
  private static let staleAttachmentAge: TimeInterval = 3600

  public static var appGroupId: String? {
    if let id = Bundle.main.object(forInfoDictionaryKey: "JokoHomeSurfaceGroup") as? String, !id.isEmpty {
      return id
    }
    if let id = Bundle.main.object(forInfoDictionaryKey: "ExpoShareIntoAppGroupId") as? String, !id.isEmpty {
      return id
    }
    if let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty {
      return "group.\(bundleId).widgets"
    }
    return nil
  }

  public static func containerURL() -> URL? {
    guard let group = appGroupId else { return nil }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
  }

  public static func appURLScheme() -> String {
    if let explicit = Bundle.main.object(forInfoDictionaryKey: "JokoURLScheme") as? String, !explicit.isEmpty {
      return explicit
    }
    return "joko"
  }

  @discardableResult
  public static func writeCatalogJSON(_ json: String) -> Bool {
    guard let root = containerURL() else { return false }
    let url = root.appendingPathComponent(catalogFileName)
    do {
      try Data(json.utf8).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      return true
    } catch {
      return false
    }
  }

  public static func readCatalogJSON() -> String? {
    guard let root = containerURL() else { return nil }
    let url = root.appendingPathComponent(catalogFileName)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  public static func loadCatalog() -> JokoShortcutCatalog? {
    guard let root = containerURL() else { return nil }
    let url = root.appendingPathComponent(catalogFileName)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(JokoShortcutCatalog.self, from: data)
  }

  public static func clearCatalog() {
    guard let root = containerURL() else { return }
    let url = root.appendingPathComponent(catalogFileName)
    try? FileManager.default.removeItem(at: url)
  }

  public static func knownNodes() -> [JokoShortcutNode] {
    loadCatalog()?.nodes ?? []
  }

  public static func knownPartners() -> [JokoShortcutPartner] {
    loadCatalog()?.partners ?? []
  }

  public static func loadCachedTaskStatus() -> JokoShortcutTaskStatus? {
    loadCatalog()?.taskStatus
  }

  public static func loadCachedQuota(profileId: String?) -> JokoShortcutQuotaReading? {
    guard let root = containerURL() else { return nil }
    let url = root.appendingPathComponent(homeSurfaceFileName)
    guard let data = try? Data(contentsOf: url),
          let envelope = try? JSONDecoder().decode(StoredHomeSurfaceEnvelope.self, from: data)
    else { return nil }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    guard envelope.expiresAt > nowMs else { return nil }
    let catalog = loadCatalog()
    if let ownerKey = catalog?.ownerKey, !ownerKey.isEmpty, ownerKey != envelope.owner {
      return nil
    }
    let resolvedName: String = {
      if let requested = profileId, !requested.isEmpty, requested != "auto",
         let found = catalog?.nodes.first(where: { $0.id == requested }) {
        return found.name
      }
      if let def = catalog?.defaultProfileId,
         let found = catalog?.nodes.first(where: { $0.id == def }) {
        return found.name
      }
      return catalog?.nodes.first?.name ?? "Joko"
    }()
    let items = envelope.quotas.map {
      JokoShortcutQuotaItem(title: $0.title, remainingPercent: min(100, max(0, $0.remaining)), resetsAtMs: $0.resetsAt)
    }
    let tokens = envelope.usage.flatMap { Double($0.totalTokens) }
    return JokoShortcutQuotaReading(
      nodeName: resolvedName,
      items: items,
      todayTokens: tokens,
      todayDate: envelope.usage?.day
    )
  }

  public static func sanitizeFilename(_ raw: String, fallbackExtension: String?) -> String {
    let base = (raw as NSString).lastPathComponent
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .replacingOccurrences(of: ":", with: "_")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let cleaned = base.filter { scalar in
      guard let ascii = scalar.asciiValue else { return true }
      return ascii >= 32 && ascii != 127
    }
    var name = cleaned.isEmpty || cleaned == "." || cleaned == ".." ? "attachment" : cleaned
    if (name as NSString).pathExtension.isEmpty, let ext = fallbackExtension, !ext.isEmpty {
      name = "\(name).\(ext)"
    }
    if name.count > 120 {
      let ext = (name as NSString).pathExtension
      let stem = String((name as NSString).deletingPathExtension.prefix(100))
      name = ext.isEmpty ? stem : "\(stem).\(ext)"
    }
    return name
  }

  public static func stageAttachments(
    requestId: String,
    items: [(filename: String, mimeType: String, utType: UTType?, data: Data)]
  ) throws -> [JokoShortcutStagedAttachment] {
    guard !items.isEmpty else { return [] }
    guard items.count <= maxAttachments else { throw AttachmentError.tooManyFiles }
    guard items.allSatisfy({ (1...maxAttachmentBytes).contains($0.data.count) }) else {
      throw AttachmentError.invalidFileSize
    }
    guard let root = containerURL() else { throw POSIXError(.ENOENT) }
    sweepExpiredAttachments(in: root)
    let safeRequestId = sanitizeFilename(requestId, fallbackExtension: nil)
    let batchDir = root
      .appendingPathComponent(attachmentsFolderName, isDirectory: true)
      .appendingPathComponent(safeRequestId, isDirectory: true)
    try FileManager.default.createDirectory(at: batchDir, withIntermediateDirectories: true)

    var staged: [JokoShortcutStagedAttachment] = []
    for (index, item) in items.enumerated() {
      let ext = item.utType?.preferredFilenameExtension
      let safeName = sanitizeFilename(item.filename, fallbackExtension: ext)
      let uniqueName = "\(index + 1)-\(safeName)"
      let targetURL = batchDir.appendingPathComponent(uniqueName)
      try item.data.write(to: targetURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      let isImage = item.mimeType.lowercased().hasPrefix("image/")
        || (item.utType?.conforms(to: .image) == true)
      staged.append(JokoShortcutStagedAttachment(
        uri: targetURL.absoluteString,
        name: safeName,
        mimeType: item.mimeType.isEmpty ? "application/octet-stream" : item.mimeType,
        size: item.data.count,
        kind: isImage ? "image" : "file"
      ))
    }
    return staged
  }

  public static func cleanupAttachments(requestId: String) {
    guard let root = containerURL() else { return }
    let safeRequestId = sanitizeFilename(requestId, fallbackExtension: nil)
    let batchDir = root
      .appendingPathComponent(attachmentsFolderName, isDirectory: true)
      .appendingPathComponent(safeRequestId, isDirectory: true)
    try? FileManager.default.removeItem(at: batchDir)
  }

  public static func sweepExpiredAttachments(in root: URL? = nil, now: Date = Date()) {
    guard let base = (root ?? containerURL())?.appendingPathComponent(attachmentsFolderName, isDirectory: true) else {
      return
    }
    guard let entries = try? FileManager.default.contentsOfDirectory(
      at: base,
      includingPropertiesForKeys: [.contentModificationDateKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    for entry in entries {
      let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
        ?? .distantPast
      if now.timeIntervalSince(modified) > staleAttachmentAge {
        try? FileManager.default.removeItem(at: entry)
      }
    }
  }

  public static func formatCompactTokens(_ tokens: Double) -> String {
    guard tokens.isFinite, tokens > 0 else { return "0" }
    if tokens >= 1_000_000_000 {
      return String(format: "%.1fB", tokens / 1_000_000_000)
    }
    if tokens >= 1_000_000 {
      return String(format: "%.1fM", tokens / 1_000_000)
    }
    if tokens >= 1_000 {
      return String(format: "%.1fK", tokens / 1_000)
    }
    return "\(Int(tokens.rounded()))"
  }

  public static func lowestRemainingPercent(from reading: JokoShortcutQuotaReading) -> Int? {
    reading.items.map(\.remainingPercent).min()
  }
}
