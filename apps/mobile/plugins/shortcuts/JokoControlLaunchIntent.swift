#if os(iOS)
import AppIntents
#if !JOKO_WIDGET_EXTENSION
internal import JokoShortcuts
#endif

@available(iOS 18.0, *)
enum JokoControlAction: String, AppEnum {
  case voiceNewTask = "voice_new_task"
  case voiceCall = "voice_call"
  case newTask = "new_task"
  case openDestination = "open_destination"

  static var typeDisplayRepresentation: TypeDisplayRepresentation = "Action"
  static var caseDisplayRepresentations: [Self: DisplayRepresentation] = [
    .voiceNewTask: "Voice New Task",
    .voiceCall: "Voice Call",
    .newTask: "New Task",
    .openDestination: "Open Joko",
  ]
}

@available(iOS 18.0, *)
struct JokoControlLaunchIntent: OpenIntent {
  static var title: LocalizedStringResource = "Launch Joko Control"
  static var isDiscoverable: Bool = false

  @Parameter(title: "Action")
  var target: JokoControlAction

  @Parameter(title: "Node ID")
  var profileId: String?

  @Parameter(title: "Partner ID")
  var partnerId: String?

  @Parameter(title: "Destination")
  var destination: String?

  init() {}

  init(target: JokoControlAction, profileId: String? = nil, partnerId: String? = nil, destination: String? = nil) {
    self.target = target
    self.profileId = profileId
    self.partnerId = partnerId
    self.destination = destination
  }

  #if !JOKO_WIDGET_EXTENSION
  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = ["kind": target.rawValue]
    if let profileId, !profileId.isEmpty { payload["profileId"] = profileId }
    if let partnerId, !partnerId.isEmpty { payload["partnerId"] = partnerId }
    if let destination, !destination.isEmpty { payload["destination"] = destination }
    JokoShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
  #endif
}
#endif
