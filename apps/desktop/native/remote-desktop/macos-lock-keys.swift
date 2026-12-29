import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Darwin
import Foundation

// Kept separate from the physical console button below. A repeated key down
// or the release at the end of a control lease must not toggle Caps Lock.
struct RemoteKeyboardModifiers {
  private(set) var capsLock = false
  private var capsPressed = false

  mutating func updateCapsLock(_ down: Bool) -> Bool? {
    defer { capsPressed = down }
    guard down, !capsPressed else { return nil }
    capsLock.toggle()
    return capsLock
  }

  // Temporary forwarding changes the latch only, never the physical down edge.
  mutating func setTextCapsLock(_ active: Bool) { capsLock = active }

  // CGEvent consumers can distinguish the side via the device-dependent bits.
  private static let modifiers: [(CGKeyCode, CGEventFlags, UInt64)] = [
    (55, .maskCommand, 0x08), (54, .maskCommand, 0x10),
    (56, .maskShift, 0x02), (60, .maskShift, 0x04),
    (58, .maskAlternate, 0x20), (61, .maskAlternate, 0x40),
    (59, .maskControl, 0x01), (62, .maskControl, 0x2000)
  ]
  static let modifierKeys = Set(modifiers.map { $0.0 })

  func flags(_ keys: Set<CGKeyCode>, metadata: CGEventFlags = []) -> CGEventFlags {
    var raw = metadata.rawValue & ~CGEventFlags.maskAlphaShift.rawValue
    for (_, mask, side) in Self.modifiers {
      raw &= ~(mask.rawValue | side)
    }
    for (code, mask, side) in Self.modifiers where keys.contains(code) {
      raw |= mask.rawValue | side
    }
    if capsLock { raw |= CGEventFlags.maskAlphaShift.rawValue }
    return CGEventFlags(rawValue: raw)
  }
}

// Screen Sharing forwards hardware keys and ignores Unicode event payloads.
// Resolve the entire string before releasing any held key. Translating one
// character at a time during delivery could leave a partial command behind.
enum RemoteTextSequence {
  struct Stroke {
    let key: CGKeyCode
    let modifiers: Set<CGKeyCode>
  }
  enum Action: Equatable {
    case key(CGKeyCode, Bool)
    case caps(Bool)
  }

  static func currentLayout() -> [Character: Stroke]? {
    CFRunLoopRunInMode(.defaultMode, 0, false)
    guard let input = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
      let raw = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData) else { return nil }
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    let keyboardType = UInt32(LMGetKbdType())
    var strokes: [Character: Stroke] = [
      "\t": Stroke(key: 48, modifiers: []), "\n": Stroke(key: 36, modifiers: []),
      "\r": Stroke(key: 36, modifiers: []), "\r\n": Stroke(key: 36, modifiers: [])
    ]
    let combinations: [(Int, Set<CGKeyCode>)] = [
      (0, []), (shiftKey, [56]), (optionKey, [58]), (shiftKey | optionKey, [56, 58])
    ]
    data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
      guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
      for (flags, modifiers) in combinations {
        for code in CGKeyCode(0)...50 where code != 36 && code != 48 {
          var state: UInt32 = 0
          var length = 0
          var buffer = [UniChar](repeating: 0, count: 8)
          let result = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), UInt32(flags >> 8),
            keyboardType, 0, &state, 8, &length, &buffer)
          guard result == noErr, state == 0, length > 0 else { continue }
          let value = String(decoding: buffer.prefix(length), as: UTF16.self)
          guard value.count == 1, let character = value.first, strokes[character] == nil,
            value.rangeOfCharacter(from: .controlCharacters) == nil else { continue }
          strokes[character] = Stroke(key: code, modifiers: modifiers)
        }
      }
    }
    return strokes
  }

  static func plan(_ text: String, layout: [Character: Stroke], held: Set<CGKeyCode>,
                   capsLock: Bool, budget: inout Int) -> [Action]? {
    guard !text.isEmpty, text.count <= budget / 2 else { return nil }
    let modifiers = held.intersection(RemoteKeyboardModifiers.modifierKeys).sorted()
    var actions = modifiers.map { Action.key($0, false) }
    if capsLock { actions.append(.caps(false)) }
    var latched = Set<CGKeyCode>()
    for character in text {
      guard let stroke = layout[character], !held.contains(stroke.key) else { return nil }
      for key in latched.subtracting(stroke.modifiers).sorted() { actions.append(.key(key, false)) }
      for key in stroke.modifiers.subtracting(latched).sorted() { actions.append(.key(key, true)) }
      latched = stroke.modifiers
      actions.append(.key(stroke.key, true))
      actions.append(.key(stroke.key, false))
    }
    for key in latched.sorted() { actions.append(.key(key, false)) }
    if capsLock { actions.append(.caps(true)) }
    actions += modifiers.map { Action.key($0, true) }
    guard actions.count <= budget else { return nil }
    budget -= actions.count
    return actions
  }

  static func deliver(_ actions: [Action], current: () -> Bool, send: (Action) -> Void) -> Bool {
    for action in actions {
      guard current() else { return false }
      send(action)
    }
    return true
  }
}

// No keyboard events, key codes, or biometric data are requested. Only the
// physical lock button's system-defined notification is eligible for handoff.
struct ConsoleLockButton {
  private var lastTap = -Double.infinity
  private var sequence: UInt64 = 0
  private var pendingAt: Double?
  var pending: Bool { pendingAt != nil }

  static func accepts(type: UInt32, subtype: Int16, physical: Bool, unlocked: Bool) -> Bool {
    type == 14 && subtype == 16 && physical && unlocked
  }

  mutating func begin(at now: Double) -> UInt64? {
    defer { lastTap = now }
    guard !pending, now - lastTap > 0.8 else { return nil }
    sequence += 1
    pendingAt = now
    return sequence
  }

  func expired(at now: Double) -> Bool {
    guard let started = pendingAt else { return false }
    return now - started >= 2
  }

  mutating func acknowledge(_ id: UInt64, at now: Double) {
    if sequence == id && !expired(at: now) { pendingAt = nil }
  }
}

private final class LockButtonMonitor {
  var gate = ConsoleLockButton()
  var tap: CFMachPort?
  var heartbeat = ProcessInfo.processInfo.systemUptime
  let unlocked: () -> Bool
  let fallback: () -> Void
  private var stopped = false

  init(unlocked: @escaping () -> Bool, fallback: @escaping () -> Void) {
    self.unlocked = unlocked
    self.fallback = fallback
  }

  func finish() {
    guard !stopped else { return }
    stopped = true
    if let tap = tap { CGEvent.tapEnable(tap: tap, enable: false) }
    if gate.pending {
      print("fallback-lock"); fflush(stdout)
      fallback()
    }
    exit(0)
  }

  func handle(_ type: CGEventType, _ event: CGEvent) -> Unmanaged<CGEvent>? {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      if let tap = tap {
        CGEvent.tapEnable(tap: tap, enable: true)
        if CGEvent.tapIsEnabled(tap: tap) { return Unmanaged.passUnretained(event) }
      }
      finish()
      return Unmanaged.passUnretained(event)
    }
    let physical = event.getIntegerValueField(.eventSourceUnixProcessID) == 0 &&
      event.getIntegerValueField(.eventSourceStateID) == Int64(CGEventSourceStateID.hidSystemState.rawValue)
    guard type.rawValue == 14, let native = NSEvent(cgEvent: event),
      ConsoleLockButton.accepts(type: type.rawValue, subtype: native.subtype.rawValue,
        physical: physical, unlocked: unlocked()) else { return Unmanaged.passUnretained(event) }
    if let id = gate.begin(at: ProcessInfo.processInfo.systemUptime) {
      print("press \(id)"); fflush(stdout)
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
        if self.gate.expired(at: ProcessInfo.processInfo.systemUptime) { self.finish() }
      }
    }
    return nil
  }
}

func monitorConsoleLockButton(callerAlive: @escaping () -> Bool,
                              unlocked: @escaping () -> Bool, fallback: @escaping () -> Void) -> Never {
  guard AXIsProcessTrusted(), callerAlive(), unlocked() else { exit(2) }
  signal(SIGPIPE, SIG_IGN)
  let monitor = LockButtonMonitor(unlocked: unlocked, fallback: fallback)
  var signals: [DispatchSourceSignal] = []
  for number in [SIGINT, SIGHUP, SIGTERM] {
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { monitor.finish() }
    source.resume()
    signals.append(source)
  }
  guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
    options: .defaultTap, eventsOfInterest: CGEventMask(1) << 14, callback: { _, type, event, context in
      guard let context = context else { return Unmanaged.passUnretained(event) }
      return Unmanaged<LockButtonMonitor>.fromOpaque(context).takeUnretainedValue().handle(type, event)
    }, userInfo: Unmanaged.passUnretained(monitor).toOpaque()),
    let source = CFMachPortCreateRunLoopSource(nil, tap, 0) else { exit(2) }
  monitor.tap = tap
  CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
  guard CGEvent.tapIsEnabled(tap: tap) else { exit(2) }
  let timer = DispatchSource.makeTimerSource(queue: .main)
  timer.schedule(deadline: .now() + 2, repeating: 2)
  timer.setEventHandler {
    let now = ProcessInfo.processInfo.systemUptime
    if monitor.gate.expired(at: now) || now - monitor.heartbeat > 10 || !callerAlive() || !AXIsProcessTrusted() {
      monitor.finish()
    }
  }
  timer.resume()
  DispatchQueue.global().async {
    while let command = readLine(), command.utf8.count <= 32 {
      DispatchQueue.main.async {
        let now = ProcessInfo.processInfo.systemUptime
        if command == "ping" { monitor.heartbeat = now }
        else if command.hasPrefix("ack "), let id = UInt64(command.dropFirst(4)) {
          monitor.gate.acknowledge(id, at: now)
        } else { monitor.finish() }
      }
    }
    DispatchQueue.main.async { monitor.finish() }
  }
  print("ready"); fflush(stdout)
  withExtendedLifetime((signals, timer, monitor)) { CFRunLoopRun() }
  monitor.finish()
  exit(0)
}
