#if os(iOS)
import AppIntents
import SwiftUI
import WidgetKit

@available(iOS 18.0, *)
private struct ControlCatalogEnvelope: Decodable {
  let nodes: [ControlCatalogNode]
  let partners: [ControlCatalogPartner]
}

@available(iOS 18.0, *)
private struct ControlCatalogNode: Decodable {
  let id: String
  let name: String
  let online: Bool?
}

@available(iOS 18.0, *)
private struct ControlCatalogPartner: Decodable {
  let id: String
  let partnerId: String?
  let name: String
  let hostName: String?
}

@available(iOS 18.0, *)
private func loadControlCatalog() -> ControlCatalogEnvelope? {
  guard let group = Bundle.main.object(forInfoDictionaryKey: "JokoHomeSurfaceGroup") as? String,
        let root = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
  else { return nil }
  let url = root.appendingPathComponent("joko-shortcuts-catalog.json")
  guard let data = try? Data(contentsOf: url) else { return nil }
  return try? JSONDecoder().decode(ControlCatalogEnvelope.self, from: data)
}

@available(iOS 18.0, *)
struct ControlNodeEntity: AppEntity {
  static let autoID = "auto"
  static let automatic = ControlNodeEntity(id: autoID, name: "")

  let id: String
  let name: String

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Node"
  static var defaultQuery = ControlNodeQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.autoID {
      return DisplayRepresentation(title: "Automatic", subtitle: "Use the active paired node")
    }
    return DisplayRepresentation(title: "\(name)")
  }

  var shortcutProfileID: String? {
    id == Self.autoID ? nil : id
  }
}

@available(iOS 18.0, *)
struct ControlNodeQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ControlNodeEntity] {
    let lookup = Dictionary(uniqueKeysWithValues: all().map { ($0.id, $0) })
    return identifiers.compactMap { lookup[$0] }
  }

  func suggestedEntities() async throws -> [ControlNodeEntity] {
    all()
  }

  func defaultResult() async -> ControlNodeEntity? {
    .automatic
  }

  private func all() -> [ControlNodeEntity] {
    let items = (loadControlCatalog()?.nodes ?? []).map {
      ControlNodeEntity(id: $0.id, name: $0.name)
    }
    return [.automatic] + items
  }
}

@available(iOS 18.0, *)
struct ControlPartnerEntity: AppEntity {
  static let defaultID = "default"
  static let defaultPartner = ControlPartnerEntity(id: defaultID, partnerId: "", name: "", hostName: nil)

  let id: String
  let partnerId: String
  let name: String
  let hostName: String?

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Partner"
  static var defaultQuery = ControlPartnerQuery()

  var displayRepresentation: DisplayRepresentation {
    if id == Self.defaultID {
      return DisplayRepresentation(title: "Default Partner", subtitle: "Your preferred Partner")
    }
    if let hostName, !hostName.isEmpty {
      return DisplayRepresentation(title: "\(name)", subtitle: "\(hostName)")
    }
    return DisplayRepresentation(title: "\(name)")
  }
}

@available(iOS 18.0, *)
struct ControlPartnerQuery: EntityQuery {
  func entities(for identifiers: [String]) async throws -> [ControlPartnerEntity] {
    let lookup = Dictionary(uniqueKeysWithValues: all().map { ($0.id, $0) })
    return identifiers.compactMap { lookup[$0] }
  }

  func suggestedEntities() async throws -> [ControlPartnerEntity] {
    all()
  }

  func defaultResult() async -> ControlPartnerEntity? {
    .defaultPartner
  }

  private func all() -> [ControlPartnerEntity] {
    let items = (loadControlCatalog()?.partners ?? []).map {
      ControlPartnerEntity(id: $0.id, partnerId: $0.partnerId ?? $0.id, name: $0.name, hostName: $0.hostName)
    }
    return [.defaultPartner] + items
  }
}

@available(iOS 18.0, *)
enum ControlDestinationOption: String, AppEnum {
  case pendingTasks = "pending-tasks"
  case newTask = "new-task"
  case remoteDesktop = "remote-desktop"
  case usage = "usage"
  case automations = "automations"
  case home = "home"

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Destination"

  static var caseDisplayRepresentations: [ControlDestinationOption: DisplayRepresentation] = [
    .pendingTasks: DisplayRepresentation(title: "Pending Tasks"),
    .newTask: DisplayRepresentation(title: "New Task"),
    .remoteDesktop: DisplayRepresentation(title: "Remote Desktop"),
    .usage: DisplayRepresentation(title: "Usage & Quota"),
    .automations: DisplayRepresentation(title: "Automations"),
    .home: DisplayRepresentation(title: "Home"),
  ]

  var symbolName: String {
    switch self {
    case .pendingTasks: return "bell.badge.fill"
    case .newTask: return "square.and.pencil"
    case .remoteDesktop: return "display"
    case .usage: return "gauge.with.dots.needle.67percent"
    case .automations: return "clock.arrow.2.circlepath"
    case .home: return "house.fill"
    }
  }

  var shortLabelKey: LocalizedStringKey {
    switch self {
    case .pendingTasks: return "Pending Tasks"
    case .newTask: return "New Task"
    case .remoteDesktop: return "Remote Desktop"
    case .usage: return "Usage & Quota"
    case .automations: return "Automations"
    case .home: return "Joko"
    }
  }
}

@available(iOS 18.0, *)
struct VoiceTaskControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "Voice New Task"
  static var description = IntentDescription("Choose which node starts the voice task.")

  @Parameter(title: "Node")
  var node: ControlNodeEntity?
}

@available(iOS 18.0, *)
struct VoiceCallControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "Voice Call"
  static var description = IntentDescription("Choose which Partner to call.")

  @Parameter(title: "Partner")
  var partner: ControlPartnerEntity?
}

@available(iOS 18.0, *)
struct NewTaskControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "New Task"
  static var description = IntentDescription("Choose which node receives the new task.")

  @Parameter(title: "Node")
  var node: ControlNodeEntity?
}

@available(iOS 18.0, *)
struct QuickOpenControlConfigIntent: ControlConfigurationIntent {
  static var title: LocalizedStringResource = "Open Joko"
  static var description = IntentDescription("Choose which Joko screen to open.")

  @Parameter(title: "Destination", default: .pendingTasks)
  var destination: ControlDestinationOption

  @Parameter(title: "Node")
  var node: ControlNodeEntity?
}

@available(iOS 18.0, *)
struct JokoVoiceTaskControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "JokoVoiceTaskControl",
      intent: VoiceTaskControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: JokoControlLaunchIntent(
          target: .voiceNewTask,
          profileId: config.node?.shortcutProfileID
        )
      ) {
        if let node = config.node, node.id != ControlNodeEntity.autoID, !node.name.isEmpty {
          Label(node.name, systemImage: "mic.fill")
        } else {
          Label("Voice New Task", systemImage: "mic.fill")
        }
      }
      .tint(.orange)
    }
    .displayName("Voice New Task")
    .description("Open Joko and start voice input immediately.")
  }
}

@available(iOS 18.0, *)
struct JokoVoiceCallControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "JokoVoiceCallControl",
      intent: VoiceCallControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: JokoControlLaunchIntent(
          target: .voiceCall,
          partnerId: config.partner.flatMap { $0.id == ControlPartnerEntity.defaultID ? nil : ($0.partnerId.isEmpty ? $0.id : $0.partnerId) }
        )
      ) {
        if let partner = config.partner, partner.id != ControlPartnerEntity.defaultID, !partner.name.isEmpty {
          Label(partner.name, systemImage: "waveform")
        } else {
          Label("Voice Call", systemImage: "waveform")
        }
      }
      .tint(.orange)
    }
    .displayName("Voice Call")
    .description("Start a real-time voice call with your preferred Partner.")
  }
}

@available(iOS 18.0, *)
struct JokoNewTaskControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "JokoNewTaskControl",
      intent: NewTaskControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: JokoControlLaunchIntent(
          target: .newTask,
          profileId: config.node?.shortcutProfileID
        )
      ) {
        if let node = config.node, node.id != ControlNodeEntity.autoID, !node.name.isEmpty {
          Label(node.name, systemImage: "square.and.pencil")
        } else {
          Label("New Task", systemImage: "square.and.pencil")
        }
      }
      .tint(.orange)
    }
    .displayName("New Task")
    .description("Jump straight to creating a new Joko task.")
  }
}

@available(iOS 18.0, *)
struct JokoQuickOpenControl: ControlWidget {
  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(
      kind: "JokoQuickOpenControl",
      intent: QuickOpenControlConfigIntent.self
    ) { config in
      ControlWidgetButton(
        action: JokoControlLaunchIntent(
          target: .openDestination,
          profileId: config.node?.shortcutProfileID,
          destination: config.destination.rawValue
        )
      ) {
        Label(config.destination.shortLabelKey, systemImage: config.destination.symbolName)
      }
      .tint(.orange)
    }
    .displayName("Open Joko")
    .description("Jump directly to Pending Tasks, Remote Desktop, Usage, or Automations.")
  }
}
#endif
