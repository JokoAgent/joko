import ExpoModulesCore
import UIKit
import WidgetKit

public final class JokoShortcutsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("JokoShortcuts")

    Events("onForegroundAction", "onShortcutRequest", "onShortcutRequestCancelled")

    OnStartObserving("onForegroundAction") {
      JokoShortcutsBridge.shared.setForegroundObserver { [weak self] payload in
        self?.sendEvent("onForegroundAction", payload)
      }
    }

    OnStopObserving("onForegroundAction") {
      JokoShortcutsBridge.shared.setForegroundObserver(nil)
    }

    OnStartObserving("onShortcutRequest") {
      JokoShortcutsBridge.shared.setRequestObserver { [weak self] payload in
        self?.sendEvent("onShortcutRequest", payload)
      }
    }

    OnStopObserving("onShortcutRequest") {
      JokoShortcutsBridge.shared.setRequestObserver(nil)
    }

    OnStartObserving("onShortcutRequestCancelled") {
      JokoShortcutsBridge.shared.setCancellationObserver { [weak self] id in
        self?.sendEvent("onShortcutRequestCancelled", ["id": id])
      }
    }

    OnStopObserving("onShortcutRequestCancelled") {
      JokoShortcutsBridge.shared.setCancellationObserver(nil)
    }

    Function("writeCatalog") { (json: String) -> Bool in
      let ok = JokoShortcutsStore.writeCatalogJSON(json)
      if ok {
        JokoShortcutsBridge.shared.notifyCatalogChanged()
        Self.reloadSystemControls()
      }
      return ok
    }

    Function("readCatalog") { () -> String? in
      JokoShortcutsStore.readCatalogJSON()
    }

    Function("clearCatalog") { () -> Void in
      JokoShortcutsStore.clearCatalog()
      JokoShortcutsBridge.shared.notifyCatalogChanged()
      Self.reloadSystemControls()
    }

    Function("consumePendingForegroundActions") { () -> [[String: Any]] in
      JokoShortcutsBridge.shared.consumePendingForegroundActions()
    }

    Function("consumePendingRequests") { () -> [[String: Any]] in
      JokoShortcutsBridge.shared.consumePendingRequests()
    }

    Function("isRequestPending") { (id: String) -> Bool in
      JokoShortcutsBridge.shared.isRequestPending(id: id)
    }

    AsyncFunction("resolveRequest") { (id: String, resultJson: String) in
      let decoded = (try? JSONSerialization.jsonObject(with: Data(resultJson.utf8))) as? [String: Any]
      JokoShortcutsBridge.shared.resolveRequest(
        id: id,
        result: decoded ?? ["ok": false, "errorCode": "invalid_response"]
      )
    }

    Function("cleanupAttachments") { (requestId: String) -> Void in
      JokoShortcutsStore.cleanupAttachments(requestId: requestId)
    }

    Function("reloadControls") { () -> Void in
      Self.reloadSystemControls()
    }

    AsyncFunction("isProtectedDataAvailable") { () -> Bool in
      UIApplication.shared.isProtectedDataAvailable
    }.runOnQueue(.main)
  }

  private static func reloadSystemControls() {
    if #available(iOS 18.0, *) {
      ControlCenter.shared.reloadAllControls()
    }
  }
}

public final class JokoShortcutsAppDelegate: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    JokoShortcutsStore.sweepExpiredAttachments()
    if let registrar = NSClassFromString("JokoShortcutsRegistrar") as? NSObject.Type {
      let selector = NSSelectorFromString("register")
      if registrar.responds(to: selector) {
        registrar.perform(selector)
      }
    }
    return true
  }
}
