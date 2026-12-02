import ExpoModulesCore
import UIKit

public class JokoCarPlayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("JokoCarPlay")
    Constants { ["enabled": false] }
    AsyncFunction("prepareOrdinaryCredentials") { () -> Bool in
      let unlocked = await MainActor.run { UIApplication.shared.isProtectedDataAvailable }
      guard unlocked else { return false }
      return try JokoCarPlayCredentialAccess.prepare(unlocked: true, carPlay: false)
    }
  }
}
