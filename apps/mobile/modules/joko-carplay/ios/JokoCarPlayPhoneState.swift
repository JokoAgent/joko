import Foundation

final class JokoCarPlayPhoneState: NSObject {
  enum State: String { case active, inactive, background }

  static let shared = JokoCarPlayPhoneState()
  static let didChange = Notification.Name("JokoCarPlayPhoneStateDidChange")

  private let lock = NSLock()
  private var state: State = .background
  @MainActor private var scenes: [String: State] = [:]

  var current: State {
    lock.withLock { state }
  }

  @MainActor func update(_ next: State?, for scene: String) {
    scenes[scene] = next
    let updated: State
    if scenes.values.contains(.active) { updated = .active }
    else if scenes.values.contains(.inactive) { updated = .inactive }
    else { updated = .background }
    guard updated != current else { return }
    lock.withLock { state = updated }
    NotificationCenter.default.post(name: Self.didChange, object: self, userInfo: ["state": updated.rawValue])
  }
}
