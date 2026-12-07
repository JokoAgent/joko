import CoreGraphics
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
