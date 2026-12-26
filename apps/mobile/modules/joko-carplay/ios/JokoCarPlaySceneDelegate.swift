// Licensed under the Apache License, Version 2.0; see apps/mobile/third-party/partner-voice/NOTICE.
import CarPlay
import UIKit

private func label(_ key: String) -> String {
  let bundle = Bundle(for: JokoCarPlaySceneDelegate.self)
  let resources = bundle.url(forResource: "JokoCarPlay", withExtension: "bundle")
    .flatMap(Bundle.init(url:)) ?? bundle
  return resources.localizedString(forKey: key, value: key, table: nil)
}

@available(iOS 26.4, *)
@MainActor
final class CarPlayVoiceController: NSObject, CPInterfaceControllerDelegate {
  static let shared = CarPlayVoiceController()
  var owner: String? {
    didSet {
      guard owner != oldValue else { return }
      clearTasks()
      companions = []
      companionsList?.updateSections([])
      selected = ""
      reason = "connecting"
      muted = false
      ready = false
      state = "unavailable"
      if let interface, interface.topTemplate !== template {
        interface.popToRootTemplate(animated: false, completion: nil)
      }
      render()
    }
  }
  var command: ((String) -> Void)?
  var connectionChanged: (([String: Bool]) -> Void)?

  private static let recoverableReasons: Set<String> = [
    "phoneOnly", "noResult", "unavailableTask",
    "connectionFailed",
    "voiceFailed",
    "noSpeech",
    "offline",
    "saveFailed",
    "configureVoice",
    "upgradeHost",
    "busy",
  ]
  private static let liveCallStates: Set<String> = ["listening", "processing", "speaking"]

  private var sceneActive = false
  private var contentStyle: UIUserInterfaceStyle = .unspecified
  private weak var interface: CPInterfaceController?
  private var companions: [[String: String]] = []
  private var selected = ""
  private var reason = "connecting"
  private var muted = false
  private var recent = CarPlayRecents()
  private weak var recentList: CPListTemplate?
  private weak var taskDetail: CPInformationTemplate?
  private var detailID: String?
  private lazy var reader = CarPlayReader()
  private var isSettingRootTemplate = false
  private var needsPostSetRootRender = false
  private var template: CPVoiceControlTemplate?
  private weak var companionsList: CPListTemplate?
  private var companionItems: [String: CPListItem] = [:]
  private var companionSignatures: [String: String] = [:]
  private var isPoppingToRoot = false
  private var pendingRootRender = false
  private var lastSelectedSignature = ""
  private var ready = false
  private var state = "unavailable"

  private func carScale() -> CGFloat {
    let scale = interface?.carTraitCollection.displayScale ?? 2.0
    return scale > 0 ? scale : 2.0
  }

  private func resolvedStyle() -> UIUserInterfaceStyle {
    if contentStyle != .unspecified { return contentStyle }
    let traitStyle = interface?.carTraitCollection.userInterfaceStyle ?? .unspecified
    return traitStyle == .unspecified ? .dark : traitStyle
  }

  private func trimmed(_ value: String?) -> String? {
    guard let s = value?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  private func selectedRow() -> [String: String]? {
    companions.first { $0["id"] == selected }
  }

  func connect(_ controller: CPInterfaceController, active: Bool, style: UIUserInterfaceStyle) {
    interface = controller
    controller.delegate = self
    sceneActive = active
    contentStyle = style
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    clearTasks()
    isPoppingToRoot = false
    pendingRootRender = false
    isSettingRootTemplate = false
    needsPostSetRootRender = false
    render()
    connectionChanged?(connectionSnapshot())
  }

  func setContentStyle(_ style: UIUserInterfaceStyle) {
    guard style != .unspecified, style != contentStyle else { return }
    contentStyle = style
    guard template != nil else { return }
    if isPushedTemplateVisibleOrPopping() {
      pendingRootRender = true
      return
    }
    render()
  }

  private func isPushedTemplateVisibleOrPopping() -> Bool {
    guard !isPoppingToRoot else { return true }
    guard let top = interface?.topTemplate else { return false }
    return top === companionsList || top === recentList || top === taskDetail
  }

  private func updateNavigationBars(for template: CPVoiceControlTemplate, activeState: String) {
    template.leadingNavigationBarButtons = []
    template.trailingNavigationBarButtons = []
    if Self.liveCallStates.contains(activeState) {
      if recent.reading == nil && CPVoiceControlState.maximumActionButtonCount < 2 {
        template.trailingNavigationBarButtons = [makeMuteBarButton(scale: carScale())]
      }
    } else {
      if owner != nil && !["signIn", "connecting", "unlock"].contains(reason) {
        template.leadingNavigationBarButtons = [CPBarButton(title: label("recent")) { [weak self] _ in
          self?.showTasks()
        }]
      }
      if !companions.isEmpty { template.trailingNavigationBarButtons = [makeBuddiesBarButton()] }
    }
  }

  private func makeBuddiesBarButton() -> CPBarButton {
    CPBarButton(title: label("companions")) { [weak self] _ in
      self?.showCompanions()
    }
  }

  private func makeMuteBarButton(scale: CGFloat) -> CPBarButton {
    let scope = owner
    let img = JokoCarPlayAvatar.navBarMuteImage(muted: muted, scale: scale)
    img.accessibilityLabel = label(muted ? "unmute" : "mute")
    return CPBarButton(image: img) { [weak self] _ in
      guard let self, self.sceneActive, self.owner == scope, self.recent.reading == nil, Self.liveCallStates.contains(self.state) else { return }
      self.command?("toggleMute")
    }
  }

  private func liveCallStatusText(for id: String) -> String {
    (id == "listening" && muted) ? label("muted") : label(id)
  }

  private func titleVariants(for id: String, selectedRow: [String: String]?) -> [String] {
    let buddyName = trimmed(selectedRow?["name"])
    let hostName = trimmed(selectedRow?["hostName"])

    if id == "unavailable" {
      if reason == "offline", let hostName {
        return [String(format: label("hostOfflineFormat"), hostName), label("offline")]
      }
      return [label(reason)]
    }
    if id == "ready" {
      if let buddyName, let hostName {
        return ["\(buddyName) · \(hostName)", buddyName]
      }
      return [buddyName ?? label("ready")]
    }
    if recent.reading != nil { return [label(id)] }
    let statusText = liveCallStatusText(for: id)
    if let buddyName {
      return ["\(buddyName) · \(statusText)", statusText]
    }
    return [statusText]
  }

  private func actionButtons(for id: String, scale: CGFloat) -> [CPButton] {
    let maxButtons = max(1, CPVoiceControlState.maximumActionButtonCount)
    switch id {
    case "ready":
      return [actionButton(action: "start", labelKey: "start", kind: .start, scale: scale, requiresReady: true)]
    case "listening", "processing", "speaking":
      let endButton = actionButton(action: "cancel", labelKey: recent.reading == nil ? "cancel" : "stopReading", kind: .endCall, scale: scale, requiresReady: true)
      if recent.reading != nil { return [endButton] }
      if maxButtons >= 2 {
        let muteButton = actionButton(
          action: "toggleMute",
          labelKey: muted ? "unmute" : "mute",
          kind: muted ? .unmute : .mute,
          scale: scale,
          requiresReady: true
        )
        return [muteButton, endButton]
      }
      return [endButton]
    case "unavailable" where Self.recoverableReasons.contains(reason):
      return [actionButton(action: "refresh", labelKey: "retry", kind: .retry, scale: scale, requiresReady: false)]
    default:
      return []
    }
  }

  // MARK: - Recent tasks

  private func clearTasks() {
    reader.stop()
    recent = CarPlayRecents()
    recentList?.updateSections([])
    recentList = nil
    if let info = taskDetail { updateDetail(info, row: nil) }
    taskDetail = nil
    detailID = nil
  }

  func setRecent(_ rows: [[String: String]]) {
    let invalidated = recent.replace(rows)
    if invalidated { reader.stop() }
    recentList?.updateSections(taskSections())
    if let detail = taskDetail, let id = detailID { updateDetail(detail, row: recent.entry(id)) }
    if invalidated && !isPushedTemplateVisibleOrPopping() { render() }
  }

  private func taskSections() -> [CPListSection] {
    let icons = ["task": "checklist", "running": "waveform", "offlineShort": "wifi.slash", "phoneOnly": "iphone"]
    let items = recent.rows.prefix(CPListTemplate.maximumItemCount).map { row -> CPListItem in
      let image = UIImage(systemName: icons[row.status] ?? "bubble.left.and.bubble.right")?.withRenderingMode(.alwaysTemplate)
      let item = CPListItem(text: row.title, detailText: label(row.status), image: image,
                            accessoryImage: nil, accessoryType: .disclosureIndicator)
      item.handler = { [weak self] _, done in
        self?.showTask(row.id)
        done()
      }
      return item
    }
    return items.isEmpty ? [] : [CPListSection(items: items)]
  }

  private func showTasks() {
    guard let interface, owner != nil, sceneActive, !isPoppingToRoot, !isSettingRootTemplate,
          interface.topTemplate === template, !Self.liveCallStates.contains(state) else { return }
    let list = CPListTemplate(title: label("recent"), sections: taskSections())
    list.emptyViewTitleVariants = [label("noRecent")]
    list.emptyViewSubtitleVariants = [label("noRecentHint")]
    recentList = list
    interface.pushTemplate(list, animated: true, completion: nil)
  }

  private func updateDetail(_ info: CPInformationTemplate, row: CarPlayRecents.Entry?) {
    info.title = row?.title ?? label("recent")
    info.items = [CPInformationItem(title: label(row?.status ?? "unavailableTask"), detail: nil)]
    guard let row else { info.actions = []; return }
    var actions: [CPTextButton] = []
    if row.canResume {
      actions.append(CPTextButton(title: label("resume"), textStyle: .confirm) { [weak self] _ in
        self?.performTaskAction(row.id, read: false)
      })
    }
    if row.canRead {
      actions.append(CPTextButton(title: label("listen"), textStyle: .normal) { [weak self] _ in
        self?.performTaskAction(row.id, read: true)
      })
    }
    info.actions = actions
  }

  private func showTask(_ id: String) {
    guard let interface, sceneActive, let list = recentList, interface.topTemplate === list,
          let row = recent.entry(id), !Self.liveCallStates.contains(state) else { return }
    let info = CPInformationTemplate(title: row.title, layout: .leading,
      items: [CPInformationItem(title: label(row.status), detail: nil)], actions: [])
    updateDetail(info, row: row)
    taskDetail = info
    detailID = id
    interface.pushTemplate(info, animated: true, completion: nil)
  }

  private func performTaskAction(_ id: String, read: Bool) {
    guard let interface, let scope = owner, sceneActive, !isPoppingToRoot, let info = taskDetail,
          interface.topTemplate === info, detailID == id, !Self.liveCallStates.contains(state) else { return }
    isPoppingToRoot = true
    interface.popToRootTemplate(animated: true) { [weak self] success, _ in
      Task { @MainActor in
        guard let self, self.owner == scope, self.interface === interface else { return }
        self.finishPopToRoot()
        guard success, self.sceneActive, !Self.liveCallStates.contains(self.state),
              self.recent.select(id, read: read) else { return }
        if read {
          self.update("processing")
          self.render()
        }
        self.command?((read ? "read:" : "resume:") + id)
      }
    }
  }

  func speak(row: String, request: String, text: String) -> Bool {
    guard sceneActive, let scope = owner, state == "processing" || state == "speaking",
          recent.begin(row, requestID: request, text: text) else { return false }
    update("speaking")
    reader.play(text) { [weak self] in
      guard let self, self.owner == scope, self.recent.request == request else { return }
      self.command?("readFinished:" + request)
    }
    return true
  }

  func stopReading(row: String, request: String) {
    guard recent.reading == row, recent.request == nil || recent.request == request else { return }
    reader.stop()
    recent.stop()
    if interface != nil && !isPushedTemplateVisibleOrPopping() { render() }
  }

  private func makeVoiceState(
    id: String,
    selectedRow: [String: String]?,
    style: UIUserInterfaceStyle,
    scale: CGFloat
  ) -> CPVoiceControlState {
    let titles = titleVariants(for: id, selectedRow: selectedRow)
    let hero = JokoCarPlayAvatar.voiceStateImage(
      for: selectedRow,
      state: id,
      muted: muted,
      reason: reason,
      style: style,
      scale: scale
    )
    let stateObj = CPVoiceControlState(
        identifier: id,
        titleVariants: titles,
        image: hero,
        repeats: false
      )
    stateObj.actionButtons = actionButtons(for: id, scale: scale)
    return stateObj
  }

  private func render() {
    guard let controller = interface else { return }
    if isSettingRootTemplate {
      needsPostSetRootRender = true
      return
    }
    pendingRootRender = false
    needsPostSetRootRender = false
    let currentRow = selectedRow()
    lastSelectedSignature = currentRow.map { JokoCarPlayAvatar.signature(for: $0) } ?? ""
    let scale = carScale()
    let style = resolvedStyle()

    let allIdentifiers = ["unavailable", "ready", "listening", "processing", "speaking"]
    // Place the current state first so the freshly created CPVoiceControlTemplate
    // opens directly on `self.state` without a single-frame flash of "unavailable".
    let orderedIdentifiers = [self.state] + allIdentifiers.filter { $0 != self.state }
    let states = orderedIdentifiers.map { id in
      makeVoiceState(
        id: id,
        selectedRow: currentRow,
        style: style,
        scale: scale
      )
    }
    let template = CPVoiceControlTemplate(voiceControlStates: states)
    self.template = template
    updateNavigationBars(for: template, activeState: self.state)
    isSettingRootTemplate = true
    controller.setRootTemplate(template, animated: false) { [weak self] success, _ in
      Task { @MainActor in
        guard let self, self.interface === controller, self.template === template else { return }
        self.isSettingRootTemplate = false
        if self.needsPostSetRootRender && !self.isPushedTemplateVisibleOrPopping() {
          self.needsPostSetRootRender = false
          self.render()
          return
        }
        guard success, self.template === template else { return }
        if template.activeStateIdentifier != self.state {
          template.activateVoiceControlState(withIdentifier: self.state)
        }
        self.updateNavigationBars(for: template, activeState: self.state)
      }
    }
  }

  func configure(_ rows: [[String: String]], selected: String, reason: String) {
    let hadCompanions = !companions.isEmpty
    companions = rows
    let nextSelectedRow = rows.first { $0["id"] == selected }
    let nextSignature = nextSelectedRow.map { JokoCarPlayAvatar.signature(for: $0) } ?? ""
    let rootChanged = self.reason != reason
      || self.selected != selected
      || self.lastSelectedSignature != nextSignature
      || hadCompanions != !rows.isEmpty
    self.selected = selected
    self.reason = reason

    if isPushedTemplateVisibleOrPopping() {
      if let list = companionsList, !isPoppingToRoot {
        refreshVisibleList(list, rows: rows)
      }
      if rootChanged { pendingRootRender = true }
      return
    }
    if rootChanged { render() }
  }

  // MARK: - Flat Buddies Picker (Online First, Showing Host Computer & Status)

  private func orderedCompanions(_ rows: [[String: String]]) -> [[String: String]] {
    let online = rows.filter { $0["hostOnline"] != "0" }
    let offline = rows.filter { $0["hostOnline"] == "0" }
    return online + offline
  }

  private func buddyDetailText(for row: [String: String], isSelected: Bool) -> String? {
    let host = trimmed(row["hostName"])
    let onlineFlag = row["hostOnline"]
    if isSelected {
      if let host, onlineFlag == "0" {
        return "\(label("selected")) · \(host) · \(label("offlineShort"))"
      }
      if let host {
        return "\(label("selected")) · \(host)"
      }
      return label("selected")
    }
    if let host {
      if onlineFlag == "1" { return "\(host) · \(label("online"))" }
      if onlineFlag == "0" { return "\(host) · \(label("offlineShort"))" }
      return host
    }
    if onlineFlag == "1" { return label("online") }
    if onlineFlag == "0" { return label("offlineShort") }
    return nil
  }

  private func refreshVisibleList(_ list: CPListTemplate, rows: [[String: String]]) {
    let scale = carScale()
    let maxSize = CPListItem.maximumImageSize
    let ordered = orderedCompanions(rows)
    let idsMatch = ordered.prefix(CPListTemplate.maximumItemCount).compactMap { $0["id"] }
      == list.sections.first?.items.compactMap { ($0 as? CPListItem)?.userInfo as? String }
    if !idsMatch {
      let rebuilt = buildListItems(rows: ordered, scale: scale, maxSize: maxSize)
      companionItems = rebuilt.itemsById
      companionSignatures = rebuilt.signaturesById
      list.updateSections([CPListSection(items: rebuilt.items)])
      return
    }
    for row in ordered {
      guard let id = row["id"], let item = companionItems[id] else { continue }
      let sig = JokoCarPlayAvatar.signature(for: row)
      if companionSignatures[id] != sig {
        companionSignatures[id] = sig
        item.setImage(JokoCarPlayAvatar.listItemImage(for: row, maxSize: maxSize, scale: scale))
      }
      let isSelected = id == selected
      item.setDetailText(buddyDetailText(for: row, isSelected: isSelected))
      item.setAccessoryImage(isSelected ? JokoCarPlayAvatar.selectedAccessoryImage(scale: scale) : nil)
    }
  }

  private func buildListItems(
    rows: [[String: String]],
    scale: CGFloat,
    maxSize: CGSize
  ) -> (items: [CPListItem], itemsById: [String: CPListItem], signaturesById: [String: String]) {
    let checkmark = JokoCarPlayAvatar.selectedAccessoryImage(scale: scale)
    var nextItems: [String: CPListItem] = [:]
    var nextSignatures: [String: String] = [:]
    let items = rows.prefix(CPListTemplate.maximumItemCount).map { row in
      let id = row["id"] ?? ""
      let isSelected = id == selected
      let avatar = JokoCarPlayAvatar.listItemImage(for: row, maxSize: maxSize, scale: scale)
      let item = CPListItem(
        text: row["name"] ?? "",
        detailText: buddyDetailText(for: row, isSelected: isSelected),
        image: avatar,
        accessoryImage: isSelected ? checkmark : nil,
        accessoryType: .none
      )
      item.userInfo = id
      let scope = owner
      item.handler = { [weak self] _, completion in
        guard let self, self.owner == scope, self.sceneActive, self.companionItems[id] != nil else {
          completion()
          return
        }
        self.handleBuddySelection(id: id, completion: completion)
      }
      if !id.isEmpty {
        nextItems[id] = item
        nextSignatures[id] = JokoCarPlayAvatar.signature(for: row)
      }
      return item
    }
    return (items, nextItems, nextSignatures)
  }

  private func handleBuddySelection(id: String, completion: @escaping () -> Void) {
    guard let interface, let list = companionsList, interface.topTemplate === list else {
      completion()
      return
    }
    if Self.liveCallStates.contains(state) {
      // A live call retains its original voice until it ends.
      completion()
      isPoppingToRoot = true
      interface.popToRootTemplate(animated: true) { [weak self] _, _ in
        Task { @MainActor in
          self?.finishPopToRoot()
        }
      }
      return
    }

    isPoppingToRoot = true
    selected = id
    pendingRootRender = true
    command?("select:" + id)
    completion()
    interface.popToRootTemplate(animated: true) { [weak self] _, _ in
      Task { @MainActor in
        self?.finishPopToRoot()
      }
    }
  }

  private func showCompanions() {
    guard let interface, sceneActive else { return }
    guard !isSettingRootTemplate, !isPoppingToRoot, interface.topTemplate === template,
          !Self.liveCallStates.contains(state) else { return }
    let scale = carScale()
    let maxSize = CPListItem.maximumImageSize
    let ordered = orderedCompanions(companions)
    let built = buildListItems(rows: ordered, scale: scale, maxSize: maxSize)
    let list = CPListTemplate(title: label("companions"), sections: [CPListSection(items: built.items)])
    list.emptyViewTitleVariants = [label("noCompanions")]
    list.emptyViewSubtitleVariants = [label("noCompanionsHint")]
    let refreshImage = JokoCarPlayAvatar.navBarRefreshImage(scale: scale)
    refreshImage.accessibilityLabel = label("refresh")
    list.trailingNavigationBarButtons = [CPBarButton(image: refreshImage) { [weak self] _ in
      self?.command?("refresh")
    }]
    companionsList = list
    companionItems = built.itemsById
    companionSignatures = built.signaturesById
    interface.pushTemplate(list, animated: true) { [weak self] success, _ in
      guard !success else { return }
      Task { @MainActor in
        self?.finishPopToRoot()
      }
    }
  }

  private func finishPopToRoot() {
    isPoppingToRoot = false
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    recentList = nil
    taskDetail = nil
    detailID = nil
    if pendingRootRender {
      render()
    }
  }

  nonisolated func templateDidAppear(_ aTemplate: CPTemplate, animated: Bool) {
    Task { @MainActor in
      if aTemplate === self.template {
        self.finishPopToRoot()
      }
    }
  }

  private func actionButton(
    action: String,
    labelKey: String,
    kind: JokoCarPlayAvatar.ActionButtonKind,
    scale: CGFloat,
    requiresReady: Bool
  ) -> CPButton {
    let image = JokoCarPlayAvatar.actionButtonImage(kind: kind, scale: scale)
    image.accessibilityLabel = label(labelKey)
    let scope = owner
    return CPButton(image: image) { [weak self] _ in
      guard let self, self.sceneActive, let scope, self.owner == scope else { return }
      if requiresReady && !self.ready { return }
      self.command?(action)
    }
  }

  func setMuted(_ nextMuted: Bool) {
    guard nextMuted != muted else { return }
    muted = nextMuted
    guard template != nil else { return }
    if isPushedTemplateVisibleOrPopping() {
      pendingRootRender = true
      return
    }
    if Self.liveCallStates.contains(state) {
      render()
    }
  }

  func update(_ requested: String) {
    guard interface != nil else { return }
    let next = requested
    guard ["ready", "listening", "processing", "speaking", "unavailable"].contains(next) else { return }
    let changed = next != state
    let wasInLiveCall = Self.liveCallStates.contains(state)
    let nowInLiveCall = Self.liveCallStates.contains(next)
    let leavingLiveCall = wasInLiveCall && !nowInLiveCall
    ready = next != "unavailable"
    state = next

    if leavingLiveCall || (!nowInLiveCall && recent.reading != nil) {
      let refresh = muted || recent.reading != nil || pendingRootRender
      muted = false
      reader.stop()
      recent.stop()
      if refresh && !isPushedTemplateVisibleOrPopping() { render(); return }
    } else if nowInLiveCall && isPushedTemplateVisibleOrPopping() && !isPoppingToRoot {
      interface?.popToRootTemplate(animated: false, completion: nil)
    }

    if let template, changed || template.activeStateIdentifier != next {
      template.activateVoiceControlState(withIdentifier: next)
      updateNavigationBars(for: template, activeState: next)
    }
  }

  func connectionSnapshot() -> [String: Bool] {
    ["connected": template != nil, "active": sceneActive]
  }

  func setSceneActive(_ active: Bool) {
    sceneActive = active
    if !active {
      clearTasks()
    } else if pendingRootRender && !isPushedTemplateVisibleOrPopping() {
      render()
    }
    connectionChanged?(connectionSnapshot())
  }

  func disconnect() {
    clearTasks()
    selected = ""
    companions = []
    reason = "connecting"
    template = nil
    companionsList = nil
    companionItems.removeAll()
    companionSignatures.removeAll()
    isPoppingToRoot = false
    pendingRootRender = false
    isSettingRootTemplate = false
    needsPostSetRootRender = false
    muted = false
    ready = false
    state = "unavailable"
    interface?.delegate = nil
    interface = nil
    sceneActive = false
    // Emit connection=false only; JS ends CarPlay-owned calls and keeps unlocked
    // phone-origin calls alive, whereas "cancel" is reserved for explicit End Call taps.
    connectionChanged?(connectionSnapshot())
  }
}

@objc(JokoCarPlaySceneDelegate)
public final class JokoCarPlaySceneDelegate: UIResponder, CPTemplateApplicationSceneDelegate {
  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didConnect interfaceController: CPInterfaceController) {
    guard #available(iOS 26.4, *) else {
      let item = CPListItem(text: label("requiresNewerIOS"), detailText: nil)
      item.isEnabled = false
      let template = CPListTemplate(title: "Joko", sections: [CPListSection(items: [item])])
      interfaceController.setRootTemplate(template, animated: false, completion: nil)
      return
    }
    JokoCarPlayBootstrap.ensureStarted()
    CarPlayVoiceController.shared.connect(
      interfaceController,
      active: scene.activationState == .foregroundActive,
      style: scene.contentStyle
    )
  }

  public func contentStyleDidChange(_ contentStyle: UIUserInterfaceStyle) {
    if #available(iOS 26.4, *) {
      CarPlayVoiceController.shared.setContentStyle(contentStyle)
    }
  }

  public func sceneDidBecomeActive(_ scene: UIScene) {
    if #available(iOS 26.4, *) {
      CarPlayVoiceController.shared.setSceneActive(true)
    }
  }

  public func sceneWillResignActive(_ scene: UIScene) {
    if #available(iOS 26.4, *) {
      CarPlayVoiceController.shared.setSceneActive(false)
    }
  }

  public func templateApplicationScene(_ scene: CPTemplateApplicationScene,
                                      didDisconnect interfaceController: CPInterfaceController) {
    if #available(iOS 26.4, *) {
      CarPlayVoiceController.shared.disconnect()
    }
  }
}
