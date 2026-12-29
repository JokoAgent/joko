import ExpoModulesCore
import UIKit
import WebKit

public final class JokoHoldToTalkModule: Module {
  private var interruptionObserver: NSObjectProtocol?

  private func stopObservingInterruptions() {
    if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
    interruptionObserver = nil
  }

  public func definition() -> ModuleDefinition {
    Name("JokoHoldToTalk")
    Constant("supportsInterruptionDiagnostics") { true }
    Events("onHoldInterruption")
    OnStartObserving("onHoldInterruption") {
      self.stopObservingInterruptions()
      self.interruptionObserver = NotificationCenter.default.addObserver(
        forName: HoldToTalkInterruption.notification, object: nil, queue: .main
      ) { [weak self] notification in
        if let fields = notification.userInfo as? [String: Any] {
          self?.sendEvent("onHoldInterruption", fields)
        }
      }
    }
    OnStopObserving("onHoldInterruption") { self.stopObservingInterruptions() }
    OnDestroy { self.stopObservingInterruptions() }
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

private final class ComposerHoldGesture: UILongPressGestureRecognizer {
  private weak var finger: UITouch?
  private(set) var metrics: HoldToTalkTouchMetrics?
  private(set) var touchCancelled = false

  private func record(_ event: UIEvent) {
    guard let finger else { return }
    metrics?.record(finger.location(in: nil), radius: finger.majorRadius, count: event.allTouches?.count ?? 1)
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    if finger == nil, let first = touches.first, let window = first.window {
      finger = first
      metrics = HoldToTalkTouchMetrics(started: first.timestamp, origin: first.location(in: nil), window: window.bounds.size)
    }
    record(event)
    super.touchesBegan(touches, with: event)
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    record(event)
    super.touchesMoved(touches, with: event)
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    record(event)
    super.touchesEnded(touches, with: event)
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
    record(event)
    if let finger, touches.contains(finger) { touchCancelled = true }
    super.touchesCancelled(touches, with: event)
  }

  override func reset() {
    super.reset()
    finger = nil
    metrics = nil
    touchCancelled = false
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
      if !enabled, #available(iOS 26, *) { HoldToTalkDriver.shared.interrupt(owner: self, source: .gestureCancelled) }
      press.isEnabled = enabled
    }
  }
  private weak var composer: UIView?
  private weak var boundWindow: UIWindow?
  var touchMetrics: HoldToTalkTouchMetrics? { press.metrics }
  var canContinueHandsFree: Bool {
    enabled && window != nil && window === boundWindow && superview === composer
      && window?.windowScene?.activationState == .foregroundActive && UIApplication.shared.applicationState == .active
  }
  private lazy var press: ComposerHoldGesture = {
    let press = ComposerHoldGesture(target: self, action: #selector(held(_:)))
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
    // A React layout commit can detach and reattach the same view in one turn.
    if window == nil, composer != nil {
      DispatchQueue.main.async { [self] in
        if window == nil { bindComposer() }
      }
      return
    }
    bindComposer()
  }

  private func bindComposer() {
    let next = window == nil ? nil : superview
    guard next !== composer || window !== boundWindow else { return }
    if #available(iOS 26, *) {
      HoldToTalkDriver.shared.interrupt(owner: self, source: window == nil ? .windowDetached : .windowChanged)
    }
    composer?.removeGestureRecognizer(press)
    composer = next
    boundWindow = window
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
    if gesture.state == .ended, window == nil || window !== boundWindow || superview !== composer {
      HoldToTalkDriver.shared.interrupt(owner: self, source: .releaseWhileDetached)
      return
    }
    let point = gesture.location(in: nil)
    switch gesture.state {
    case .began:
      if begin(tapMode: false) { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
    case .changed: HoldToTalkDriver.shared.move(owner: self, to: point)
    case .ended: HoldToTalkDriver.shared.release(owner: self, at: point)
    case .cancelled:
      HoldToTalkDriver.shared.interrupt(owner: self, source: press.touchCancelled ? .touchCancelled : .gestureCancelled)
    case .failed: HoldToTalkDriver.shared.interrupt(owner: self, source: .gestureFailed)
    default: break
    }
  }
}
