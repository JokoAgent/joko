import ExpoModulesCore
import UIKit

private let bundledIcons = ["JokoNight", "JokoCompact", "JokoPortrait"]

private func availableIcons() -> [String] {
  let bundle = Bundle.main
  var names = Set<String>()
  for field in ["CFBundleIcons", "CFBundleIcons~ipad"] {
    if let catalog = bundle.object(forInfoDictionaryKey: field) as? [String: Any],
       let icons = catalog["CFBundleAlternateIcons"] as? [String: Any] {
      names.formUnion(icons.keys)
    }
  }
  return bundledIcons.filter { names.contains($0) }
}

public final class JokoAppIconModule: Module {
  private var changing = false

  public func definition() -> ModuleDefinition {
    Name("JokoAppIcon")

    AsyncFunction("read") { () -> [String: Any] in
      let app = UIApplication.shared
      var result: [String: Any] = [
        "available": app.supportsAlternateIcons ? availableIcons() : [],
        "current": app.alternateIconName ?? "",
        "dark": false
      ]
      if #available(iOS 18, *) { result["dark"] = true }
      return result
    }.runOnQueue(.main)

    AsyncFunction("select") { (name: String, promise: Promise) in
      let app = UIApplication.shared
      guard !self.changing, app.applicationState == .active, app.supportsAlternateIcons,
            name.isEmpty || availableIcons().contains(name) else {
        promise.reject("E_ICON_UNAVAILABLE", "The requested Home Screen icon is unavailable.")
        return
      }
      let next = name.isEmpty ? nil : name
      guard next != app.alternateIconName else {
        promise.resolve(nil)
        return
      }
      self.changing = true
      app.setAlternateIconName(next) { error in
        DispatchQueue.main.async {
          self.changing = false
          if error != nil {
            promise.reject("E_ICON_CHANGE", "iOS could not change the Home Screen icon.")
          } else {
            promise.resolve(nil)
          }
        }
      }
    }.runOnQueue(.main)
  }
}
