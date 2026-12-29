import Foundation

struct HoldToTalkTouchMetrics {
  let started: TimeInterval
  private let origin: CGPoint
  private var latest: CGPoint
  private var travel: CGFloat = 0
  private var radius: CGFloat = 0
  private var count = 1
  private let window: CGSize

  init(started: TimeInterval, origin: CGPoint, window: CGSize) {
    self.started = started
    self.origin = origin
    self.latest = origin
    self.window = window
  }

  mutating func record(_ point: CGPoint, radius: CGFloat, count: Int) {
    latest = point
    travel = max(travel, hypot(point.x - origin.x, point.y - origin.y))
    self.radius = max(self.radius, radius)
    self.count = max(self.count, count)
  }

  var fields: [String: Int] {
    let values: [String: CGFloat] = ["touchX": latest.x, "touchY": latest.y, "touchTravel": travel,
      "touchRadius": radius, "windowWidth": window.width, "windowHeight": window.height]
    guard values.values.allSatisfy({ $0.isFinite }) else { return [:] }
    var result = values.mapValues { Int(min(65_535, max(0, $0.rounded()))) }
    result["touchCount"] = min(count, 64)
    return result
  }
}

enum HoldToTalkInterruption: String {
  case touchCancelled, gestureCancelled, gestureFailed
  case windowDetached, windowChanged, releaseWhileDetached
  case appBackground, audioInterruption

  static let notification = Notification.Name("app.joko.mobile.hold.interrupted")

  func canContinueHandsFree(tapMode: Bool, closing: Bool, activeTarget: Bool) -> Bool {
    self == .touchCancelled && !tapMode && !closing && activeTarget
  }

  // Use one monotonic sample. No recognition results, identifiers or raw errors.
  func fields(now: TimeInterval, started: TimeInterval, touch: HoldToTalkTouchMetrics?, tapMode: Bool,
              inWindow: Bool, audioReason: UInt? = nil) -> [String: Any] {
    func elapsed(_ start: TimeInterval) -> Int {
      let seconds = now - start
      return seconds.isFinite ? Int(min(86_400, max(0, seconds)) * 1_000) : 0
    }
    var result: [String: Any] = [
      "source": rawValue, "tapMode": tapMode, "targetInWindow": inWindow, "nativeElapsedMs": elapsed(started)
    ]
    if !tapMode, let touch {
      result["touchElapsedMs"] = elapsed(touch.started)
      for (key, value) in touch.fields { result[key] = value }
    }
    if self == .audioInterruption, let audioReason, audioReason <= 255 { result["audioReason"] = Int(audioReason) }
    return result
  }
}
