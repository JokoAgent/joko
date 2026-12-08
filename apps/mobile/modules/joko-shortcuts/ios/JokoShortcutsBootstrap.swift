import UIKit

@MainActor
public enum JokoShortcutsBootstrap {
  /// Optional hook installed by scene-deferred builds (such as opt-in CarPlay)
  /// so background App Intents can boot the shared headless React Native root.
  public static var ensureHeadlessStart: (() -> Void)?

  public static func ensureStarted() {
    ensureHeadlessStart?()
  }
}
