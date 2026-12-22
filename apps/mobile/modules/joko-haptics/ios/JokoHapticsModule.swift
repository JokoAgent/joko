import CoreHaptics
import ExpoModulesCore
import UIKit

public final class JokoHapticsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("JokoHaptics")

    AsyncFunction("play") { (kind: String) -> Bool in
      guard UIApplication.shared.applicationState == .active,
            CHHapticEngine.capabilitiesForHardware().supportsHaptics,
            UIApplication.shared.connectedScenes.contains(where: {
              $0.activationState == .foregroundActive && ($0 as? UIWindowScene)?.keyWindow != nil
            }) else { return false }

      switch kind {
      case "selection":
        UISelectionFeedbackGenerator().selectionChanged()
      case "read":
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
      case "commit":
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      default:
        return false
      }
      return true
    }.runOnQueue(.main)
  }
}
