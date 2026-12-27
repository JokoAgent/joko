import ApplicationServices
import CoreGraphics
import Dispatch
import Foundation

func handoffSameFrame(_ a: [Double]?, _ b: [Double]) -> Bool {
  guard let a = a, a.count == 4, b.count == 4 else { return false }
  return zip(a, b).allSatisfy { abs($0 - $1) <= 1 }
}

private func handoffWindowBounds(_ info: [String: Any]) -> CGRect? {
  guard let raw = info[kCGWindowBounds as String] as? NSDictionary else { return nil }
  return CGRect(dictionaryRepresentation: raw)
}

func handoffWindowIDMatching(_ windows: [[String: Any]], pid: Int32, frame: [Double]) -> CGWindowID? {
  var match: CGWindowID?
  for info in windows where (info[kCGWindowLayer as String] as? Int) == 0 && (info[kCGWindowOwnerPID as String] as? Int32) == pid {
    guard let bounds = handoffWindowBounds(info),
      handoffSameFrame([Double(bounds.minX), Double(bounds.minY), Double(bounds.width), Double(bounds.height)], frame),
      let rawId = info[kCGWindowNumber as String] as? Int, let id = CGWindowID(exactly: rawId), id > 0 else { continue }
    if match != nil { return nil }
    match = id
  }
  return match
}

/** Associate an AX window with Window Server only when both sides agree uniquely. */
func handoffWindowIdentities(_ windows: [[String: Any]], pid: Int32, frames: [[Double]]) -> [CGWindowID?] {
  return frames.map { frame in
    guard frame.count == 4, frame[2] > 0, frame[3] > 0,
      frames.lazy.filter({ handoffSameFrame($0, frame) }).prefix(2).count == 1 else { return nil }
    return handoffWindowIDMatching(windows, pid: pid, frame: frame)
  }
}

func handoffTopWindowMatches(_ windows: [[String: Any]], pid: Int32, window: CGWindowID, point: CGPoint) -> Bool {
  for info in windows {
    if (info[kCGWindowAlpha as String] as? Double ?? 1) <= 0.01 { continue }
    guard let bounds = handoffWindowBounds(info), bounds.contains(point) else { continue }
    return (info[kCGWindowOwnerPID as String] as? Int32) == pid
      && (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value == window
  }
  return false
}

func handoffSendReturn(windowTakesKeys: @autoclosure () -> Bool, fieldIsFocused: @autoclosure () -> Bool,
                        sendReturn: () -> Void) -> Bool {
  guard windowTakesKeys(), fieldIsFocused() else { return false }
  sendReturn()
  return true
}

func handoffElement(_ raw: CFTypeRef?) -> AXUIElement? {
  guard let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
  return (raw as! AXUIElement)
}

func handoffReadProtectionAttribute(_ element: AXUIElement, _ name: String) -> (AXError, CFTypeRef?) {
  AXUIElementSetMessagingTimeout(element, 0.3)
  var value: CFTypeRef?
  let status = AXUIElementCopyAttributeValue(element, name as CFString, &value)
  return (status, value)
}

/** A control is plain only after its accessibility chain reaches the application root. */
func handoffSecureClassification(_ element: AXUIElement,
  read: (AXUIElement, String) -> (AXError, CFTypeRef?) = handoffReadProtectionAttribute) -> Bool? {
  var current = element
  var visited: [AXUIElement] = []
  let deadline = DispatchTime.now() + .milliseconds(750)
  // Match the snapshot's 64 levels under the window, plus the window and application.
  for _ in 0..<66 {
    guard DispatchTime.now() < deadline, !visited.contains(where: { CFEqual($0, current) }) else { return nil }
    visited.append(current)

    let (subroleStatus, subrole) = read(current, kAXSubroleAttribute)
    if subroleStatus == .success {
      guard let subrole = subrole as? String else { return nil }
      if subrole == kAXSecureTextFieldSubrole { return true }
    } else if subroleStatus != .attributeUnsupported && subroleStatus != .noValue {
      return nil
    }

    let (parentStatus, parent) = read(current, kAXParentAttribute)
    if parentStatus == .attributeUnsupported || parentStatus == .noValue {
      let (roleStatus, role) = read(current, kAXRoleAttribute)
      guard roleStatus == .success, role as? String == kAXApplicationRole else { return nil }
      return false
    }
    guard parentStatus == .success, let next = handoffElement(parent) else { return nil }
    current = next
  }
  return nil
}

func handoffTargetProtection(_ element: AXUIElement?, pid: Int32,
  owner: (AXUIElement) -> Int32? = { target in
    var actual: pid_t = 0
    return AXUIElementGetPid(target, &actual) == .success ? actual : nil
  },
  classify: (AXUIElement) -> Bool? = { handoffSecureClassification($0) }) -> Bool? {
  guard let element, owner(element) == pid else { return nil }
  return classify(element)
}

func handoffControlFingerprint(_ labels: [String], textField: Bool, secure: Bool?) -> String {
  let identity = labels.joined(separator: "|")
  guard textField else { return identity }
  let protection = secure.map { $0 ? "secure" : "plain" } ?? "unknown"
  return "\(protection)|\(identity)"
}
