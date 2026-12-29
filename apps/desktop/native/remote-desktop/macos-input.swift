import Foundation
import ApplicationServices
import AppKit
import IOKit.graphics
import Security
import Darwin
import Vision
import LocalAuthentication

guard let inputCaller = DesktopInputCaller.authenticate() else { exit(77) }

func ownedConsoleSession() -> [String: Any]? {
  guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
    (state[kCGSessionUserIDKey as String] as? NSNumber)?.uint32Value == geteuid(),
    state[kCGSessionOnConsoleKey as String] as? Bool == true,
    state[kCGSessionLoginDoneKey as String] as? Bool == true,
    state["CGSSessionScreenIsLocked"] as? Bool != nil else { return nil }
  return state
}

func unlockedSession() -> Bool {
  return ownedConsoleSession()?["CGSSessionScreenIsLocked"] as? Bool == false
}

func clipboardCounter(portable: Bool) -> String {
  guard unlockedSession() else { return "unavailable" }
  if portable && (NSPasteboard.general.pasteboardItems?.count ?? 0) > 1 { return "unsupported" }
  return String(NSPasteboard.general.changeCount)
}

if CommandLine.arguments == [CommandLine.arguments[0], "--clipboard-counter"] {
  var bytes: [UInt8] = []
  while true {
    var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    guard poll(&descriptor, 1, 5000) > 0 else { exit(0) }
    var byte: UInt8 = 0
    guard read(STDIN_FILENO, &byte, 1) == 1 else { exit(0) }
    if byte != 10 {
      bytes.append(byte)
      if bytes.count > 32 { exit(2) }
      continue
    }
    autoreleasepool {
      guard inputCaller.code() != nil else { exit(77) }
      let parts = String(bytes: bytes, encoding: .utf8)?.split(separator: " ") ?? []
      guard parts.count == 2, parts[0].count <= 16, UInt64(parts[0]) != nil,
        parts[1] == "0" || parts[1] == "1" else { exit(2) }
      print("\(parts[0]) \(clipboardCounter(portable: parts[1] == "1"))"); fflush(stdout)
    }
    bytes.removeAll(keepingCapacity: true)
  }
}

// Expose only the change counter. Clipboard bytes never cross the helper's
// stdout boundary, and rich transfer refuses multiple pasteboard items.
if CommandLine.arguments.count == 2 &&
  ["--clipboard-version", "--clipboard-content-version"].contains(CommandLine.arguments[1]) {
  guard unlockedSession() else { exit(2) }
  if CommandLine.arguments[1] == "--clipboard-content-version" &&
    (NSPasteboard.general.pasteboardItems?.count ?? 0) > 1 { exit(3) }
  print(NSPasteboard.general.changeCount)
  exit(0)
}

// Read the focused accessibility selection instead of attributing an
// arbitrary background pasteboard change to a synthesized Copy shortcut.
if CommandLine.arguments.count == 2 &&
  ["--clipboard-selection", "--clipboard-content-selection"].contains(CommandLine.arguments[1]) {
  guard unlockedSession(), AXIsProcessTrusted(),
    let application = NSWorkspace.shared.frontmostApplication else { exit(2) }
  let root = AXUIElementCreateApplication(application.processIdentifier)
  AXUIElementSetMessagingTimeout(root, 0.3)
  var focused: CFTypeRef?
  guard AXUIElementCopyAttributeValue(
      root, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
    let focused = focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { exit(2) }
  let element = focused as! AXUIElement
  guard handoffSecureClassification(element) == false else { exit(2) }
  var raw: CFTypeRef?
  let selectionResult = AXUIElementCopyAttributeValue(
    element, kAXSelectedTextAttribute as CFString, &raw)
  var role: CFTypeRef?
  _ = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
  let nonText = CommandLine.arguments[1] == "--clipboard-content-selection" &&
    selectionResult == .attributeUnsupported &&
    ["AXImage", "AXButton", "AXGroup", "AXScrollArea", "AXList", "AXTable", "AXOutline",
      "AXRow", "AXCell"].contains(role as? String ?? "")
  // A confirmed empty selection is different from an accessibility error.
  guard selectionResult == .success || selectionResult == .noValue || nonText else { exit(2) }
  let selectionText: String? = (selectionResult == .noValue || nonText) ? "" : raw as? String
  guard let text = selectionText, text.utf16.count <= 16_384,
    NSWorkspace.shared.frontmostApplication?.processIdentifier == application.processIdentifier,
    let data = try? JSONSerialization.data(withJSONObject: ["text": text]),
    let json = String(data: data, encoding: .utf8) else { exit(2) }
  var current: CFTypeRef?
  guard unlockedSession(), AXUIElementCopyAttributeValue(
      root, kAXFocusedUIElementAttribute as CFString, &current) == .success,
    let current = current, CFEqual(current, element), handoffSecureClassification(element) == false else { exit(2) }
  print(json)
  exit(0)
}

// Display configuration is a separate authenticated one-shot command. It
// never acquires input ownership or prompts for Accessibility permission.
// Ordinary selection uses the UI enumeration. Captured cleanup validates the
// original against all modes and may restore this UID's locked login session.
if (CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--display-modes") ||
  (CommandLine.arguments.count == 4 &&
    (CommandLine.arguments[1] == "--display-mode" || CommandLine.arguments[1] == "--restore-display-mode")) {
  guard let display = UInt32(CommandLine.arguments[2]), CGDisplayIsOnline(display) != 0,
    let modes = CGDisplayCopyAllDisplayModes(
      display,
      [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
    ) as? [CGDisplayMode],
    let current = CGDisplayCopyDisplayMode(display) else { exit(2) }
  if CommandLine.arguments[1] == "--display-modes" {
    var preferred: [String: CGDisplayMode] = [:]
    for mode in modes where mode.isUsableForDesktopGUI() {
      let key = "\(mode.width)x\(mode.height)"
      if let prior = preferred[key],
        prior.ioDisplayModeID == current.ioDisplayModeID ||
          (mode.ioDisplayModeID != current.ioDisplayModeID &&
            prior.pixelWidth >= mode.pixelWidth && prior.refreshRate >= mode.refreshRate) {
        continue
      }
      preferred[key] = mode
    }
    let result = preferred.values.sorted {
      $0.width == $1.width ? $0.height < $1.height : $0.width < $1.width
    }.map {
      [
        "id": String($0.ioDisplayModeID),
        "width": $0.width,
        "height": $0.height,
        "current": $0.ioDisplayModeID == current.ioDisplayModeID,
        "native": ($0.ioFlags & UInt32(kDisplayModeNativeFlag)) != 0
      ] as [String: Any]
    }
    guard let data = try? JSONSerialization.data(withJSONObject: result),
      let json = String(data: data, encoding: .utf8) else { exit(2) }
    print(json)
    exit(0)
  }
  let restoring = CommandLine.arguments[1] == "--restore-display-mode"
  func modeSessionAllowed() -> Bool {
    return inputCaller.code() != nil && (restoring ? ownedConsoleSession() != nil : unlockedSession())
  }
  guard modeSessionAllowed(), let modeID = UInt32(CommandLine.arguments[3]),
    let mode = modes.first(where: {
      $0.ioDisplayModeID == modeID && $0.isUsableForDesktopGUI()
    }) else { exit(2) }
  var configuration: CGDisplayConfigRef?
  guard CGBeginDisplayConfiguration(&configuration) == .success,
    let configuration = configuration else { exit(3) }
  guard CGConfigureDisplayWithDisplayMode(configuration, display, mode, nil) == .success else {
    CGCancelDisplayConfiguration(configuration)
    exit(3)
  }
  guard modeSessionAllowed() else { CGCancelDisplayConfiguration(configuration); exit(2) }
  guard CGCompleteDisplayConfiguration(configuration, .forSession) == .success else { exit(3) }
  print("ready")
  exit(0)
}

if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--check" {
  print(AXIsProcessTrusted() ? "ready" : "permission")
  exit(0)
}

// Positive proof only. Missing login ownership, the pre-login/FileVault UI,
// another console user, or an unreadable lock bit is never treated as an
// unlocked desktop.
if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--lock-state" {
  guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
    (state[kCGSessionUserIDKey as String] as? NSNumber)?.uint32Value == geteuid(),
    state[kCGSessionOnConsoleKey as String] as? Bool == true,
    state[kCGSessionLoginDoneKey as String] as? Bool == true,
    let locked = state["CGSSessionScreenIsLocked"] as? Bool else {
    print("unsupported")
    exit(0)
  }
  print(locked ? "locked-logged-in" : "unlocked")
  exit(0)
}

enum SessionLockFailure: String {
  case session
  case caller
  case permission
  case timeout
}

func systemLockScreen() -> (@convention(c) () -> Int32)? {
  guard let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
    let symbol = dlsym(handle, "SACLockScreenImmediate") else { return nil }
  return unsafeBitCast(symbol, to: (@convention(c) () -> Int32).self)
}

func lockOwnedSession(requireCaller: Bool) -> SessionLockFailure? {
  func awaitLock(_ seconds: TimeInterval) -> SessionLockFailure? {
    let deadline = Date().addingTimeInterval(seconds)
    repeat {
      guard let current = ownedConsoleSession() else { return .session }
      guard !requireCaller || inputCaller.code() != nil else { return .caller }
      if current["CGSSessionScreenIsLocked"] as? Bool == true { return nil }
      usleep(50_000)
    } while Date() < deadline
    return .timeout
  }
  let initial = awaitLock(0)
  if initial != .timeout { return initial }
  let system = systemLockScreen()
  if let lockNow = system {
    _ = lockNow()
    let failure = awaitLock(1.5)
    if failure != .timeout { return failure }
  }
  guard AXIsProcessTrusted() else { return system == nil ? .permission : .timeout }
  let lockSource = CGEventSource(stateID: .privateState)
  var pressed = Set<CGKeyCode>()
  func lockKey(_ code: CGKeyCode, _ down: Bool) {
    if down { pressed.insert(code) } else { pressed.remove(code) }
    guard let event = CGEvent(keyboardEventSource: lockSource, virtualKey: code, keyDown: down) else { return }
    var flags: CGEventFlags = []
    if pressed.contains(59) { flags.insert(.maskControl) }
    if pressed.contains(55) { flags.insert(.maskCommand) }
    event.flags = flags
    event.post(tap: .cghidEventTap)
    usleep(8_000)
  }
  lockKey(59, true); lockKey(55, true); lockKey(12, true)
  lockKey(12, false); lockKey(55, false); lockKey(59, false)
  return awaitLock(3)
}

if CommandLine.arguments == [CommandLine.arguments[0], "--lock-keys"] {
  monitorConsoleLockButton(callerAlive: { inputCaller.code() != nil }, unlocked: unlockedSession,
    fallback: { _ = lockOwnedSession(requireCaller: false) })
}

if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--verify-owner" {
  guard inputCaller.code() != nil, ownedConsoleSession() != nil else { print("unavailable"); exit(2) }
  let context = LAContext()
  var problem: NSError?
  guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem) else {
    print("unavailable"); exit(0)
  }
  let reason = String(CommandLine.arguments[2].prefix(200))
  context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
    print(success ? "verified" : "denied"); fflush(stdout); exit(0)
  }
  RunLoop.main.run()
  exit(2)
}

let idleLock = CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--lock-if-idle"
if idleLock || (CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--lock-screen") {
  guard let state = ownedConsoleSession(), inputCaller.code() != nil else { exit(2) }
  if state["CGSSessionScreenIsLocked"] as? Bool == true { print("locked"); exit(0) }
  if idleLock {
    guard AXIsProcessTrusted(), unlockedSession() else { exit(2) }
    guard #available(macOS 14.0, *), let threshold = Int32(CommandLine.arguments[2]), threshold > 0,
      let anyInput = CGEventType(rawValue: UInt32.max) else { exit(2) }
    let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
    guard idle.isFinite, idle >= 0 else { exit(2) }
    if idle < Double(threshold) {
      print("wait \(Int(ceil(Double(threshold) - idle)))")
      exit(0)
    }
  }
  if let failure = lockOwnedSession(requireCaller: true) {
    print("lock-failed \(failure.rawValue)"); exit(2)
  }
  print("locked"); exit(0)
}

let inputArguments = Array(CommandLine.arguments.dropFirst())
let windowScope: HandoffConfine?
if inputArguments.first == "--window" {
  guard inputArguments.count == 3,
    let window = UInt32(inputArguments[1]), window > 0,
    let pid = Int32(inputArguments[2]), pid > 0 else { exit(2) }
  windowScope = HandoffConfine(window: window, pid: pid)
} else {
  guard inputArguments.isEmpty || ["--privacy-input", "--away-guard", "--handoff", "--handoff-qr", "--request-permission"]
    .contains(where: { inputArguments == [$0] }) else { exit(2) }
  windowScope = nil
}
guard unlockedSession() else { print("locked"); fflush(stdout); exit(2) }
struct PrivacyInputGate {
  var phase = 0
  var swallowed = Set<Int64>()
  mutating func consume(physical: Bool, press: Int64?, down: Bool, trigger: Bool, scroll: Bool = false) -> (Bool, Bool) {
    if !physical { return (phase == 2, false) }
    if scroll {
      let notify = phase == 0
      if notify { phase = 1 }
      return (true, notify)
    }
    if let press = press, swallowed.contains(press) {
      if !down { swallowed.remove(press) }
      return (true, false)
    }
    if phase == 0 && trigger {
      phase = 1
      if let press = press, down { swallowed.insert(press) }
      return (true, true)
    }
    if phase == 1 {
      if let press = press, down { swallowed.insert(press) }
      return (true, false)
    }
    return (false, false)
  }
}
struct AwayInputGate {
  static let scrollPoints = 30.0
  private var scrollSum = 0.0
  private var scrollStart = -Double.infinity
  mutating func isPresence(_ type: CGEventType, flags: CGEventFlags, scroll: Double, now: Double) -> Bool {
    switch type {
    case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown:
      return true
    case .flagsChanged:
      return !flags.intersection([.maskCommand, .maskShift, .maskControl, .maskAlternate]).isEmpty
    case .scrollWheel:
      if now - scrollStart > 1 { scrollStart = now; scrollSum = 0 }
      scrollSum += abs(scroll)
      return scrollSum >= Self.scrollPoints
    default:
      return false
    }
  }
}

struct AwayPointerNotice {
  private var lastNotice = -Double.infinity
  static func isMove(_ type: CGEventType) -> Bool {
    return type == .mouseMoved || type == .leftMouseDragged || type == .rightMouseDragged || type == .otherMouseDragged
  }
  mutating func due(_ now: Double) -> Bool {
    guard now - lastNotice >= 2.0 else { return false }
    lastNotice = now
    return true
  }
}

final class AwayGuard {
  var tap: CFMachPort?
  var gate = AwayInputGate()
  var pointer = AwayPointerNotice()
  private(set) var ended = false
  private let lockSession: () -> SessionLockFailure?
  init(lockSession: @escaping () -> SessionLockFailure?) { self.lockSession = lockSession }
  func finish(lock: Bool, reason: String) {
    if ended { return }
    ended = true
    if lock { print("reason \(reason)"); fflush(stdout) }
    DispatchQueue.global().async {
      if !lock { print("released"); fflush(stdout); exit(0) }
      if let failure = self.lockSession() { print("lock-failed \(failure.rawValue)"); fflush(stdout); exit(3) }
      DispatchQueue.main.sync { if let tap = self.tap { CGEvent.tapEnable(tap: tap, enable: false) } }
      print("locked"); fflush(stdout); exit(0)
    }
  }
}

// MARK: - Input handoff (代输入)
// One JSON request on stdin, one JSON reply on stdout. Owner values arrive only
// on stdin and are never printed. Text fields only report whether they contain
// text; secure fields never report a value or length.

let handoffMaxWalked = 6000
let handoffMaxEmitted = 1500
let handoffMaxDepth = 64
let handoffInteresting: Set<String> = [
  "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton",
  "AXCheckBox", "AXRadioButton", "AXRadioGroup", "AXMenuButton", "AXStaticText",
  "AXHeading", "AXWebArea", "AXDateTimeArea", "AXDisclosureTriangle", "AXTabGroup", "AXSearchField",
  "AXMenuItem", "AXSheet",
]

func handoffAttr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func handoffString(_ element: AXUIElement, _ name: String, limit: Int = 300) -> String? {
  guard let raw = handoffAttr(element, name) else { return nil }
  var text: String?
  if let value = raw as? String { text = value }
  else if let value = raw as? NSAttributedString { text = value.string }
  else if CFGetTypeID(raw) == CFURLGetTypeID() { text = (raw as! URL).absoluteString }
  guard let result = text?.trimmingCharacters(in: .whitespacesAndNewlines), !result.isEmpty else { return nil }
  return String(result.prefix(limit))
}
func handoffBool(_ element: AXUIElement, _ name: String) -> Bool? {
  guard let raw = handoffAttr(element, name) else { return nil }
  if let value = raw as? Bool { return value }
  if let value = raw as? NSNumber { return value.boolValue }
  return nil
}
func handoffFrame(_ element: AXUIElement) -> [Double]? {
  var point = CGPoint.zero, size = CGSize.zero
  guard let p = handoffAttr(element, kAXPositionAttribute), let s = handoffAttr(element, kAXSizeAttribute),
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID(),
    AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
  return [Double(point.x), Double(point.y), Double(size.width), Double(size.height)]
}
func handoffChildren(_ element: AXUIElement) -> [AXUIElement] {
  guard let raw = handoffAttr(element, kAXChildrenAttribute), let children = raw as? [AXUIElement] else { return [] }
  return children
}
func handoffTitleLabel(_ element: AXUIElement) -> String? {
  if handoffSecureClassification(element) == false, let label = handoffString(element, kAXValueAttribute) { return label }
  return handoffString(element, kAXTitleAttribute)
}
let handoffTextRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXDateTimeArea"]
/** Identity checked before acting: structure, labels and text protection, never the entered value. */
func handoffFingerprint(_ element: AXUIElement, role: String, subrole: String?, textField: Bool, secure: Bool?) -> String {
  let titleElement = handoffElement(handoffAttr(element, kAXTitleUIElementAttribute))
  return handoffControlFingerprint([
    role,
    subrole ?? "",
    handoffString(element, kAXTitleAttribute) ?? "",
    handoffString(element, kAXDescriptionAttribute) ?? "",
    handoffString(element, kAXPlaceholderValueAttribute) ?? "",
    titleElement.flatMap(handoffTitleLabel) ?? "",
  ], textField: textField, secure: secure)
}
func handoffPrepare(_ app: AXUIElement) {
  AXUIElementSetMessagingTimeout(app, 0.5)
  // Chromium/Electron only build their web accessibility tree for assistive clients.
  AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}
func handoffWindows(_ app: AXUIElement) -> [AXUIElement] {
  guard let raw = handoffAttr(app, kAXWindowsAttribute), let windows = raw as? [AXUIElement] else { return [] }
  return windows
}
func handoffWindowServerMetadata() -> [[String: Any]] {
  CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
}
func handoffBoundWindowID(_ request: [String: Any]) -> CGWindowID? {
  guard let spec = request["window"] as? [String: Any], let value = spec["windowId"] as? Int,
    let id = CGWindowID(exactly: value), id > 0 else { return nil }
  return id
}
func handoffResolveWindow(_ app: AXUIElement, _ request: [String: Any]) -> (AXUIElement, Int)? {
  let windows = handoffWindows(app)
  if let spec = request["window"] as? [String: Any] {
    if spec["windowId"] != nil {
      guard let id = handoffBoundWindowID(request), let pid = handoffPid(request) else { return nil }
      let ids = handoffWindowIdentities(handoffWindowServerMetadata(), pid: pid, frames: windows.map { handoffFrame($0) ?? [] })
      guard let index = ids.firstIndex(where: { $0 == id }) else { return nil }
      return (windows[index], index)
    }
    guard let title = spec["title"] as? String else { return nil }
    let matches = windows.indices.filter { (handoffString(windows[$0], kAXTitleAttribute) ?? "") == title }
    guard matches.count == 1, let index = matches.first else { return nil }
    return (windows[index], index)
  }
  for name in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
    if let window = handoffElement(handoffAttr(app, name)),
      let index = windows.firstIndex(where: { CFEqual($0, window) }) { return (window, index) }
  }
  return windows.isEmpty ? nil : (windows[0], 0)
}

let handoffPageAttribute = "AXEnhancedUserInterface"
func handoffPageLaunchTime(_ running: NSRunningApplication) -> Int64? {
  running.launchDate.map { Int64($0.timeIntervalSince1970 * 1000) }
}
func handoffWithPageAccess(_ request: [String: Any], read: () -> [String: Any]) -> [String: Any] {
  guard request["exposePage"] as? Bool == true else { return read() }
  guard let pid = handoffPid(request), let running = NSRunningApplication(processIdentifier: pid),
    let launchTime = handoffPageLaunchTime(running), request["window"] is [String: Any] else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard handoffResolveWindow(app, request) != nil else { return ["error": "target_gone"] }
  func originalProcess() -> Bool {
    guard let current = NSRunningApplication(processIdentifier: pid), !current.isTerminated else { return false }
    return handoffPageLaunchTime(current) == launchTime
  }
  guard originalProcess() else { return ["error": "target_gone"] }
  if handoffBool(app, handoffPageAttribute) == true { return read() }
  // The host can restore this exact process if the command is retired mid-read.
  FileHandle.standardOutput.write(Data("page_access \(launchTime)\n".utf8))
  guard AXUIElementSetAttributeValue(app, handoffPageAttribute as CFString, kCFBooleanTrue) == .success else { return read() }
  defer { if originalProcess() { AXUIElementSetAttributeValue(app, handoffPageAttribute as CFString, kCFBooleanFalse) } }
  usleep(180000)
  guard originalProcess(), handoffResolveWindow(app, request) != nil else { return ["error": "target_gone"] }
  return read()
}
func handoffRestorePageAccess(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), let running = NSRunningApplication(processIdentifier: pid),
    let launchTime = request["launchTime"] as? Int64,
    handoffPageLaunchTime(running) == launchTime else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.5)
  let restored = handoffBool(app, handoffPageAttribute) != true
    || AXUIElementSetAttributeValue(app, handoffPageAttribute as CFString, kCFBooleanFalse) == .success
  return ["ok": restored]
}
func handoffResolveRef(_ window: AXUIElement, _ ref: String) -> AXUIElement? {
  var element = window
  for part in ref.split(separator: ".") {
    guard let index = Int(part) else { return nil }
    let children = handoffChildren(element)
    guard index >= 0, index < children.count else { return nil }
    element = children[index]
  }
  return element
}
func handoffNode(_ element: AXUIElement, ref: String, depth: Int, inAlert: Bool) -> [String: Any]? {
  guard let role = handoffString(element, kAXRoleAttribute) else { return nil }
  let subrole = handoffString(element, kAXSubroleAttribute)
  let alertGroup = subrole == "AXApplicationAlert" || subrole == "AXApplicationAlertDialog"
  guard handoffInteresting.contains(role) || alertGroup else { return nil }
  let textField = handoffTextRoles.contains(role)
  let secure = textField ? handoffSecureClassification(element) : nil
  var node: [String: Any] = ["ref": ref, "role": role, "depth": depth,
    "fp": handoffFingerprint(element, role: role, subrole: subrole, textField: textField, secure: secure)]
  if let subrole = subrole { node["subrole"] = subrole }
  if let title = handoffString(element, kAXTitleAttribute) { node["title"] = title }
  if let description = handoffString(element, kAXDescriptionAttribute) { node["desc"] = description }
  if let placeholder = handoffString(element, kAXPlaceholderValueAttribute) { node["placeholder"] = placeholder }
  if let help = handoffString(element, kAXHelpAttribute) { node["help"] = help }
  if let identifier = handoffString(element, "AXDOMIdentifier", limit: 64) { node["domId"] = identifier }
  if let titleElement = handoffElement(handoffAttr(element, kAXTitleUIElementAttribute)),
    let text = handoffTitleLabel(titleElement) {
    node["titleElement"] = text
  }
  node["enabled"] = handoffBool(element, kAXEnabledAttribute) ?? true
  if handoffBool(element, kAXFocusedAttribute) == true { node["focused"] = true }
  if handoffBool(element, "AXRequired") == true { node["required"] = true }
  if let frame = handoffFrame(element) { node["frame"] = frame }
  if inAlert || alertGroup { node["alert"] = true }
  switch role {
  case "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXDateTimeArea":
    if secure != false {
      node["secure"] = true
    } else if let raw = handoffAttr(element, kAXValueAttribute), let text = raw as? String {
      node["hasValue"] = !text.isEmpty
    }
  case "AXCheckBox", "AXRadioButton":
    if let raw = handoffAttr(element, kAXValueAttribute), let number = raw as? NSNumber { node["checked"] = number.intValue != 0 }
  case "AXPopUpButton", "AXStaticText", "AXHeading":
    if handoffSecureClassification(element) == false,
      let value = handoffString(element, kAXValueAttribute) { node["value"] = value }
  case "AXWebArea", "AXLink":
    if let url = handoffString(element, kAXURLAttribute, limit: 2048) { node["url"] = url }
  default: break
  }
  if role == "AXPopUpButton" || role == "AXComboBox" {
    let items = handoffMenuItems(element, limit: 200)
    if !items.isEmpty { node["options"] = items }
  }
  if handoffBool(element, kAXExpandedAttribute) == true { node["expanded"] = true }
  return node
}
/** Menu items already exposed under a pop-up (web selects) without opening it. */
func handoffMenuItems(_ element: AXUIElement, limit: Int) -> [String] {
  var result: [String] = []
  var stack: [(AXUIElement, Int)] = handoffChildren(element).map { ($0, 0) }
  while result.count < limit, case let (current, depth)? = stack.popLast() {
    let role = handoffString(current, kAXRoleAttribute)
    if role == "AXMenuItem" || role == "AXListItem" || role == "AXStaticText" && depth > 0 {
      if let title = handoffString(current, kAXTitleAttribute) ?? handoffString(current, kAXValueAttribute)
        ?? handoffString(current, kAXDescriptionAttribute) {
        result.append(title)
        continue
      }
    }
    if depth < 3 { stack.append(contentsOf: handoffChildren(current).reversed().map { ($0, depth + 1) }) }
  }
  return result
}
func handoffSnapshot(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request),
    let running = NSRunningApplication(processIdentifier: pid) else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let resolved = handoffResolveWindow(app, request) else { return ["error": "target_gone"] }
  let (window, index) = resolved
  let frame = handoffFrame(window) ?? []
  var windowInfo: [String: Any] = ["index": index, "title": handoffString(window, kAXTitleAttribute) ?? "",
    "frame": frame, "modal": handoffBool(window, kAXModalAttribute) ?? false]
  let windowId = handoffBoundWindowID(request) ?? handoffUniqueWindowID(pid, app, window, frame, allowOffscreen: true)
  if let windowId { windowInfo["windowId"] = Int(windowId) }
  var nodes: [[String: Any]] = []
  var walked = 0
  var stack: [(AXUIElement, String, Int, Bool)] = handoffChildren(window).enumerated().reversed().map { ($0.element, String($0.offset), 1, false) }
  while case let (element, ref, depth, inAlert)? = stack.popLast() {
    walked += 1
    if walked > handoffMaxWalked || nodes.count >= handoffMaxEmitted { break }
    let node = handoffNode(element, ref: ref, depth: depth, inAlert: inAlert)
    if let node = node { nodes.append(node) }
    let role = node?["role"] as? String
    // Interactive leaves: their children are presentation details or menu items read above.
    if ["AXButton", "AXTextField", "AXTextArea", "AXPopUpButton", "AXComboBox", "AXStaticText", "AXCheckBox", "AXRadioButton", "AXSearchField", "AXMenuItem"].contains(role ?? "") { continue }
    if depth >= handoffMaxDepth { continue }
    let alert = inAlert || node?["alert"] as? Bool == true
    let children = handoffChildren(element)
    for (offset, child) in children.enumerated().reversed() { stack.append((child, "\(ref).\(offset)", depth + 1, alert)) }
  }
  var result: [String: Any] = [
    "pid": Int(pid), "app": running.localizedName ?? "", "bundleId": running.bundleIdentifier ?? "",
    "frontmost": NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
    "window": windowInfo,
    "nodes": nodes, "truncated": walked > handoffMaxWalked || nodes.count >= handoffMaxEmitted,
  ]
  if let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)), handoffSecureClassification(focused) != false {
    result["secureFocused"] = true
  }
  return result
}
/**
 * Whether the agent's next keystrokes would land in a password field: the
 * element at a screen point (top-left origin) of this app, or the app's
 * focused element. Reads roles only, never values.
 */
func handoffSecureTarget(_ request: [String: Any]) -> [String: Any] {
  guard let value = request["pid"] as? Int, let pid = Int32(exactly: value), pid > 0,
    NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.5)
  var element: AXUIElement?
  if let rawPoint = request["point"] {
    guard let point = handoffNumbers(rawPoint, count: 2) else { return ["error": "unavailable"] }
    let x = Float(point[0]), y = Float(point[1])
    guard x.isFinite, y.isFinite, AXUIElementCopyElementAtPosition(app, x, y, &element) == .success
      else { return ["error": "unavailable"] }
  } else {
    element = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute))
  }
  guard let secure = handoffTargetProtection(element, pid: pid) else { return ["error": "unavailable"] }
  return ["secure": secure]
}
func handoffWindowList(_ request: [String: Any]) -> [String: Any] {
  let infos = handoffWindowServerMetadata()
  var pids = Set(infos.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }.compactMap { $0[kCGWindowOwnerPID as String] as? Int32 })
  if request["background"] as? Bool == true {
    if let pid = handoffPid(request) {
      pids = [pid]
    } else {
      for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        pids.insert(app.processIdentifier)
      }
    }
  }
  // A minimized regular app may have AX windows before Window Server publishes a matching frame.
  if let pid = handoffPid(request) { pids.insert(pid) }
  if let name = (request["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !name.isEmpty {
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
      if app.bundleIdentifier?.lowercased() == name || app.localizedName?.lowercased().contains(name) == true {
        pids.insert(app.processIdentifier)
      }
    }
  }
  let frontmost = handoffFrontPid() ?? NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  if frontmost > 0 { pids.insert(frontmost) }
  var apps: [[String: Any]] = []
  for pid in pids {
    guard let running = NSRunningApplication(processIdentifier: pid), running.activationPolicy == .regular else { continue }
    let element = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(element, 0.3)
    var rawWindows: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, kAXWindowsAttribute as CFString, &rawWindows)
    if status == .apiDisabled {
      apps.append(["pid": Int(pid), "app": running.localizedName ?? "", "bundleId": running.bundleIdentifier ?? "",
                   "windows": [], "controlDenied": true])
      continue
    }
    // A busy application must not look like the user closed its last window.
    if status != .success && status != .noValue && handoffPid(request) == pid { return ["error": "unavailable"] }
    let axWindows = (rawWindows as? [AXUIElement]) ?? []
    guard !axWindows.isEmpty else { continue }
    let focused = handoffElement(handoffAttr(element, kAXFocusedWindowAttribute))
    let frames = axWindows.map { handoffFrame($0) ?? [] }
    let ids = handoffWindowIdentities(infos, pid: pid, frames: frames)
    let windows = axWindows.enumerated().map { offset, window -> [String: Any] in
      var entry: [String: Any] = ["index": offset, "title": handoffString(window, kAXTitleAttribute) ?? "",
       "frame": frames[offset], "focused": focused.map { CFEqual($0, window) } ?? false,
       "minimized": handoffBool(window, kAXMinimizedAttribute) ?? false]
      if let id = ids[offset] { entry["windowId"] = Int(id) }
      return entry
    }
    apps.append(["pid": Int(pid), "app": running.localizedName ?? "", "bundleId": running.bundleIdentifier ?? "",
                 "windows": windows])
  }
  return ["frontmost": Int(frontmost), "apps": apps]
}
let handoffSource = CGEventSource(stateID: .privateState)
func handoffKey(_ code: CGKeyCode, flags: CGEventFlags = []) {
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: handoffSource, virtualKey: code, keyDown: down)
    event?.flags = flags
    event?.post(tap: .cghidEventTap)
    usleep(6000)
  }
}
/// Typed keys travel through the window server's queue, while an accessibility press reaches the
/// app at once: give the queue time to drain so a press right after cannot overtake the last keys.
func handoffTypeAndSettle(_ text: String) {
  handoffType(text)
  usleep(useconds_t(min(1_500_000, 300_000 + 10_000 * text.count)))
}
func handoffType(_ text: String) {
  for character in text {
    var units = Array(String(character).utf16)
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: handoffSource, virtualKey: 0, keyDown: down)
      event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
      event?.post(tap: .cghidEventTap)
    }
    usleep(4000)
  }
}
func handoffClick(_ frame: [Double]) {
  guard frame.count == 4, frame[2] > 0, frame[3] > 0 else { return }
  let point = CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + frame[3] / 2)
  for type in [CGEventType.leftMouseDown, .leftMouseUp] {
    let event = CGEvent(mouseEventSource: handoffSource, mouseType: type, mouseCursorPosition: point, mouseButton: .left)
    event?.setIntegerValueField(.mouseEventClickState, value: 1)
    event?.post(tap: .cghidEventTap)
    usleep(20000)
  }
}
func handoffFocused(_ app: AXUIElement, is element: AXUIElement) -> Bool {
  guard let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)) else { return false }
  return CFEqual(focused, element)
}
/// The app that takes typed keys right now, read fresh from accessibility: this short-lived
/// process never runs its event loop, so NSWorkspace's frontmost app goes stale inside it.
func handoffFrontPid() -> Int32? {
  let system = AXUIElementCreateSystemWide()
  for _ in 0..<3 {
    if let focused = handoffElement(handoffAttr(system, kAXFocusedApplicationAttribute)) {
      var pid: pid_t = 0
      if AXUIElementGetPid(focused, &pid) == .success { return pid }
    }
    usleep(20000)
  }
  return nil
}
func handoffWindowTakesKeys(_ pid: Int32, _ app: AXUIElement, _ window: AXUIElement) -> Bool {
  guard handoffFrontPid() == pid,
    let focused = handoffElement(handoffAttr(app, kAXFocusedWindowAttribute)) else { return false }
  return CFEqual(focused, window)
}
func handoffReturnInField(_ pid: Int32, _ app: AXUIElement, _ window: AXUIElement, _ field: AXUIElement) -> Bool {
  handoffSendReturn(windowTakesKeys: handoffWindowTakesKeys(pid, app, window),
                    fieldIsFocused: handoffFocused(app, is: field)) { handoffKey(36) }
}
func handoffWaitFront(_ pid: Int32, _ seconds: Double) -> Bool {
  let deadline = Date().addingTimeInterval(seconds)
  while handoffFrontPid() != pid {
    if Date() >= deadline { return false }
    usleep(40000)
  }
  return true
}
/// Bring the window forward. Reports whether its app now takes keys: typing must never go anywhere else.
@discardableResult
func handoffActivate(_ pid: Int32, _ app: AXUIElement, _ window: AXUIElement) -> Bool {
  if handoffBool(window, kAXMinimizedAttribute) == true {
    AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    let deadline = Date().addingTimeInterval(1.0)
    while handoffBool(window, kAXMinimizedAttribute) == true {
      guard Date() < deadline else { return false }
      usleep(40000)
    }
  }
  let front = handoffFrontPid() == pid
  if !front {
    _ = NSRunningApplication(processIdentifier: pid)?.activate(options: [.activateIgnoringOtherApps])
    AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
  }
  AXUIElementPerformAction(window, kAXRaiseAction as CFString)
  AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
  if front || handoffWaitFront(pid, 0.6) { return true }
  // macOS may refuse to bring another app forward for a background helper. A click on the window's
  // own title bar still does, as the owner's click would; only when that spot is the bare window.
  guard let frame = handoffFrame(window), frame[2] > 60, frame[3] > 30 else { return false }
  let point = CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + 8)
  var hit: AXUIElement?
  guard AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
    let spot = hit, ["AXWindow", "AXStaticText"].contains(handoffString(spot, kAXRoleAttribute) ?? ""),
    let id = handoffUniqueWindowID(pid, app, window, frame), handoffOwnsPoint(pid, point, window: id)
  else { return false }
  handoffClick([point.x - 0.5, point.y - 0.5, 1, 1])
  return handoffWaitFront(pid, 1.0)
}
/// A synthesized click is allowed only where the selected window is on top.
func handoffClickOwned(_ pid: Int32, _ app: AXUIElement, _ window: AXUIElement, _ frame: [Double]) -> Bool {
  guard frame.count == 4, frame[2] > 0, frame[3] > 0, let windowFrame = handoffFrame(window),
    let id = handoffUniqueWindowID(pid, app, window, windowFrame),
    handoffOwnsPoint(pid, CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + frame[3] / 2), window: id) else { return false }
  handoffClick(frame)
  return true
}
func handoffFocus(_ pid: Int32, _ app: AXUIElement, _ window: AXUIElement, _ element: AXUIElement) -> Bool {
  AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
  usleep(80000)
  if handoffFocused(app, is: element) { return true }
  if let frame = handoffFrame(element), handoffClickOwned(pid, app, window, frame) { usleep(120000) }
  return handoffFocused(app, is: element)
}
func handoffAct(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request),
    NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0 else { return ["error": "target_gone"] }
  guard let ref = request["ref"] as? String, ref.count <= 512,
    let element = handoffResolveRef(window, ref), let role = handoffString(element, kAXRoleAttribute),
    let expected = request["fp"] as? String else { return ["error": "stale"] }
  let textField = handoffTextRoles.contains(role)
  let originalSecurity = textField ? handoffSecureClassification(element) : nil
  let subrole = handoffString(element, kAXSubroleAttribute)
  guard handoffFingerprint(element, role: role, subrole: subrole, textField: textField, secure: originalSecurity) == expected
  else { return ["error": "stale"] }
  if handoffBool(element, kAXEnabledAttribute) == false { return ["error": "disabled"] }
  let kind = request["kind"] as? String ?? ""
  let front = handoffActivate(pid, app, window)
  if handoffBool(window, kAXMinimizedAttribute) == true { return ["error": "focus_failed"] }
  switch kind {
  case "press":
    if AXUIElementPerformAction(element, kAXPressAction as CFString) != .success {
      guard let frame = handoffFrame(element), handoffClickOwned(pid, app, window, frame) else { return ["error": "action_failed"] }
    }
    return ["ok": true]
  case "text":
    guard let value = request["value"] as? String, value.utf16.count <= 4096 else { return ["error": "invalid"] }
    guard let secure = originalSecurity, handoffSecureClassification(element) == secure else { return ["error": "focus_failed"] }
    if !secure, AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString) == .success {
      guard handoffSecureClassification(element) == false else { return ["error": "focus_lost"] }
      if (handoffAttr(element, kAXValueAttribute) as? String) == value {
        _ = handoffFocus(pid, app, window, element)
        return ["ok": true, "method": "set"]
      }
    }
    guard front, handoffFocus(pid, app, window, element), handoffSecureClassification(element) == secure,
      handoffWindowTakesKeys(pid, app, window), handoffFocused(app, is: element) else { return ["error": "focus_failed"] }
    handoffKey(0, flags: .maskCommand) // select all
    handoffKey(51) // delete
    guard handoffSecureClassification(element) == secure, handoffWindowTakesKeys(pid, app, window),
      handoffFocused(app, is: element) else { return ["error": "focus_failed"] }
    handoffTypeAndSettle(value)
    guard handoffSecureClassification(element) == secure, handoffWindowTakesKeys(pid, app, window),
      handoffFocused(app, is: element) else { return ["error": "focus_lost"] }
    if secure {
      if let count = handoffAttr(element, kAXNumberOfCharactersAttribute) as? NSNumber {
        return count.intValue == value.count ? ["ok": true, "method": "typed"] : ["error": "verify_failed"]
      }
      return ["ok": true, "method": "typed", "unverified": true]
    }
    return (handoffAttr(element, kAXValueAttribute) as? String) == value
      ? ["ok": true, "method": "typed"] : ["ok": true, "method": "typed", "unverified": true]
  case "key":
    guard let name = request["value"] as? String, let code: CGKeyCode = ["return": 36, "escape": 53, "tab": 48][name]
    else { return ["error": "invalid"] }
    guard front else { return ["error": "focus_failed"] }
    if name == "return" {
      if !handoffFocused(app, is: element), !handoffFocus(pid, app, window, element) { return ["error": "focus_failed"] }
      if textField, originalSecurity == nil || handoffSecureClassification(element) != originalSecurity { return ["error": "focus_failed"] }
      guard handoffReturnInField(pid, app, window, element) else { return ["error": "focus_failed"] }
    } else {
      guard handoffWindowTakesKeys(pid, app, window) else { return ["error": "focus_failed"] }
      handoffKey(code)
    }
    return ["ok": true]
  default:
    return ["error": "invalid"]
  }
}
// ── Screenshot steps: a step the owner answers on a picture of the window ──
let handoffEditableRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
func handoffPid(_ request: [String: Any]) -> Int32? {
  guard let value = request["pid"] as? Int, let pid = Int32(exactly: value), pid > 0 else { return nil }
  return pid
}
func handoffNumbers(_ raw: Any?, count: Int) -> [Double]? {
  guard let values = raw as? [Any], values.count == count else { return nil }
  let numbers = values.compactMap { ($0 as? NSNumber)?.doubleValue }
  return numbers.count == count && numbers.allSatisfy({ $0.isFinite }) ? numbers : nil
}
/** Bring the window to the front so it can be photographed, and report where it is. */
func handoffRaise(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0 else { return ["error": "target_gone"] }
  let activated = handoffActivate(pid, app, window)
  usleep(180000)
  guard handoffBool(window, kAXMinimizedAttribute) != true,
    let frame = handoffFrame(window), frame[2] > 0, frame[3] > 0 else { return ["error": "target_gone"] }
  var result: [String: Any] = ["frame": frame, "activated": activated && handoffWindowTakesKeys(pid, app, window)]
  if let id = handoffUniqueWindowID(pid, app, window, frame) {
    if let bound = handoffBoundWindowID(request), bound != id { return ["error": "target_gone"] }
    result["windowId"] = Int(id)
  }
  return result
}
/** Match by geometry only when accessibility and the window server each identify one window. */
func handoffUniqueWindowID(_ pid: Int32, _ app: AXUIElement, _ window: AXUIElement, _ frame: [Double], allowOffscreen: Bool = false) -> CGWindowID? {
  let matches = handoffWindows(app).filter { handoffSameFrame(handoffFrame($0), frame) }
  guard matches.count == 1, CFEqual(matches[0], window),
    let infos = CGWindowListCopyWindowInfo([allowOffscreen ? .optionAll : .optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
  return handoffWindowIDMatching(infos, pid: pid, frame: frame)
}
/** The window-server id of the app's window at this frame, without bringing it forward (watching a code). */
func handoffWindowIDFor(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil,
    request["window"] is [String: Any], let frame = handoffNumbers(request["frame"], count: 4) else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0,
    let id = handoffUniqueWindowID(pid, app, window, frame) else { return ["error": "target_gone"] }
  if let bound = handoffBoundWindowID(request), bound != id { return ["error": "target_gone"] }
  return ["windowId": Int(id)]
}
/** Whether the app's focused element takes typing, and whether it is a password field. Roles only. */
func handoffFocusedField(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.5)
  guard let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)) else { return ["editable": false, "secure": false] }
  guard let secure = handoffSecureClassification(focused) else { return ["error": "focus_failed"] }
  let editable = secure || handoffEditableRoles.contains(handoffString(focused, kAXRoleAttribute) ?? "")
  return ["editable": editable, "secure": secure]
}
/** A click at this point reaches the selected on-screen window. */
func handoffOwnsPoint(_ pid: Int32, _ point: CGPoint, window: CGWindowID) -> Bool {
  guard let infos = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return false }
  return handoffTopWindowMatches(infos, pid: pid, window: window, point: point)
}
/**
 * Owner input on a screenshot step. The window must still be where it was
 * photographed; a tap must land inside it and on top; typing goes to the
 * focused field only, and a password goes only into a password field.
 */
func handoffPointer(_ request: [String: Any]) -> [String: Any] {
  guard let pid = handoffPid(request), NSRunningApplication(processIdentifier: pid) != nil else { return ["error": "target_gone"] }
  let app = AXUIElementCreateApplication(pid)
  handoffPrepare(app)
  guard let window = handoffResolveWindow(app, request)?.0 else { return ["error": "target_gone"] }
  guard let expected = handoffNumbers(request["windowFrame"], count: 4) else { return ["error": "invalid"] }
  let front = handoffActivate(pid, app, window)
  usleep(120000)
  guard handoffSameFrame(handoffFrame(window), expected) else { return ["error": "moved"] }
  switch request["kind"] as? String {
  case "tap":
    guard let point = handoffNumbers(request["point"], count: 2), let area = handoffNumbers(request["area"], count: 4),
      CGRect(x: area[0], y: area[1], width: area[2], height: area[3]).contains(CGPoint(x: point[0], y: point[1]))
    else { return ["error": "invalid"] }
    let target = CGPoint(x: point[0], y: point[1])
    guard let windowId = handoffUniqueWindowID(pid, app, window, expected),
      handoffBoundWindowID(request).map({ $0 == windowId }) != false,
      handoffOwnsPoint(pid, target, window: windowId) else { return ["error": "covered"] }
    handoffClick([target.x - 0.5, target.y - 0.5, 1, 1])
    return ["ok": true]
  case "type":
    guard let value = request["value"] as? String, value.utf16.count <= 4096 else { return ["error": "invalid"] }
    guard let focused = handoffElement(handoffAttr(app, kAXFocusedUIElementAttribute)) else { return ["error": "focus_failed"] }
    guard let secure = handoffSecureClassification(focused) else { return ["error": "focus_failed"] }
    let wantsSecure = request["secure"] as? Bool ?? false
    guard secure || handoffEditableRoles.contains(handoffString(focused, kAXRoleAttribute) ?? "") else { return ["error": "focus_failed"] }
    // A password typed for a password field never lands in a visible one, and the reverse.
    guard secure == wantsSecure, handoffSecureClassification(focused) == secure else { return ["error": "moved"] }
    guard front, handoffWindowTakesKeys(pid, app, window), handoffFocused(app, is: focused) else { return ["error": "focus_failed"] }
    handoffTypeAndSettle(value)
    if request["submit"] as? Bool == true {
      guard handoffSecureClassification(focused) == secure, handoffReturnInField(pid, app, window, focused) else { return ["error": "focus_lost"] }
    }
    return ["ok": true]
  default:
    return ["error": "invalid"]
  }
}
func handoffRespond(_ value: [String: Any]) -> Never {
  guard let data = try? JSONSerialization.data(withJSONObject: value), let json = String(data: data, encoding: .utf8) else { exit(2) }
  print(json); fflush(stdout); exit(0)
}

/// 代输入 scan-to-sign-in: the QR codes in one photographed window, with what
/// each says and where it sits (fractions of the picture, top-left origin).
/// The picture arrives in memory and is never written anywhere.
func handoffDetectQr(_ data: Data) -> [[String: Any]] {
  guard let source = CGImageSourceCreateWithData(data as CFData, nil),
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return [] }
  let request = VNDetectBarcodesRequest()
  request.symbologies = [.qr]
  guard (try? VNImageRequestHandler(cgImage: image, options: [:]).perform([request])) != nil else { return [] }
  var found: [[String: Any]] = []
  var seen = Set<String>()
  // Older Vision SDKs expose the untyped observation array here.
  let observations: [VNObservation] = request.results ?? []
  for case let code as VNBarcodeObservation in observations {
    guard let text = code.payloadStringValue, !text.isEmpty, text.utf16.count <= 2048, seen.insert(text).inserted else { continue }
    let box = code.boundingBox
    found.append(["text": text, "box": [Double(box.minX), Double(1 - box.maxY), Double(box.width), Double(box.height)]])
    if found.count >= 8 { break }
  }
  return found
}

#if !DESKTOP_INPUT_TEST
if inputArguments == ["--handoff-qr"] {
  // One photographed window (JPEG) on stdin: its byte length on a line, then the bytes. Main keeps
  // stdin open (closing it would fail the caller check), so the length marks the end. The reply says
  // only what QR codes it shows.
  let limit = 24 << 20
  var header: [UInt8] = []
  while header.count <= 12 {
    var byte: UInt8 = 0
    guard read(STDIN_FILENO, &byte, 1) == 1 else { break }
    if byte == 10 { break }
    header.append(byte)
  }
  guard let length = Int(String(decoding: header, as: UTF8.self)), length > 0, length <= limit else {
    handoffRespond(["error": "invalid"])
  }
  var data = Data()
  var chunk = [UInt8](repeating: 0, count: 65536)
  while data.count < length {
    let count = read(STDIN_FILENO, &chunk, min(chunk.count, length - data.count))
    if count <= 0 { break }
    data.append(chunk, count: count)
  }
  guard data.count == length, inputCaller.code() != nil else { handoffRespond(["error": "unavailable"]) }
  guard unlockedSession() else { handoffRespond(["error": "locked"]) }
  handoffRespond(["codes": handoffDetectQr(data)])
}
if inputArguments == ["--request-permission"] {
  let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
  print(AXIsProcessTrustedWithOptions(options) ? "ready" : "permission"); exit(0)
}
guard AXIsProcessTrusted() else { print("permission"); fflush(stdout); exit(2) }
if inputArguments == ["--handoff"] {
  // A single bounded request; values stay on stdin and are never echoed.
  var bytes: [UInt8] = []
  while bytes.count <= 65536 {
    var byte: UInt8 = 0
    guard read(STDIN_FILENO, &byte, 1) == 1 else { break }
    if byte == 10 { break }
    bytes.append(byte)
  }
  let request = bytes.count <= 65536 ? (try? JSONSerialization.jsonObject(with: Data(bytes)) as? [String: Any]) : nil
  bytes.withUnsafeMutableBufferPointer { buffer in for i in buffer.indices { buffer[i] = 0 } }
  guard let request, inputCaller.code() != nil else { handoffRespond(["error": "unavailable"]) }
  if request["op"] as? String == "restorePageAccess", AXIsProcessTrusted() { handoffRespond(handoffRestorePageAccess(request)) }
  guard unlockedSession() else { handoffRespond(["error": "locked"]) }
  guard AXIsProcessTrusted() else { handoffRespond(["error": "permission"]) }
  switch request["op"] as? String {
  case "windows": handoffRespond(handoffWindowList(request))
  case "snapshot": handoffRespond(handoffWithPageAccess(request) { handoffSnapshot(request) })
  case "act": handoffRespond(handoffWithPageAccess(request) { handoffAct(request) })
  case "secure": handoffRespond(handoffSecureTarget(request))
  case "raise": handoffRespond(handoffRaise(request))
  case "windowid": handoffRespond(handoffWindowIDFor(request))
  case "focused": handoffRespond(handoffFocusedField(request))
  case "pointer": handoffRespond(handoffPointer(request))
  default: handoffRespond(["error": "invalid"])
  }
}
if inputArguments == ["--privacy-input"] {
  var heartbeat = Date()
  var previousApp: NSRunningApplication?
  let events: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp,
    .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .mouseMoved,
    .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
  let mask = events.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  // Context remains alive on this run loop until process exit; callbacks never
  // wait on stdin, Main or network and never print event contents.
  let context = UnsafeMutablePointer<PrivacyInputGate>.allocate(capacity: 1)
  context.initialize(to: PrivacyInputGate())
  guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
    options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, info in
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        print("error"); fflush(stdout); exit(2)
      }
      let state = info!.assumingMemoryBound(to: PrivacyInputGate.self)
      let physical = event.getIntegerValueField(.eventSourceUnixProcessID) == 0
        && event.getIntegerValueField(.eventSourceStateID) == Int64(CGEventSourceStateID.hidSystemState.rawValue)
      let key = type == .keyDown || type == .keyUp
      let mouseDown = [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(type)
      let mouseUp = [.leftMouseUp, .rightMouseUp, .otherMouseUp].contains(type)
      let press: Int64? = key ? event.getIntegerValueField(.keyboardEventKeycode)
        : (mouseDown || mouseUp ? 100000 + event.getIntegerValueField(.mouseEventButtonNumber) : nil)
      let (consume, notify) = state.pointee.consume(physical: physical, press: press,
        down: type == .keyDown || mouseDown, trigger: type == .keyDown || mouseDown || type == .flagsChanged, scroll: type == .scrollWheel)
      if notify { print("local-input"); fflush(stdout) }
      return consume ? nil : Unmanaged.passUnretained(event)
    }, userInfo: context), let runSource = CFMachPortCreateRunLoopSource(nil, tap, 0) else {
      print("error"); fflush(stdout); exit(2)
    }
  CFRunLoopAddSource(CFRunLoopGetMain(), runSource, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
  print("ready"); fflush(stdout)
  DispatchQueue.global().async {
    while let command = readLine() {
      guard command.utf8.count <= 16 else { exit(2) }
      DispatchQueue.main.async {
        heartbeat = Date()
        switch command {
        case "ping": break
        case "confirm":
          previousApp = NSWorkspace.shared.frontmostApplication
          context.pointee.phase = 2; print("confirmed"); fflush(stdout)
        case "resume":
          _ = previousApp?.activate(options: [.activateIgnoringOtherApps])
          previousApp = nil
          context.pointee.phase = 0; print("ready"); fflush(stdout)
        default: exit(2)
        }
      }
    }
    exit(0) // Process exit removes the tap, even if Main died with a dialog up.
  }
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now() + 1, repeating: 1)
  timer.setEventHandler {
    if Date().timeIntervalSince(heartbeat) > 5 || inputCaller.code() == nil || !AXIsProcessTrusted() || !unlockedSession() { exit(2) }
  }
  timer.resume()
  CFRunLoopRun()
  exit(0)
}
if inputArguments == ["--away-guard"] {
  let away = AwayGuard(lockSession: { lockOwnedSession(requireCaller: false) })
  signal(SIGPIPE, SIG_IGN)
  var terminations: [DispatchSourceSignal] = []
  for number in [SIGTERM, SIGHUP, SIGINT] {
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { away.finish(lock: true, reason: "terminated") }
    source.resume()
    terminations.append(source)
  }
  let events: [CGEventType] = [.keyDown, .keyUp, .flagsChanged, .leftMouseDown, .leftMouseUp,
    .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp, .mouseMoved,
    .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
  let mask = events.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
    | (CGEventMask(1) << 14) // NSSystemDefined media/brightness keys
  guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
    options: .defaultTap, eventsOfInterest: mask, callback: { _, type, event, info in
      let away = Unmanaged<AwayGuard>.fromOpaque(info!).takeUnretainedValue()
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if away.ended { return Unmanaged.passUnretained(event) }
        if let tap = away.tap {
          CGEvent.tapEnable(tap: tap, enable: true)
          if CGEvent.tapIsEnabled(tap: tap) { return Unmanaged.passUnretained(event) }
        }
        away.finish(lock: true, reason: "tap-disabled")
        return Unmanaged.passUnretained(event)
      }
      let physical = event.getIntegerValueField(.eventSourceUnixProcessID) == 0
        && event.getIntegerValueField(.eventSourceStateID) == Int64(CGEventSourceStateID.hidSystemState.rawValue)
      if !physical { return Unmanaged.passUnretained(event) }
      if type.rawValue == 14 {
        if let nsEvent = NSEvent(cgEvent: event), nsEvent.subtype.rawValue == 8 {
          let keyState = (nsEvent.data1 & 0xFF00) >> 8
          if keyState == 0x0A {
            away.finish(lock: true, reason: "key")
          }
          return nil
        }
        return Unmanaged.passUnretained(event)
      }
      let scroll = Double(abs(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis1))
        + abs(event.getIntegerValueField(.scrollWheelEventPointDeltaAxis2)))
      let now = ProcessInfo.processInfo.systemUptime
      if AwayPointerNotice.isMove(type) && away.pointer.due(now) { print("pointer"); fflush(stdout) }
      if away.gate.isPresence(type, flags: event.flags, scroll: scroll, now: now) {
        let reason = type == .scrollWheel ? "scroll" : type == .flagsChanged ? "modifier"
          : type == .keyDown ? "key" : "click"
        away.finish(lock: true, reason: reason)
      }
      return nil
    }, userInfo: Unmanaged.passUnretained(away).toOpaque()), let runSource = CFMachPortCreateRunLoopSource(nil, tap, 0) else {
      print("error"); fflush(stdout); exit(2)
    }
  away.tap = tap
  CFRunLoopAddSource(CFRunLoopGetMain(), runSource, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
  print("ready"); fflush(stdout)
  DispatchQueue.global().async {
    while let command = readLine() {
      DispatchQueue.main.async {
        switch command {
        case "ping": break
        case "release": away.finish(lock: false, reason: "")
        case "lock": away.finish(lock: true, reason: "requested")
        default: away.finish(lock: true, reason: "command")
        }
      }
    }
    DispatchQueue.main.async { away.finish(lock: true, reason: "main-closed") }
  }
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now() + 1, repeating: 1)
  timer.setEventHandler {
    if inputCaller.code() == nil { away.finish(lock: true, reason: "main-gone") }
  }
  timer.resume()
  CFRunLoopRun()
  exit(0)
}

let source = CGEventSource(stateID: .privateState)
let keyMetadataSource = CGEventSource(stateID: .privateState)
var keys = Set<CGKeyCode>()
var remoteModifiers = RemoteKeyboardModifiers()
var buttons = Set<Int>()
var location = CGPoint.zero
var lastSeen = Date()
var lastClickAt = Date.distantPast
var lastClickLocation = CGPoint.zero
var lastClickButton = -1
var clickCount: Int64 = 0
let lock = NSLock()
let keyCodes: [String: CGKeyCode] = [
  "KeyA":0,"KeyS":1,"KeyD":2,"KeyF":3,"KeyH":4,"KeyG":5,"KeyZ":6,"KeyX":7,"KeyC":8,"KeyV":9,
  "KeyB":11,"KeyQ":12,"KeyW":13,"KeyE":14,"KeyR":15,"KeyY":16,"KeyT":17,
  "Digit1":18,"Digit2":19,"Digit3":20,"Digit4":21,"Digit6":22,"Digit5":23,"Equal":24,"Digit9":25,
  "Digit7":26,"Minus":27,"Digit8":28,"Digit0":29,"BracketRight":30,"KeyO":31,"KeyU":32,
  "BracketLeft":33,"KeyI":34,"KeyP":35,"Enter":36,"KeyL":37,"KeyJ":38,"Quote":39,"KeyK":40,
  "Semicolon":41,"Backslash":42,"Comma":43,"Slash":44,"KeyN":45,"KeyM":46,"Period":47,
  "Tab":48,"Space":49,"Backquote":50,"Backspace":51,"Escape":53,"MetaLeft":55,"ShiftLeft":56,
  "MetaRight":54,"CapsLock":57,"ShiftRight":60,"AltRight":61,"ControlRight":62,
  "AltLeft":58,"ControlLeft":59,"F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,
  "F8":100,"F9":101,"F10":109,"F11":103,"F12":111,"Insert":114,"Home":115,"PageUp":116,
  "Delete":117,"End":119,"PageDown":121,"ArrowLeft":123,"ArrowRight":124,"ArrowDown":125,"ArrowUp":126
]

func flags() -> CGEventFlags {
  remoteModifiers.flags(keys)
}

func key(_ code: CGKeyCode, _ down: Bool) {
  if down { keys.insert(code) } else { keys.remove(code) }
  let pressed: Bool
  if code == 57 {
    guard let active = remoteModifiers.updateCapsLock(down) else { return }
    pressed = active
  } else { pressed = down }
  postKey(code, pressed)
}

func postKey(_ code: CGKeyCode, _ pressed: Bool) {
  guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: pressed) else { return }
  let nativeFlags = CGEvent(keyboardEventSource: keyMetadataSource, virtualKey: code, keyDown: pressed)?.flags ?? []
  event.flags = remoteModifiers.flags(keys, metadata: nativeFlags)
  event.post(tap: .cghidEventTap)
  usleep(8_000)
}

func mouse(_ button: Int, _ down: Bool) {
  let nativeButton: CGMouseButton = button == 2 ? .right : button == 1 ? .center : .left
  let type: CGEventType = button == 2 ? (down ? .rightMouseDown : .rightMouseUp)
    : button == 1 ? (down ? .otherMouseDown : .otherMouseUp)
    : (down ? .leftMouseDown : .leftMouseUp)
  if down { buttons.insert(button) } else { buttons.remove(button) }
  if down {
    let nearby = hypot(location.x - lastClickLocation.x, location.y - lastClickLocation.y) < 5
    clickCount = button == lastClickButton && nearby && Date().timeIntervalSince(lastClickAt) < 0.5
      ? min(3, clickCount + 1) : 1
    lastClickAt = Date(); lastClickLocation = location; lastClickButton = button
  }
  let event = CGEvent(mouseEventSource: source, mouseType: type,
    mouseCursorPosition: location, mouseButton: nativeButton)
  event?.setIntegerValueField(.mouseEventClickState, value: clickCount)
  event?.flags = flags()
  event?.post(tap: .cghidEventTap)
}

func releaseAll() {
  for button in Array(buttons) { mouse(button, false) }
  for code in Array(keys) { key(code, false) }
}

struct HandoffConfine { let window: CGWindowID; let pid: Int32 }
var confine: HandoffConfine?
func confineFrame(_ c: HandoffConfine) -> CGRect? {
  guard let infos = CGWindowListCopyWindowInfo([.optionIncludingWindow], c.window) as? [[String: Any]],
    let info = infos.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == c.window }),
    (info[kCGWindowOwnerPID as String] as? Int32) == c.pid,
    info[kCGWindowIsOnscreen as String] as? Bool ?? false,
    let raw = info[kCGWindowBounds as String] as? NSDictionary,
    let bounds = CGRect(dictionaryRepresentation: raw), bounds.width >= 1, bounds.height >= 1 else { return nil }
  return bounds
}
/** The app taking keyboard input right now, read live (a CLI tool's NSWorkspace can lag). */
func confineFocusedPid() -> Int32? {
  let system = AXUIElementCreateSystemWide()
  AXUIElementSetMessagingTimeout(system, 0.3)
  guard let app = handoffElement(handoffAttr(system, kAXFocusedApplicationAttribute)) else { return nil }
  var pid: Int32 = 0
  return AXUIElementGetPid(app, &pid) == .success ? pid : nil
}
/**
 * Keys go to the focused window of the focused app. Only the confined window
 * itself may take them: another window of the same app (another browser
 * window) is refused, whatever the live view shows.
 */
func confineFocusedWindow(_ c: HandoffConfine) -> Bool {
  guard confineFocusedPid() == c.pid else { return false }
  let app = AXUIElementCreateApplication(c.pid)
  AXUIElementSetMessagingTimeout(app, 0.3)
  guard let window = handoffElement(handoffAttr(app, kAXFocusedWindowAttribute)),
    let frame = handoffFrame(window), handoffUniqueWindowID(c.pid, app, window, frame) == c.window,
    confineFocusedPid() == c.pid,
    let current = handoffElement(handoffAttr(app, kAXFocusedWindowAttribute)), CFEqual(current, window) else { return false }
  return true
}
let confineSystemKeys: Set<String> = ["Tab", "Space", "Backquote", "Escape", "ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"]
func confined(_ event: [String: Any], _ c: HandoffConfine) -> [String: Any]? {
  switch event["kind"] as? String {
  case "move", "button":
    var releasing = false
    if event["kind"] as? String == "button" {
      guard let button = event["button"] as? Int, (0...2).contains(button), let down = event["down"] as? Bool else { return nil }
      guard down || buttons.contains(button) else { return nil }
      releasing = !down
    }
    if let frame = confineFrame(c), let x = event["x"] as? Double, let y = event["y"] as? Double, x.isFinite, y.isFinite {
      let point = CGPoint(x: frame.minX + min(max(x, 0), 1) * (frame.width - 1),
                          y: frame.minY + min(max(y, 0), 1) * (frame.height - 1))
      if handoffOwnsPoint(c.pid, point, window: c.window) {
        return event.merging(["x": Double(point.x), "y": Double(point.y)]) { $1 }
      }
    }
    // Let go of a held button at the last accepted position if the view is gone or covered.
    return releasing ? event.merging(["x": Double(location.x), "y": Double(location.y)]) { $1 } : nil
  case "key":
    guard let code = event["code"] as? String, let native = keyCodes[code], let down = event["down"] as? Bool else { return nil }
    if !down { return keys.contains(native) ? event : nil }
    if code.hasPrefix("F"), code.count <= 3, Int(code.dropFirst()) != nil { return nil }
    if native == 57 { return nil }
    let command = flags().contains(.maskCommand), control = flags().contains(.maskControl)
    if (command || control) && confineSystemKeys.contains(code) || command && control { return nil }
    return confineFocusedWindow(c) ? event : nil
  case "text":
    return confineFocusedWindow(c) ? event : nil
  case "scroll":
    guard let frame = confineFrame(c), frame.contains(location), handoffOwnsPoint(c.pid, location, window: c.window) else { return nil }
    return event
  default:
    return nil
  }
}

func apply(_ event: [String: Any], textBudget: inout Int) {
  if let c = confine, event["kind"] as? String != "release" {
    guard let allowed = confined(event, c) else { return }
    applyEvent(allowed, textBudget: &textBudget)
  } else { applyEvent(event, textBudget: &textBudget) }
}

func forwardScreenSharingText(_ text: String, target: pid_t, budget: inout Int) {
  guard let layout = RemoteTextSequence.currentLayout(),
    let actions = RemoteTextSequence.plan(text, layout: layout, held: keys,
      capsLock: remoteModifiers.capsLock, budget: &budget) else { releaseAll(); exit(2) }
  let delivered = RemoteTextSequence.deliver(actions, current: {
    // Main waits for "ok" before its next batch. During a long send, readable
    // input therefore signals release or retirement of the original lease.
    var descriptor = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    guard poll(&descriptor, 1, 0) == 0, inputCaller.code() != nil, unlockedSession(), AXIsProcessTrusted() else { return false }
    if let window = confine { return window.pid == target && confineFocusedWindow(window) }
    return confineFocusedPid() == target
  }, send: { action in
    switch action {
    case let .key(code, down): key(code, down)
    case let .caps(active):
      remoteModifiers.setTextCapsLock(active)
      postKey(57, active)
    }
  })
  if !delivered { releaseAll(); exit(77) }
}

func applyEvent(_ event: [String: Any], textBudget: inout Int) {
  guard let kind = event["kind"] as? String else { return }
  if kind == "release" { releaseAll(); return }
  if kind == "move" || kind == "button" {
    guard let x = event["x"] as? Double, let y = event["y"] as? Double,
      x.isFinite, y.isFinite else { return }
    location = CGPoint(x: x, y: y)
    if kind == "button", let button = event["button"] as? Int,
      (0...2).contains(button), let down = event["down"] as? Bool {
      mouse(button, down)
    } else {
      let button = buttons.contains(0) ? 0 : buttons.contains(2) ? 2 : buttons.contains(1) ? 1 : -1
      let type: CGEventType = button == 0 ? .leftMouseDragged : button == 2 ? .rightMouseDragged
        : button == 1 ? .otherMouseDragged : .mouseMoved
      let nativeButton: CGMouseButton = button == 2 ? .right : button == 1 ? .center : .left
      let move = CGEvent(mouseEventSource: source, mouseType: type,
        mouseCursorPosition: location, mouseButton: nativeButton)
      move?.flags = flags(); move?.post(tap: .cghidEventTap)
    }
  } else if kind == "key", let code = event["code"] as? String,
    let native = keyCodes[code], let down = event["down"] as? Bool {
    key(native, down)
  } else if kind == "scroll", let dy = event["dy"] as? Double,
    let dx = event["dx"] as? Double, dx.isFinite, dy.isFinite {
    CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
      wheel1: -Int32(dy), wheel2: -Int32(dx), wheel3: 0)?.post(tap: .cghidEventTap)
  } else if kind == "text", let text = event["text"] as? String {
    if let pid = confine?.pid ?? confineFocusedPid(),
      NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == "com.apple.ScreenSharing" {
      forwardScreenSharingText(text, target: pid, budget: &textBudget)
      return
    }
    for character in text.prefix(4_096) {
      guard unlockedSession() else { releaseAll(); exit(77) }
      if let window = confine, !confineFocusedWindow(window) { releaseAll(); exit(77) }
      var units = Array(String(character).utf16)
      for down in [true, false] {
        let unicode = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
        unicode?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
        unicode?.post(tap: .cghidEventTap)
      }
    }
  }
}

confine = windowScope
print("ready"); fflush(stdout)
let watchdog = DispatchSource.makeTimerSource(queue: .global())
watchdog.schedule(deadline: .now() + 1, repeating: 1)
watchdog.setEventHandler {
  lock.lock(); defer { lock.unlock() }
  guard inputCaller.code() != nil, AXIsProcessTrusted(), unlockedSession() else {
    releaseAll(); print("error"); fflush(stdout); exit(2)
  }
  if Date().timeIntervalSince(lastSeen) > 5 { releaseAll() }
}
watchdog.resume()
signal(SIGTERM, SIG_IGN)
let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
termination.setEventHandler { lock.lock(); releaseAll(); lock.unlock(); exit(0) }
termination.resume()

while let line = readLine() {
  guard inputCaller.code() != nil, unlockedSession() else {
    lock.lock(); releaseAll(); lock.unlock(); exit(77)
  }
  guard line.utf8.count <= 32_768, let data = line.data(using: .utf8),
    let events = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]],
    events.count <= 64 else { break }
  lock.lock(); lastSeen = Date()
  var textBudget = 500
  for event in events {
    guard unlockedSession() else { releaseAll(); exit(77) }
    apply(event, textBudget: &textBudget)
  }
  lock.unlock()
  print("ok"); fflush(stdout)
}
lock.lock(); releaseAll(); lock.unlock()
#endif
