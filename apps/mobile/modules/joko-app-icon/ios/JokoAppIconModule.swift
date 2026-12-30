import ExpoModulesCore
import UIKit
import OSLog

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

  // Keep the simulator diagnostics free of system error descriptions,
  // device identifiers and any icon names outside the compiled catalog.
  private func observe(_ phase: String, _ target: String?, _ error: Error? = nil) {
    #if targetEnvironment(simulator)
    let app = UIApplication.shared
    func index(_ icon: String?) -> Int {
      guard let icon else { return 0 }
      return bundledIcons.firstIndex(of: icon).map { $0 + 1 } ?? -1
    }
    let status = "icon \(phase) \(index(target)) \(index(app.alternateIconName)) \(app.applicationState.rawValue) \((error as NSError?)?.code ?? 0)"
    Logger(subsystem: "app.joko.mobile", category: "icon-selection").notice("\(status, privacy: .public)")
    #endif
  }

  public func definition() -> ModuleDefinition {
    Name("JokoAppIcon")

    AsyncFunction("read") { () -> [String: Any] in
      let app = UIApplication.shared
      self.observe("read", app.alternateIconName)
      var result: [String: Any] = [
        "available": app.supportsAlternateIcons ? availableIcons() : [],
        "current": (app.alternateIconName as Any?) ?? NSNull(),
        "dark": false
      ]
      if #available(iOS 18, *) { result["dark"] = true }
      return result
    }.runOnQueue(.main)

    AsyncFunction("select") { (name: String?, promise: Promise) in
      let app = UIApplication.shared
      guard !self.changing, app.applicationState == .active, app.supportsAlternateIcons,
            name.map({ availableIcons().contains($0) }) ?? true else {
        self.observe("unavailable", name)
        promise.reject("E_ICON_UNAVAILABLE", "The requested Home Screen icon is unavailable.")
        return
      }
      guard name != app.alternateIconName else {
        self.observe("unchanged", name)
        promise.resolve(nil)
        return
      }
      self.changing = true
      self.observe("request", name)
      app.setAlternateIconName(name) { error in
        DispatchQueue.main.async {
          self.changing = false
          self.observe(error == nil ? "completed" : "rejected", name, error)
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
