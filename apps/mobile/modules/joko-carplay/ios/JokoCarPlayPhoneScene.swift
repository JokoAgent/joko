import UIKit

@objc(JokoCarPlayPhoneSceneDelegate)
public final class JokoCarPlayPhoneSceneDelegate: UIResponder, UIWindowSceneDelegate {
  public var window: UIWindow?

  public func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    guard let phone = scene as? UIWindowScene else { return }
    let next = UIWindow(windowScene: phone)
    window = next
    if JokoCarPlayBootstrap.adopt(next) { next.makeKeyAndVisible() }
    JokoCarPlayBootstrap.whenReady { [weak self] in
      guard let self, self.window === next else { return }
      if next.rootViewController == nil, JokoCarPlayBootstrap.adopt(next) { next.makeKeyAndVisible() }
      self.scene(scene, openURLContexts: options.urlContexts)
      for activity in options.userActivities { self.scene(scene, continue: activity) }
      if let shortcut = options.shortcutItem { self.windowScene(phone, performActionFor: shortcut) { _ in } }
    }
  }

  public func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    for context in contexts {
      var options: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: context.options.openInPlace]
      if let source = context.options.sourceApplication { options[.sourceApplication] = source }
      options[.annotation] = context.options.annotation
      _ = UIApplication.shared.delegate?.application?(UIApplication.shared, open: context.url, options: options)
    }
  }

  public func scene(_ scene: UIScene, continue activity: NSUserActivity) {
    _ = UIApplication.shared.delegate?.application?(UIApplication.shared, continue: activity, restorationHandler: { _ in })
  }
  public func windowScene(_ windowScene: UIWindowScene, performActionFor item: UIApplicationShortcutItem,
                          completionHandler: @escaping (Bool) -> Void) {
    guard let perform = UIApplication.shared.delegate?.application(_:performActionFor:completionHandler:) else { completionHandler(false); return }
    perform(UIApplication.shared, item, completionHandler)
  }
}
