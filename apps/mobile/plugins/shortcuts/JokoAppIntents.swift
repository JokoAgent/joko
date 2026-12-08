import AppIntents
internal import JokoShortcuts
import Foundation
import UniformTypeIdentifiers

@available(iOS 16.0, *)
enum JokoShortcutIntentError: Error, CustomLocalizedStringResourceConvertible {
  case deviceLocked
  case notConnected
  case emptyInput
  case tooManyAttachments
  case invalidAttachmentSize
  case nodeOffline(String)
  case noOnlineNode
  case partnerUnavailable
  case timedOut
  case failed(String)

  var localizedStringResource: LocalizedStringResource {
    switch self {
    case .deviceLocked:
      return "Unlock iPhone to run this Joko shortcut."
    case .notConnected:
      return "Connect to a Joko node first."
    case .emptyInput:
      return "Enter text or attach a file to send."
    case .tooManyAttachments:
      return "Attach up to \(JokoShortcutsStore.maxAttachments) files."
    case .invalidAttachmentSize:
      return "Each attachment must be nonempty and no larger than \(JokoShortcutsStore.maxAttachmentBytes / (1024 * 1024)) MiB."
    case .nodeOffline(let name):
      return "\(name) is currently offline."
    case .noOnlineNode:
      return "No online node is available."
    case .partnerUnavailable:
      return "No available Partner was found."
    case .timedOut:
      return "Joko did not get a response from your node in time."
    case .failed(let message):
      return "\(message)"
    }
  }
}

private func localizedString(_ key: String) -> String {
  NSLocalizedString(key, comment: "")
}

@available(iOS 16.0, *)
private func mapBridgeError(_ error: Error) -> JokoShortcutIntentError {
  if let intentError = error as? JokoShortcutIntentError {
    return intentError
  }
  if let attachmentError = error as? JokoShortcutsStore.AttachmentError {
    switch attachmentError {
    case .tooManyFiles: return .tooManyAttachments
    case .invalidFileSize: return .invalidAttachmentSize
    }
  }
  if let bridgeError = error as? JokoShortcutBridgeError {
    switch bridgeError {
    case .deviceLocked: return .deviceLocked
    case .timedOut: return .timedOut
    case .cancelled: return .timedOut
    case .invalidResponse: return .failed(localizedString("Could not complete the request."))
    }
  }
  return .failed(error.localizedDescription)
}

@available(iOS 16.0, *)
private func mapResponseError(_ result: [String: Any]) -> JokoShortcutIntentError {
  let code = (result["errorCode"] as? String) ?? ""
  let message = (result["errorMessage"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  switch code {
  case "device_locked":
    return .deviceLocked
  case "not_connected":
    return .notConnected
  case "empty_input":
    return .emptyInput
  case "node_offline":
    let name = (result["nodeName"] as? String) ?? localizedString("Node")
    return .nodeOffline(name)
  case "no_online_node":
    return .noOnlineNode
  case "partner_unavailable":
    return .partnerUnavailable
  case "timed_out":
    return .timedOut
  default:
    return .failed(message.isEmpty ? localizedString("Could not complete the request.") : message)
  }
}

@available(iOS 16.0, *)
private func stageIntentFiles(
  requestId: String,
  files: [IntentFile]?
) throws -> [[String: Any]] {
  guard let files, !files.isEmpty else { return [] }
  guard files.count <= JokoShortcutsStore.maxAttachments else {
    throw JokoShortcutIntentError.tooManyAttachments
  }
  let rawItems: [(filename: String, mimeType: String, utType: UTType?, data: Data)] = try files.map { file in
    let data = file.data
    guard (1...JokoShortcutsStore.maxAttachmentBytes).contains(data.count) else {
      throw JokoShortcutIntentError.invalidAttachmentSize
    }
    let utType = file.type
    let mime = utType?.preferredMIMEType ?? "application/octet-stream"
    return (filename: file.filename, mimeType: mime, utType: utType, data: data)
  }
  let staged = try JokoShortcutsStore.stageAttachments(requestId: requestId, items: rawItems)
  return staged.map {
    [
      "uri": $0.uri,
      "name": $0.name,
      "mimeType": $0.mimeType,
      "size": $0.size,
      "kind": $0.kind,
    ]
  }
}

@available(iOS 16.0, *)
struct VoiceNewTaskIntent: AppIntent {
  static var title: LocalizedStringResource = "Voice New Task"
  static var description = IntentDescription(
    "Open Joko to a new task and start voice input immediately.",
    categoryName: "Tasks"
  )
  static var openAppWhenRun: Bool = true

  @Parameter(title: "Node")
  var node: JokoNodeEntity?

  @Parameter(title: "Initial Note")
  var initialText: String?

  static var parameterSummary: some ParameterSummary {
    Summary("Start a voice task on \(\.$node)") {
      \.$initialText
    }
  }

  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = ["kind": "voice_new_task"]
    if let id = node?.id, !id.isEmpty, id != JokoNodeEntity.autoID {
      payload["profileId"] = id
      payload["nodeName"] = node?.name ?? ""
    }
    if let note = initialText?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
      payload["initialText"] = note
    }
    JokoShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
}

@available(iOS 16.0, *)
struct StartVoiceCallIntent: AppIntent {
  static var title: LocalizedStringResource = "Voice Call with Partner"
  static var description = IntentDescription(
    "Start a real-time voice call with your preferred Partner.",
    categoryName: "Voice"
  )
  static var openAppWhenRun: Bool = true

  @Parameter(title: "Partner")
  var partner: JokoPartnerEntity?

  static var parameterSummary: some ParameterSummary {
    Summary("Start a voice call with \(\.$partner)")
  }

  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = ["kind": "voice_call"]
    if let partner, !partner.id.isEmpty, partner.id != JokoPartnerEntity.defaultID {
      payload["partnerId"] = partner.partnerId.isEmpty ? partner.id : partner.partnerId
      payload["partnerName"] = partner.name
    }
    JokoShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
}

@available(iOS 16.4, *)
private func openSentSession<Intent: ForegroundContinuableIntent>(
  using intent: Intent,
  sessionId: String,
  profileId: String,
  nodeName: String
) async {
  guard !sessionId.isEmpty, !profileId.isEmpty else { return }
  let action = [
    "kind": "open_session",
    "sessionId": sessionId,
    "profileId": profileId,
    "nodeName": nodeName,
  ]
  if #available(iOS 26.0, *) {
    let mode = intent.systemContext.currentMode
    if mode == .background {
      guard mode.canContinueInForeground else { return }
      do {
        try await intent.continueInForeground(alwaysConfirm: false)
      } catch {
        return
      }
    }
    JokoShortcutsBridge.shared.enqueueForegroundAction(action)
  } else {
    try? await intent.requestToContinueInForeground {
      JokoShortcutsBridge.shared.enqueueForegroundAction(action)
    }
  }
}

@available(iOS 16.0, *)
struct SendTaskIntent: AppIntent {
  static var title: LocalizedStringResource = "Send Task"
  static var description = IntentDescription(
    "Send a task or quick note (with optional screenshots or files) to your paired node in the background.",
    categoryName: "Tasks"
  )
  static var openAppWhenRun: Bool = false

  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }

  @Parameter(
    title: "Task",
    requestValueDialog: IntentDialog("What should Joko work on?")
  )
  var prompt: String

  @Parameter(title: "Node")
  var node: JokoNodeEntity?

  @Parameter(
    title: "Attachments",
    description: "Optional photos, screenshots, or files to attach to the task."
  )
  var attachments: [IntentFile]?

  @Parameter(title: "Open in Joko", default: false)
  var openTask: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$prompt) to \(\.$node)") {
      \.$attachments
      \.$openTask
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<JokoSentTaskEntity> & ProvidesDialog {
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let requestId = UUID().uuidString
    let stagedAttachments: [[String: Any]]
    do {
      stagedAttachments = try stageIntentFiles(requestId: requestId, files: attachments)
    } catch {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard !trimmed.isEmpty || !stagedAttachments.isEmpty else {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw JokoShortcutIntentError.emptyInput
    }

    var payload: [String: Any] = [
      "prompt": trimmed,
      "attachments": stagedAttachments,
    ]
    if let id = node?.id, !id.isEmpty, id != JokoNodeEntity.autoID {
      payload["profileId"] = id
    }

    let result: [String: Any]
    do {
      result = try await JokoShortcutsBridge.shared.performBackgroundRequest(
        id: requestId,
        kind: "send_task",
        payload: payload,
        timeoutSeconds: 24
      )
    } catch {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard (result["ok"] as? Bool) == true else {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapResponseError(result)
    }

    let sessionId = (result["sessionId"] as? String) ?? ""
    let profileId = (result["profileId"] as? String) ?? ""
    let nodeName = (result["nodeName"] as? String) ?? localizedString("Node")
    let deepLinkString = (result["deepLink"] as? String) ?? ""
    let deepLink = URL(string: deepLinkString)
    let summary = (result["summary"] as? String)
      ?? String(format: localizedString("Task sent to %@."), nodeName)

    if openTask, #available(iOS 16.4, *) {
      await openSentSession(using: self, sessionId: sessionId, profileId: profileId, nodeName: nodeName)
    }

    let entity = JokoSentTaskEntity(
      summary: summary,
      taskId: sessionId,
      targetName: nodeName,
      link: deepLink
    )
    JokoShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
  }
}

@available(iOS 16.0, *)
struct MessagePartnerIntent: AppIntent {
  static var title: LocalizedStringResource = "Message Partner"
  static var description = IntentDescription(
    "Send a message or files directly to your preferred Partner in the background.",
    categoryName: "Partner"
  )
  static var openAppWhenRun: Bool = false

  @available(iOS 26.0, *)
  static var supportedModes: IntentModes { [.background, .foreground(.dynamic)] }

  @Parameter(
    title: "Message",
    requestValueDialog: IntentDialog("What would you like to say?")
  )
  var message: String

  @Parameter(title: "Partner")
  var partner: JokoPartnerEntity?

  @Parameter(
    title: "Attachments",
    description: "Optional photos, screenshots, or files to include."
  )
  var attachments: [IntentFile]?

  @Parameter(title: "Open in Joko", default: false)
  var openConversation: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Send \(\.$message) to \(\.$partner)") {
      \.$attachments
      \.$openConversation
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<JokoSentTaskEntity> & ProvidesDialog {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    let requestId = UUID().uuidString
    let stagedAttachments: [[String: Any]]
    do {
      stagedAttachments = try stageIntentFiles(requestId: requestId, files: attachments)
    } catch {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard !trimmed.isEmpty || !stagedAttachments.isEmpty else {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw JokoShortcutIntentError.emptyInput
    }

    var payload: [String: Any] = [
      "message": trimmed,
      "attachments": stagedAttachments,
    ]
    if let partner, !partner.id.isEmpty, partner.id != JokoPartnerEntity.defaultID {
      payload["partnerId"] = partner.partnerId.isEmpty ? partner.id : partner.partnerId
    }

    let result: [String: Any]
    do {
      result = try await JokoShortcutsBridge.shared.performBackgroundRequest(
        id: requestId,
        kind: "message_partner",
        payload: payload,
        timeoutSeconds: 24
      )
    } catch {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapBridgeError(error)
    }

    guard (result["ok"] as? Bool) == true else {
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
      throw mapResponseError(result)
    }

    let sessionId = (result["sessionId"] as? String) ?? ""
    let profileId = (result["profileId"] as? String) ?? ""
    let partnerName = (result["partnerName"] as? String) ?? "Joko"
    let deepLinkString = (result["deepLink"] as? String) ?? ""
    let deepLink = URL(string: deepLinkString)
    let summary = (result["summary"] as? String)
      ?? String(format: localizedString("Message sent to %@."), partnerName)

    if openConversation, #available(iOS 16.4, *) {
      await openSentSession(
        using: self, sessionId: sessionId, profileId: profileId, nodeName: (result["nodeName"] as? String) ?? ""
      )
    }

    let entity = JokoSentTaskEntity(
      summary: summary,
      taskId: sessionId,
      targetName: partnerName,
      link: deepLink
    )
    JokoShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
  }
}

@available(iOS 16.4, *)
extension SendTaskIntent: ForegroundContinuableIntent {}

@available(iOS 16.4, *)
extension MessagePartnerIntent: ForegroundContinuableIntent {}

@available(iOS 16.0, *)
struct GetTaskStatusIntent: AppIntent {
  static var title: LocalizedStringResource = "Get Task Status"
  static var description = IntentDescription(
    "Check how many Joko tasks need your action, have unread results, or are currently running.",
    categoryName: "Status"
  )
  static var openAppWhenRun: Bool = false

  @Parameter(title: "Refresh Live", default: true)
  var refreshLive: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Get Joko task status") {
      \.$refreshLive
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<JokoTaskStatusEntity> & ProvidesDialog {
    if refreshLive {
      if let live = try? await JokoShortcutsBridge.shared.performBackgroundRequest(
        kind: "get_task_status",
        payload: ["refreshLive": true],
        timeoutSeconds: 12
      ), (live["ok"] as? Bool) == true {
        let waiting = (live["waitingCount"] as? Int) ?? 0
        let unread = (live["unreadCount"] as? Int) ?? 0
        let running = (live["runningCount"] as? Int) ?? 0
        let topTitle = live["topTaskTitle"] as? String
        let topLink = (live["topTaskLink"] as? String).flatMap(URL.init(string:))
        let summary = (live["summary"] as? String)
          ?? Self.formatSummary(waiting: waiting, unread: unread, running: running, topTitle: topTitle, topNode: live["topTaskNodeName"] as? String)
        let entity = JokoTaskStatusEntity(
          summary: summary,
          waitingCount: waiting,
          unreadCount: unread,
          runningCount: running,
          topTaskTitle: topTitle,
          topTaskLink: topLink
        )
        JokoShortcutResultCache.shared.store(entity)
        return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
      }
    }

    if let cached = JokoShortcutsStore.loadCachedTaskStatus() {
      let summary = Self.formatSummary(
        waiting: cached.waitingCount,
        unread: cached.unreadCount,
        running: cached.runningCount,
        topTitle: cached.topTaskTitle,
        topNode: cached.topTaskNodeName
      )
      let entity = JokoTaskStatusEntity(
        summary: summary,
        waitingCount: cached.waitingCount,
        unreadCount: cached.unreadCount,
        runningCount: cached.runningCount,
        topTaskTitle: cached.topTaskTitle,
        topTaskLink: cached.topTaskLink.flatMap(URL.init(string:))
      )
      JokoShortcutResultCache.shared.store(entity)
      return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
    }

    let emptySummary = localizedString("No active or pending Joko tasks right now.")
    let entity = JokoTaskStatusEntity(
      summary: emptySummary,
      waitingCount: 0,
      unreadCount: 0,
      runningCount: 0,
      topTaskTitle: nil,
      topTaskLink: nil
    )
    JokoShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: emptySummary))
  }

  private static func formatSummary(
    waiting: Int,
    unread: Int,
    running: Int,
    topTitle: String?,
    topNode: String?
  ) -> String {
    var parts: [String] = []
    if waiting > 0 {
      parts.append(String(format: localizedString("status.waiting %lld"), waiting))
    }
    if unread > 0 {
      parts.append(String(format: localizedString("status.unread %lld"), unread))
    }
    if running > 0 {
      parts.append(String(format: localizedString("status.running %lld"), running))
    }
    if parts.isEmpty {
      return localizedString("No active or pending Joko tasks right now.")
    }
    var sentence = parts.joined(separator: ", ")
    if let topTitle, !topTitle.isEmpty {
      if let topNode, !topNode.isEmpty {
        sentence += ". " + String(format: localizedString("status.topTaskWithNode %@ %@"), topTitle, topNode)
      } else {
        sentence += ". " + String(format: localizedString("status.topTask %@"), topTitle)
      }
    }
    return sentence
  }
}

@available(iOS 16.0, *)
struct GetAccountQuotaIntent: AppIntent {
  static var title: LocalizedStringResource = "Get Account Quota"
  static var description = IntentDescription(
    "Check remaining account quota and daily token usage from your paired node.",
    categoryName: "Status"
  )
  static var openAppWhenRun: Bool = false

  @Parameter(title: "Node")
  var node: JokoNodeEntity?

  @Parameter(title: "Refresh Live", default: false)
  var refreshLive: Bool

  static var parameterSummary: some ParameterSummary {
    Summary("Get account quota for \(\.$node)") {
      \.$refreshLive
    }
  }

  func perform() async throws -> some IntentResult & ReturnsValue<JokoQuotaSummaryEntity> & ProvidesDialog {
    let requestedId = (node?.id != JokoNodeEntity.autoID) ? node?.id : nil

    if refreshLive {
      var payload: [String: Any] = ["refreshLive": true]
      if let requestedId, !requestedId.isEmpty {
        payload["profileId"] = requestedId
      }
      if let live = try? await JokoShortcutsBridge.shared.performBackgroundRequest(
        kind: "get_quota_summary",
        payload: payload,
        timeoutSeconds: 12
      ), (live["ok"] as? Bool) == true, let summary = live["summary"] as? String {
        let entity = JokoQuotaSummaryEntity(
          summary: summary,
          nodeName: (live["nodeName"] as? String) ?? localizedString("Node"),
          lowestRemainingPercent: live["lowestRemainingPercent"] as? Int,
          todayTokens: live["todayTokens"] as? String
        )
        JokoShortcutResultCache.shared.store(entity)
        return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
      }
    }

    if let reading = JokoShortcutsStore.loadCachedQuota(profileId: requestedId) {
      let summary = Self.formatReading(reading)
      let entity = JokoQuotaSummaryEntity(
        summary: summary,
        nodeName: reading.nodeName,
        lowestRemainingPercent: JokoShortcutsStore.lowestRemainingPercent(from: reading),
        todayTokens: reading.todayTokens.map(JokoShortcutsStore.formatCompactTokens)
      )
      JokoShortcutResultCache.shared.store(entity)
      return .result(value: entity, dialog: IntentDialog(stringLiteral: summary))
    }

    let empty = localizedString("No quota data available yet. Open Joko while your node is online to sync.")
    let entity = JokoQuotaSummaryEntity(
      summary: empty,
      nodeName: node?.name ?? "",
      lowestRemainingPercent: nil,
      todayTokens: nil
    )
    JokoShortcutResultCache.shared.store(entity)
    return .result(value: entity, dialog: IntentDialog(stringLiteral: empty))
  }

  private static func formatReading(_ reading: JokoShortcutQuotaReading) -> String {
    var parts: [String] = []
    for item in reading.items.prefix(4) {
      parts.append("\(item.title) \(item.remainingPercent)%")
    }
    var lines: [String] = []
    if !parts.isEmpty {
      lines.append("\(reading.nodeName): \(parts.joined(separator: ", "))")
    }
    if let tokens = reading.todayTokens {
      let compact = JokoShortcutsStore.formatCompactTokens(tokens)
      lines.append(String(format: localizedString("quota.todayTokens %@"), compact))
    }
    if lines.isEmpty {
      return localizedString("No quota data available yet. Open Joko while your node is online to sync.")
    }
    return lines.joined(separator: ". ")
  }
}

@available(iOS 16.0, *)
struct OpenJokoIntent: AppIntent {
  static var title: LocalizedStringResource = "Open Joko"
  static var description = IntentDescription(
    "Jump directly to Pending Tasks, New Task, Remote Desktop, Usage, or Automations in Joko.",
    categoryName: "Navigation"
  )
  static var openAppWhenRun: Bool = true

  @Parameter(title: "Destination", default: .pendingTasks)
  var destination: JokoDestinationOption

  @Parameter(title: "Node")
  var node: JokoNodeEntity?

  static var parameterSummary: some ParameterSummary {
    Summary("Open \(\.$destination) in Joko") {
      \.$node
    }
  }

  func perform() async throws -> some IntentResult {
    var payload: [String: Any] = [
      "kind": "open_destination",
      "destination": destination.rawValue,
    ]
    if let id = node?.id, !id.isEmpty, id != JokoNodeEntity.autoID {
      payload["profileId"] = id
      payload["nodeName"] = node?.name ?? ""
    }
    JokoShortcutsBridge.shared.enqueueForegroundAction(payload)
    return .result()
  }
}
