import SwiftUI
import UIKit

@available(iOS 26, *)
@MainActor
final class HoldToTalkPresenter {
  static let shared = HoldToTalkPresenter()
  private var window: UIWindow?

  func show(_ controller: HoldToTalkController, over source: UIWindow?) -> Bool {
    guard window == nil, let scene = source?.windowScene else { return false }
    let panel = UIWindow(windowScene: scene)
    panel.windowLevel = .normal + 5
    let host = UIHostingController(rootView: HoldToTalkOverlay(controller: controller))
    host.view.backgroundColor = .clear
    panel.backgroundColor = .clear
    panel.rootViewController = host
    panel.accessibilityViewIsModal = true
    panel.isHidden = false
    window = panel
    if controller.tapMode { announceTapControls() }
    return true
  }

  func announceTapControls() {
    guard let view = window?.rootViewController?.view else { return }
    UIAccessibility.post(notification: .screenChanged, argument: view)
  }

  func dismiss() {
    window?.isHidden = true
    window?.rootViewController = nil
    window = nil
  }
}

@available(iOS 26, *)
private struct HoldToTalkOverlay: View {
  let controller: HoldToTalkController

  var body: some View {
    let palette = controller.palette
    let voice = controller.voice
    let transcript = controller.heldText ?? voice.transcript.text
    ZStack(alignment: .bottom) {
      Color.black.opacity(0.42).ignoresSafeArea().accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 16) {
        HStack {
          if voice.phase == .preparing { ProgressView() }
          Text(voice.phase == .preparing ? controller.strings.preparing : controller.strings.listening)
            .font(.headline)
          Spacer()
          Text(controller.hint).font(.footnote).monospacedDigit()
        }
        ScrollView { Text(transcript).frame(maxWidth: .infinity, alignment: .leading) }
          .frame(maxHeight: 180)
        ProgressView(value: Double(min(1, max(0, voice.level))))
          .tint(Color(uiColor: palette.accent)).accessibilityHidden(true)
        HStack(spacing: 8) {
          zoneButton(.cancel, controller.strings.cancel)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { controller.cancelFrame = $0 }
          zoneButton(.edit, controller.strings.edit)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { controller.editFrame = $0 }
          zoneButton(.send, controller.strings.send)
        }
      }
      .padding(16)
      .foregroundStyle(Color(uiColor: palette.text))
      .background(Color(uiColor: palette.background), in: UnevenRoundedRectangle(topLeadingRadius: 12, topTrailingRadius: 12))
    }
  }

  private func zoneButton(_ zone: HoldToTalkZone, _ label: String) -> some View {
    let selected = controller.zone == zone
    let palette = controller.palette
    return Button { controller.choose(zone) } label: {
      Text(label).font(.body.weight(.medium)).frame(maxWidth: .infinity, minHeight: 44)
        .foregroundStyle(Color(uiColor: selected ? palette.onAccent : palette.text))
        .background(Color(uiColor: selected ? palette.accent : palette.raised))
        .overlay(Rectangle().strokeBorder(Color(uiColor: palette.border), lineWidth: 1))
    }
    .buttonStyle(.plain)
    .allowsHitTesting(controller.tapMode && !controller.closing)
  }
}
