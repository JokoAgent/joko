import AppIntents
internal import JokoShortcuts
import Foundation

@available(iOS 16.0, *)
struct JokoNodeEntity: AppEntity, Hashable {
  static let autoID = "auto"
  static let automatic = JokoNodeEntity(id: autoID, name: "", online: true)

  let id: String
  let name: String
  let online: Bool

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Node"
  static var defaultQuery = JokoNodeQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.autoID {
      return DisplayRepresentation(
        title: "Automatic",
        subtitle: "Use the active paired node",
        image: .init(systemName: "laptopcomputer")
      )
    }
    return DisplayRepresentation(
      title: "\(name)",
      subtitle: online ? "Online" : "Offline",
      image: .init(systemName: online ? "desktopcomputer" : "desktopcomputer.trianglebadge.exclamationmark")
    )
  }
}

@available(iOS 16.0, *)
struct JokoNodeQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [JokoNodeEntity] {
    let allItems = all()
    let lookup = Dictionary(uniqueKeysWithValues: allItems.map { ($0.id, $0) })
    return identifiers.compactMap { id in
      if let found = lookup[id] { return found }
      if id == JokoNodeEntity.autoID { return .automatic }
      return JokoNodeEntity(id: id, name: id, online: false)
    }
  }

  func entities(matching string: String) async throws -> [JokoNodeEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return all() }
    return all().filter { item in
      if item.id == JokoNodeEntity.autoID {
        return "automatic".contains(query) || "自动".contains(query)
      }
      return item.name.lowercased().contains(query)
    }
  }

  func suggestedEntities() async throws -> [JokoNodeEntity] {
    all()
  }

  func defaultResult() async -> JokoNodeEntity? {
    .automatic
  }

  private func all() -> [JokoNodeEntity] {
    let nodes = JokoShortcutsStore.knownNodes().map {
      JokoNodeEntity(id: $0.id, name: $0.name, online: $0.online)
    }
    return [.automatic] + nodes
  }
}

@available(iOS 16.0, *)
struct JokoPartnerEntity: AppEntity, Hashable {
  static let defaultID = "default"
  static let defaultPartner = JokoPartnerEntity(
    id: defaultID,
    partnerId: "",
    name: "",
    hostName: nil,
    hostOnline: true
  )

  let id: String
  let partnerId: String
  let name: String
  let hostName: String?
  let hostOnline: Bool

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Partner"
  static var defaultQuery = JokoPartnerQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.defaultID {
      return DisplayRepresentation(
        title: "Default Partner",
        subtitle: "Your preferred Partner",
        image: .init(systemName: "person.wave.2.fill")
      )
    }
    if let hostName, !hostName.isEmpty {
      return DisplayRepresentation(
        title: "\(name)",
        subtitle: hostOnline ? "\(hostName)" : "\(hostName) · Offline",
        image: .init(systemName: "person.wave.2.fill")
      )
    }
    return DisplayRepresentation(
      title: "\(name)",
      image: .init(systemName: "person.wave.2.fill")
    )
  }
}

@available(iOS 16.0, *)
struct JokoPartnerQuery: EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [JokoPartnerEntity] {
    let allItems = all()
    let lookup = Dictionary(uniqueKeysWithValues: allItems.map { ($0.id, $0) })
    return identifiers.compactMap { id in
      if let found = lookup[id] { return found }
      if id == JokoPartnerEntity.defaultID { return .defaultPartner }
      return JokoPartnerEntity(id: id, partnerId: id, name: id, hostName: nil, hostOnline: false)
    }
  }

  func entities(matching string: String) async throws -> [JokoPartnerEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !query.isEmpty else { return all() }
    return all().filter { item in
      if item.id == JokoPartnerEntity.defaultID {
        return "default".contains(query) || "joko".contains(query) || "默认".contains(query)
      }
      return item.name.lowercased().contains(query)
        || (item.hostName?.lowercased().contains(query) ?? false)
    }
  }

  func suggestedEntities() async throws -> [JokoPartnerEntity] {
    all()
  }

  func defaultResult() async -> JokoPartnerEntity? {
    .defaultPartner
  }

  private func all() -> [JokoPartnerEntity] {
    let partners = JokoShortcutsStore.knownPartners().map {
      JokoPartnerEntity(
        id: $0.id,
        partnerId: $0.partnerId,
        name: $0.name,
        hostName: $0.hostName,
        hostOnline: $0.hostOnline ?? true
      )
    }
    return [.defaultPartner] + partners
  }
}

@available(iOS 16.0, *)
enum JokoDestinationOption: String, AppEnum {
  case pendingTasks = "pending-tasks"
  case newTask = "new-task"
  case remoteDesktop = "remote-desktop"
  case usage = "usage"
  case automations = "automations"
  case home = "home"

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Destination"

  static var caseDisplayRepresentations: [JokoDestinationOption: DisplayRepresentation] = [
    .pendingTasks: DisplayRepresentation(
      title: "Pending Tasks",
      subtitle: "Open the top task waiting for action or review",
      image: .init(systemName: "bell.badge.fill")
    ),
    .newTask: DisplayRepresentation(
      title: "New Task",
      subtitle: "Open the new task composer",
      image: .init(systemName: "square.and.pencil")
    ),
    .remoteDesktop: DisplayRepresentation(
      title: "Remote Desktop",
      subtitle: "Open your node screen",
      image: .init(systemName: "display")
    ),
    .usage: DisplayRepresentation(
      title: "Usage & Quota",
      subtitle: "View account quotas and daily token usage",
      image: .init(systemName: "gauge.with.dots.needle.67percent")
    ),
    .automations: DisplayRepresentation(
      title: "Automations",
      subtitle: "View scheduled tasks",
      image: .init(systemName: "clock.arrow.2.circlepath")
    ),
    .home: DisplayRepresentation(
      title: "Home",
      subtitle: "Open Joko task list",
      image: .init(systemName: "house.fill")
    ),
  ]
}

final class JokoShortcutResultCache: @unchecked Sendable {
  static let shared = JokoShortcutResultCache()
  private let lock = NSLock()
  private var sentTasks: [String: JokoSentTaskEntity] = [:]
  private var taskStatuses: [String: JokoTaskStatusEntity] = [:]
  private var quotaSummaries: [String: JokoQuotaSummaryEntity] = [:]

  func store(_ entity: JokoSentTaskEntity) {
    lock.lock()
    if sentTasks.count > 32 { sentTasks.removeAll() }
    sentTasks[entity.id] = entity
    lock.unlock()
  }

  func sentTasks(for ids: [String]) -> [JokoSentTaskEntity] {
    lock.lock()
    defer { lock.unlock() }
    return ids.compactMap { sentTasks[$0] }
  }

  func store(_ entity: JokoTaskStatusEntity) {
    lock.lock()
    if taskStatuses.count > 16 { taskStatuses.removeAll() }
    taskStatuses[entity.id] = entity
    lock.unlock()
  }

  func taskStatuses(for ids: [String]) -> [JokoTaskStatusEntity] {
    lock.lock()
    defer { lock.unlock() }
    return ids.compactMap { taskStatuses[$0] }
  }

  func store(_ entity: JokoQuotaSummaryEntity) {
    lock.lock()
    if quotaSummaries.count > 16 { quotaSummaries.removeAll() }
    quotaSummaries[entity.id] = entity
    lock.unlock()
  }

  func quotaSummaries(for ids: [String]) -> [JokoQuotaSummaryEntity] {
    lock.lock()
    defer { lock.unlock() }
    return ids.compactMap { quotaSummaries[$0] }
  }
}

@available(iOS 16.0, *)
struct JokoSentTaskEntity: AppEntity {
  let id: String

  @Property(title: "Summary")
  var summary: String

  @Property(title: "Task ID")
  var taskId: String

  @Property(title: "Target")
  var targetName: String

  @Property(title: "Link")
  var link: URL?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Sent Task"
  static var defaultQuery = JokoSentTaskQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(summary)", subtitle: "\(targetName)")
  }

  init(id: String = UUID().uuidString, summary: String, taskId: String, targetName: String, link: URL?) {
    self.id = id
    self.summary = summary
    self.taskId = taskId
    self.targetName = targetName
    self.link = link
  }
}

@available(iOS 16.0, *)
struct JokoSentTaskQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [JokoSentTaskEntity] {
    JokoShortcutResultCache.shared.sentTasks(for: identifiers)
  }
}

@available(iOS 16.0, *)
struct JokoTaskStatusEntity: AppEntity {
  let id: String

  @Property(title: "Summary")
  var summary: String

  @Property(title: "Needs Action")
  var waitingCount: Int

  @Property(title: "Unread Results")
  var unreadCount: Int

  @Property(title: "Running")
  var runningCount: Int

  @Property(title: "Top Task")
  var topTaskTitle: String?

  @Property(title: "Top Task Link")
  var topTaskLink: URL?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Task Status"
  static var defaultQuery = JokoTaskStatusQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(summary)")
  }

  init(
    id: String = UUID().uuidString,
    summary: String,
    waitingCount: Int,
    unreadCount: Int,
    runningCount: Int,
    topTaskTitle: String?,
    topTaskLink: URL?
  ) {
    self.id = id
    self.summary = summary
    self.waitingCount = waitingCount
    self.unreadCount = unreadCount
    self.runningCount = runningCount
    self.topTaskTitle = topTaskTitle
    self.topTaskLink = topTaskLink
  }
}

@available(iOS 16.0, *)
struct JokoTaskStatusQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [JokoTaskStatusEntity] {
    JokoShortcutResultCache.shared.taskStatuses(for: identifiers)
  }
}

@available(iOS 16.0, *)
struct JokoQuotaSummaryEntity: AppEntity {
  let id: String

  @Property(title: "Summary")
  var summary: String

  @Property(title: "Node")
  var nodeName: String

  @Property(title: "Lowest Remaining Percent")
  var lowestRemainingPercent: Int?

  @Property(title: "Today Tokens")
  var todayTokens: String?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Account Quota"
  static var defaultQuery = JokoQuotaSummaryQuery()

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(title: "\(summary)", subtitle: "\(nodeName)")
  }

  init(
    id: String = UUID().uuidString,
    summary: String,
    nodeName: String,
    lowestRemainingPercent: Int?,
    todayTokens: String?
  ) {
    self.id = id
    self.summary = summary
    self.nodeName = nodeName
    self.lowestRemainingPercent = lowestRemainingPercent
    self.todayTokens = todayTokens
  }
}

@available(iOS 16.0, *)
struct JokoQuotaSummaryQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [JokoQuotaSummaryEntity] {
    JokoShortcutResultCache.shared.quotaSummaries(for: identifiers)
  }
}
