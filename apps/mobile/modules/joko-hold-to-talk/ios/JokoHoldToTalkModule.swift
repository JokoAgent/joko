import ExpoModulesCore
import UIKit
import WebKit

public final class JokoHoldToTalkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("JokoHoldToTalk")
    AsyncFunction("availability") { (locale: String) async -> String in
      guard #available(iOS 26, *) else { return "unsupported" }
      return await HoldToTalkRecognizer.availability(locale: Locale(identifier: locale)).rawValue
    }
    View(JokoHoldToTalkTarget.self) {
      Events("onHoldStart", "onOutcome")
      Prop("enabled") { (view: JokoHoldToTalkTarget, enabled: Bool) in view.enabled = enabled }
      Prop("locale") { (view: JokoHoldToTalkTarget, locale: String) in view.locale = locale }
      Prop("strings") { (view: JokoHoldToTalkTarget, strings: HoldToTalkStrings) in view.strings = strings }
      Prop("palette") { (view: JokoHoldToTalkTarget, palette: HoldToTalkPalette) in view.palette = palette }
    }
  }
}

final class JokoHoldToTalkTarget: ExpoView, UIGestureRecognizerDelegate {
  let onHoldStart = EventDispatcher()
  let onOutcome = EventDispatcher()
  var locale = "en-US"
  var palette = HoldToTalkPalette()
  var strings = HoldToTalkStrings() { didSet { accessibilityLabel = strings.accessibilityAction } }
  var enabled = false {
    didSet {
      isAccessibilityElement = enabled
      press.isEnabled = enabled
      if !enabled, #available(iOS 26, *) { HoldToTalkDriver.shared.interrupt(owner: self) }
    }
  }
  private weak var composer: UIView?
  private lazy var press: UILongPressGestureRecognizer = {
    let press = UILongPressGestureRecognizer(target: self, action: #selector(held(_:)))
    press.minimumPressDuration = 0.3
    press.allowableMovement = 24
    press.isEnabled = enabled
    press.delegate = self
    return press
  }()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .clear
    accessibilityTraits = .button
  }

  // Normal taps and text selection continue to reach the rich editor's WKWebView.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

  override func didMoveToSuperview() { super.didMoveToSuperview(); attach() }
  override func didMoveToWindow() { super.didMoveToWindow(); attach() }

  private func attach() {
    let next = window == nil ? nil : superview
    guard next !== composer else { return }
    if #available(iOS 26, *) { HoldToTalkDriver.shared.interrupt(owner: self) }
    composer?.removeGestureRecognizer(press)
    composer = next
    next?.addGestureRecognizer(press)
  }

  override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === press else { return super.gestureRecognizerShouldBegin(gestureRecognizer) }
    guard #available(iOS 26, *) else { return false }
    return enabled && window != nil && !HoldToTalkDriver.shared.active
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
    guard enabled, gestureRecognizer === press, other is UILongPressGestureRecognizer else { return false }
    var view = other.view
    while let candidate = view, candidate !== composer {
      if candidate is WKWebView { return true }
      view = candidate.superview
    }
    return false
  }

  override func accessibilityActivate() -> Bool {
    guard #available(iOS 26, *) else { return false }
    return begin(tapMode: true)
  }

  @available(iOS 26, *)
  private func begin(tapMode: Bool) -> Bool {
    guard enabled, let window, !HoldToTalkDriver.shared.active else { return false }
    window.endEditing(true)
    onHoldStart([:])
    return HoldToTalkDriver.shared.begin(owner: self, window: window, tapMode: tapMode,
      locale: Locale(identifier: locale), strings: strings, palette: palette) { [weak self] result in
      self?.onOutcome(result.payload)
    }
  }

  @objc private func held(_ gesture: UILongPressGestureRecognizer) {
    guard #available(iOS 26, *) else { return }
    let point = gesture.location(in: nil)
    switch gesture.state {
    case .began:
      if begin(tapMode: false) { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
    case .changed: HoldToTalkDriver.shared.move(owner: self, to: point)
    case .ended: HoldToTalkDriver.shared.release(owner: self, at: point)
    case .cancelled, .failed: HoldToTalkDriver.shared.interrupt(owner: self)
    default: break
    }
  }
}
