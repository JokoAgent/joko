import AppIntents
internal import JokoShortcuts
import Foundation

@available(iOS 16.0, *)
struct JokoAppShortcutsProvider: AppShortcutsProvider {
  static var shortcutTileColor: ShortcutTileColor = .orange

  @AppShortcutsBuilder
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: VoiceNewTaskIntent(),
      phrases: [
        "Start a voice task in \(.applicationName)",
        "Voice task in \(.applicationName)",
        "Dictate a task in \(.applicationName)",
      ],
      shortTitle: "Voice New Task",
      systemImageName: "mic.fill"
    )
    AppShortcut(
      intent: StartVoiceCallIntent(),
      phrases: [
        "Talk to \(.applicationName)",
        "Start a voice call in \(.applicationName)",
        "Call my Partner in \(.applicationName)",
      ],
      shortTitle: "Voice Call",
      systemImageName: "waveform"
    )
    AppShortcut(
      intent: SendTaskIntent(),
      phrases: [
        "Send a task to \(.applicationName)",
        "Ask \(.applicationName) to work on something",
      ],
      shortTitle: "Send Task",
      systemImageName: "paperplane.fill"
    )
    AppShortcut(
      intent: GetTaskStatusIntent(),
      phrases: [
        "Check task status in \(.applicationName)",
        "What is \(.applicationName) working on",
      ],
      shortTitle: "Task Status",
      systemImageName: "checklist"
    )
    AppShortcut(
      intent: GetAccountQuotaIntent(),
      phrases: [
        "Check account quota in \(.applicationName)",
        "How much quota is left in \(.applicationName)",
      ],
      shortTitle: "Account Quota",
      systemImageName: "gauge.with.dots.needle.67percent"
    )
    AppShortcut(
      intent: OpenJokoIntent(),
      phrases: [
        "Open pending tasks in \(.applicationName)",
        "Show \(\.$destination) in \(.applicationName)",
      ],
      shortTitle: "Open Joko",
      systemImageName: "bell.badge.fill"
    )
  }
}

@available(iOS 16.0, *)
@objc(JokoShortcutsRegistrar)
final class JokoShortcutsRegistrar: NSObject {
  @objc static func register() {
    JokoShortcutsBridge.shared.setCatalogChangedHook {
      JokoAppShortcutsProvider.updateAppShortcutParameters()
    }
    JokoAppShortcutsProvider.updateAppShortcutParameters()
  }
}
