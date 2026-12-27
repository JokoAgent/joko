import Foundation

enum HoldToTalkInterruption: String {
  case touchCancelled, gestureCancelled, gestureFailed
  case windowDetached, windowChanged, releaseWhileDetached
  case appBackground, audioInterruption

  static let notification = Notification.Name("app.joko.mobile.hold.interrupted")

  // Use one monotonic sample. No recognition results, identifiers or raw errors.
  func fields(now: TimeInterval, started: TimeInterval, touch: TimeInterval?, tapMode: Bool,
              inWindow: Bool, audioReason: UInt? = nil) -> [String: Any] {
    func elapsed(_ start: TimeInterval) -> Int {
      let seconds = now - start
      return seconds.isFinite ? Int(min(86_400, max(0, seconds)) * 1_000) : 0
    }
    var result: [String: Any] = [
      "source": rawValue, "tapMode": tapMode, "targetInWindow": inWindow, "nativeElapsedMs": elapsed(started)
    ]
    if !tapMode, let touch { result["touchElapsedMs"] = elapsed(touch) }
    if self == .audioInterruption, let audioReason, audioReason <= 255 { result["audioReason"] = Int(audioReason) }
    return result
  }
}
