import AppKit
import ApplicationServices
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

  // CGEvent consumers can distinguish the side via the device-dependent bits.
  private static let modifiers: [(CGKeyCode, CGEventFlags, UInt64)] = [
    (55, .maskCommand, 0x08), (54, .maskCommand, 0x10),
    (56, .maskShift, 0x02), (60, .maskShift, 0x04),
    (58, .maskAlternate, 0x20), (61, .maskAlternate, 0x40),
    (59, .maskControl, 0x01), (62, .maskControl, 0x2000)
  ]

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
