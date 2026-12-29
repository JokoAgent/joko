// Joko menu bar quota helper (macOS).
//
// Main (TypeScript) owns data, product wording and settings; it sends a complete view
// model as newline-delimited JSON on stdin. This process owns the NSStatusItem, the panel
// window and the SwiftUI pages, and reports user intent back on stdout.
//
// Built with `-parse-as-library` so SwiftUI state behaves normally (the top-level script
// mode used by the Agent Island helper drops `@State` initial values).

import AppKit
import Charts
import Combine
import CoreText
import SwiftUI

// MARK: - Protocol

struct MBSettings: Codable, Equatable {
  var enabled: Bool
  var order: [String]
  var hidden: [String]
  var shown: [String]
  var statusText: String
  var lowAlert: Bool
  var privacy: Bool
  var scope: String
  var currency: String?
}

struct MBCell: Decodable, Identifiable, Equatable {
  let id: String
  let kind: String
  let logoSvg: String
  let name: String
  let value: String?
  let valueUnit: String?
  let valueLabel: String?
  let level: String
  let fill: Double?
  let reserve: Bool
  let emphasized: Bool
  /// A running task is drawing on this source; its liquid ripples. Optional for older main.
  let active: Bool?
  let when: String
  let whenLevel: String
  let accessibilityLabel: String
}

struct MBRing: Decodable, Equatable {
  let fraction: Double
  let color: String
}

struct MBFact: Decodable, Equatable, Hashable {
  let detail: String?
  let label: String
  let value: String
  let sub: String
}

struct MBAction: Decodable, Equatable {
  let kind: String
  let providerId: String?
}

struct MBLegend: Decodable, Equatable, Hashable {
  let label: String
  let color: String
}

struct MBDetail: Decodable, Equatable {
  let id: String
  let logoSvg: String
  let title: String
  let plan: String
  let rings: [MBRing]
  let bigValue: String
  let bigUnit: String?
  let bigColor: String?
  let bigCompact: Bool
  let bigCaption: String
  let legend: [MBLegend]
  let sayPrimary: String
  let saySecondary: String?
  let facts: [MBFact]
  let actionLabel: String
  let action: MBAction
}

struct MBTask: Decodable, Identifiable, Equatable {
  var id: String { sessionId }
  let sessionId: String
  let title: String
  let harness: String
  let logoSvg: String
  let value: Double
  let tokens: Double
  let running: Bool
  let startedAtMs: Double?
  let idleStatus: String
  let meta: String
}

struct MBTaskActivity: Decodable, Identifiable, Equatable {
  var id: String { sessionId }
  let sessionId: String
  let title: String
  let phase: String
  let status: String
  let preview: String
  let attention: Bool
  let updatedAtMs: Double
}

struct MBModelUsage: Decodable, Equatable {
  let name: String
  let harness: String
  let money: Double
  let tokens: Double
}

struct MBDaily: Decodable, Equatable {
  let money: [Double]
  let paid: Double
  let tokens: [Double]
}

struct MBScopeData: Decodable, Equatable {
  let daily: [MBDaily]
  let models: [String: [MBModelUsage]]
  let note: String
}

struct MBPlan: Decodable, Equatable {
  let name: String
  let label: String
  let value: String
  let sub: String
  let fraction: Double
}

struct MBUsage: Decodable, Equatable {
  let plans: [MBPlan]
  let days: [String]
  let scopes: [String: MBScopeData]
}

struct MBManageRow: Decodable, Identifiable, Equatable {
  let id: String
  let logoSvg: String
  let title: String
  let subtitle: String
  let value: String
  let hidden: Bool
}

struct MBView: Decodable, Equatable {
  let locale: String
  let moneySymbol: String
  let strings: [String: String]
  let statusTextByMode: [String: String?]
  let updatedAtMs: Double?
  let headlinePrimary: String
  let headlineSecondary: String?
  /// The second line warns about sources running low; it gets the warning dot.
  let headlineAlert: Bool?
  let sources: [MBCell]
  let details: [String: MBDetail]
  let taskSummary: String
  let tasks: [MBTask]
  let activities: [MBTaskActivity]?
  let attentionCount: Int?
  let usage: MBUsage
  let manage: [MBManageRow]
  let settings: MBSettings
  /// "sign-in" until the user signs in or skips sign-in; nothing was read.
  let gate: String?
}

struct MBIncoming: Decodable {
  let type: String
  let view: MBView?
}

enum Bridge {
  private static let lock = NSLock()

  static func emit(_ payload: [String: Any]) {
    lock.lock()
    defer { lock.unlock() }
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
      FileHandle.standardError.write(Data("menubar: could not encode event\n".utf8))
      return
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0a]))
  }

  static func emitSettings(_ patch: [String: Any]) {
    emit(["type": "settings", "patch": patch])
  }
}

// MARK: - Palette

enum Palette {
  private static func hex(_ value: UInt32, _ alpha: CGFloat = 1) -> NSColor {
    NSColor(
      srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
      green: CGFloat((value >> 8) & 0xFF) / 255,
      blue: CGFloat(value & 0xFF) / 255,
      alpha: alpha
    )
  }

  private static func dynamic(_ light: NSColor, _ dark: NSColor) -> Color {
    Color(nsColor: NSColor(name: nil) { appearance in
      appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
    })
  }

  // Neutral ink is composited over the panel and tile surfaces.
  private static let warmBlack: UInt32 = 0x202020
  private static let warmWhite: UInt32 = 0xF2F2F2
  private static func neutral(_ light: CGFloat, _ dark: CGFloat) -> Color {
    dynamic(hex(warmBlack, light), hex(warmWhite, dark))
  }
  /// Titles and values: nearly opaque so they stay crisp.
  static let ink = neutral(0.92, 0.94)
  static let ink2 = neutral(0.60, 0.62)
  /// Times, units and captions.
  static let ink3 = neutral(0.42, 0.42)
  /// Outlines and tube borders.
  static let ink4 = neutral(0.14, 0.13)
  /// Faint fills: hover, ring tracks.
  static let ink5 = neutral(0.05, 0.05)
  static let line = neutral(0.08, 0.07)
  static let tile = dynamic(NSColor(white: 1, alpha: 0.45), hex(warmWhite, 0.05))
  /// Solid foreground and fill for the main window action.
  static let cta = dynamic(hex(0x202020), hex(warmWhite))
  /// Flat neutral fill for measured quota levels.
  static let liquid = neutral(0.46, 0.72)
  /// Neutral ring arcs (Grok, a balance) share the liquid's color.
  static let fill = neutral(0.42, 0.80)
  /// Text on an `ink` pill.
  static let onInk = dynamic(hex(0xFFFFFF), hex(0x0E0E0D))
  static let panelSurface = dynamic(hex(0xFAFAFA), hex(0x151515))
  /// Red of the Joko logo's ">" mark (the logo red, not a state color).
  static let brand = Color(nsColor: hex(0xFF9800))
  static let warn = Color(nsColor: hex(0xEA6B17))
  static let error = Color(nsColor: hex(0xD91F37))
  static let focus = Color(nsColor: hex(0x417CDD))
  static let claude = Color(nsColor: hex(0xD97757))
  static let claude2 = Color(nsColor: hex(0xE8A184))
  static let claude3 = Color(nsColor: hex(0xF2C9B6))
  static let codex = Color(nsColor: hex(0x7A9DFF))
  static let pi = dynamic(hex(0x14B8A6), hex(0x2DD4BF))

  static func named(_ name: String?) -> Color {
    switch name {
    case "ink2": return ink2
    case "ink3": return ink3
    case "fill": return fill
    case "warn": return warn
    case "error": return error
    case "claude": return claude
    case "claude2": return claude2
    case "claude3": return claude3
    case "codex": return codex
    case "pi": return pi
    default: return ink
    }
  }

  static func level(_ level: String) -> Color? {
    switch level {
    case "warn": return warn
    case "error": return error
    default: return nil
    }
  }

  static func harness(_ harness: String) -> Color {
    switch harness {
    case "first": return claude
    case "other": return pi
    default: return codex
    }
  }
}

/// The open/fill curve shared by tubes, rings, page slides and the panel width.
enum Motion {
  static let fill = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.5)
  /// Tube liquid rises slower than the rings, like a liquid settling.
  static let liquid = Animation.timingCurve(0.22, 1, 0.36, 1, duration: 0.9)
  static let page = Animation.easeOut(duration: 0.16)
  static let quick = Animation.easeOut(duration: 0.14)
}

// MARK: - Formatting

enum Fmt {
  /// Currency symbol of the usage ledger ($ on Global, ¥ in mainland China); set by main.
  @MainActor static var symbol = "$"

  @MainActor static func money(_ value: Double) -> String {
    guard !symbol.isEmpty else { return "—" }
    if value >= 10_000 { return symbol + String(format: "%.1fk", value / 1000) }
    if value >= 100 { return symbol + grouped(value.rounded()) }
    return symbol + String(format: "%.2f", value)
  }

  static func tokens(_ value: Double) -> String {
    let millions = value / 1_000_000
    if millions >= 1000 { return String(format: "%.1fB", millions / 1000) }
    if millions >= 1 { return "\(Int(millions.rounded()))M" }
    if value >= 1000 { return "\(Int((value / 1000).rounded()))K" }
    return "\(Int(max(0, value).rounded()))"
  }

  static func grouped(_ value: Double) -> String {
    let formatter = NumberFormatter()
    formatter.numberStyle = .decimal
    formatter.locale = Locale(identifier: "en_US")
    formatter.maximumFractionDigits = 0
    return formatter.string(from: NSNumber(value: value)) ?? String(Int(value))
  }

  static func clock(_ seconds: Double) -> String {
    let total = max(0, Int(seconds))
    return "\(total / 60):" + String(format: "%02d", total % 60)
  }

  static func template(_ template: String, _ values: [String: String]) -> String {
    var output = template
    for (key, value) in values {
      output = output.replacingOccurrences(of: "{{\(key)}}", with: value)
    }
    return output
  }

  private static var dayCache: [String: Date] = [:]

  static func day(_ iso: String) -> Date {
    if let cached = dayCache[iso] { return cached }
    var components = DateComponents()
    let parts = iso.split(separator: "-").compactMap { Int($0) }
    if parts.count == 3 {
      components.year = parts[0]
      components.month = parts[1]
      components.day = parts[2]
      components.hour = 12
    }
    let date = Calendar.current.date(from: components) ?? Date()
    dayCache[iso] = date
    return date
  }

  static func monthDay(_ date: Date, locale: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: locale)
    formatter.setLocalizedDateFormatFromTemplate("MMMd")
    return formatter.string(from: date)
  }

  static func weekday(_ date: Date, locale: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: locale)
    formatter.setLocalizedDateFormatFromTemplate("EEE")
    return formatter.string(from: date)
  }

  static func clockTime(_ date: Date, locale: String) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: locale)
    formatter.setLocalizedDateFormatFromTemplate("EEE HH:mm")
    return formatter.string(from: date)
  }
}

// MARK: - Logos

enum Logos {
  private static var cache: [String: NSImage] = [:]
  static let jokoSentinel = "joko:mark"
  static func image(_ svg: String) -> NSImage? {
    if svg == jokoSentinel { return statusIcon(dark: false) }
    if let cached = cache[svg] { return cached }
    guard svg.utf8.count <= 8192, let data = svg.data(using: .utf8), let image = NSImage(data: data) else { return nil }
    image.isTemplate = true
    cache[svg] = image
    return image
  }
  static func statusIcon(dark: Bool) -> NSImage? {
    let encoded = dark ? jokoMenuBarDarkSvg : jokoMenuBarLightSvg
    guard let data = Data(base64Encoded: encoded), let image = NSImage(data: data) else { return nil }
    image.isTemplate = false
    image.size = NSSize(width: 18, height: 18)
    image.accessibilityDescription = "Joko"
    return image
  }
}

struct LogoView: View {
  let svg: String
  var size: CGFloat = 13
  var color: Color = Palette.ink

  var body: some View {
    if let image = Logos.image(svg) {
      Image(nsImage: image)
        .renderingMode(.template)
        .resizable()
        .interpolation(.high)
        .aspectRatio(contentMode: .fit)
        .frame(width: size, height: size)
        .foregroundStyle(color)
    } else {
      Color.clear.frame(width: size, height: size)
    }
  }
}

// MARK: - Store

enum Page: Equatable {
  case main
  case detail(String)
  case usage
  case manage
}

enum UsageList: String {
  case models
  case tasks
  case plans
}

@MainActor
final class MenubarStore: ObservableObject {
  @Published var view: MBView?
  @Published var page: Page = .main
  /// Bumped every time the panel opens; tubes and rings replay their fill from zero.
  @Published var fillToken = 0
  @Published var refreshing = false
  @Published var usageRange = 30
  @Published var usageList: UsageList = .models
  /// Manage list order while the user drags, before main echoes the saved settings back.
  @Published var draftOrder: [String]?
  @Published var mainContentHeight: CGFloat = 0
  /// Width of the narrow pages; follows the number of tubes so a few don't sit in a wide panel.
  @Published var narrowWidth: CGFloat = StatusController.narrowWidth
  /// Natural height of the open detail page; the panel grows to fit it when main is shorter.
  @Published var detailContentHeight: CGFloat = 0
  /// Natural height of the usage page; the panel takes it instead of the main page's height.
  @Published var usageContentHeight: CGFloat = 0
  /// Natural height of the manage page; the panel takes it instead of the main page's height.
  @Published var manageContentHeight: CGFloat = 0
  @Published var shakeId: String?
  /// Set when the panel opens on a short screen (13–14" laptops at default scaling): tubes,
  /// rings and the task list tighten so the main page stays well clear of the Dock.
  @Published var short = false
  /// True from `open` until the closing fade has ordered the panel out. While false the pages
  /// are not rendered, so their clocks and repeating animations stop instead of running in a
  /// hidden window.
  @Published var panelVisible = false

  var strings: [String: String] { view?.strings ?? [:] }

  func s(_ key: String) -> String { strings[key] ?? key }

  /// Fills `{{name}}` placeholders. A count in `n` picks the `_one` / `_other` variant when
  /// main sent one, so languages with singular forms read naturally.
  func s(_ key: String, _ values: [String: String]) -> String {
    var resolved = key
    if let n = values["n"], let count = Int(n) {
      let variant = "\(key)_\(count == 1 ? "one" : "other")"
      if strings[variant] != nil { resolved = variant }
    }
    return Fmt.template(s(resolved), values)
  }

  var locale: String { view?.locale ?? "en" }

  func apply(_ next: MBView) {
    Fmt.symbol = next.moneySymbol
    view = next
    if next.strings["settingsError"] != nil { draftOrder = nil }
    if refreshing { refreshing = false }
    if let draft = draftOrder, draft == next.settings.order || draftMatches(next) {
      draftOrder = nil
    }
    if case .detail(let id) = page, next.details[id] == nil { page = .main }
    if next.gate != nil, page == .usage { page = .main }
    let width = Self.narrowWidth(tubes: next.gate == nil ? next.sources.filter { $0.fill != nil }.count : 0)
    if width != narrowWidth { narrowWidth = width }
  }

  /// Five or more tubes use the full 368pt; fewer give width back, down to 320pt, which still
  /// fits the captions, task rows and the month card in every language.
  static func narrowWidth(tubes: Int) -> CGFloat {
    switch tubes {
    case ...2: return 320
    case 3: return 332
    case 4: return 350
    default: return StatusController.narrowWidth
    }
  }

  private func draftMatches(_ next: MBView) -> Bool {
    guard let draft = draftOrder else { return false }
    return next.manage.map(\.id) == draft
  }

  func go(_ next: Page) {
    withAnimation(Motion.page) { page = next }
  }

  func refresh() {
    guard !refreshing else { return }
    refreshing = true
    Bridge.emit(["type": "refresh"])
    DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
      self?.refreshing = false
    }
  }

  var manageRows: [MBManageRow] {
    guard let view else { return [] }
    guard let draft = draftOrder else { return view.manage }
    let byId = Dictionary(uniqueKeysWithValues: view.manage.map { ($0.id, $0) })
    let ordered = Set(draft)
    return draft.compactMap { byId[$0] } + view.manage.filter { !ordered.contains($0.id) }
  }

  /// Live reorder while dragging: the dragged row takes the slot of the row it enters, so
  /// entering the next row down moves it down by one (and up likewise).
  func move(_ id: String, into target: String) {
    var order = manageRows.map(\.id)
    guard let from = order.firstIndex(of: id), let to = order.firstIndex(of: target), from != to else { return }
    order.remove(at: from)
    order.insert(id, at: to)
    withAnimation(.easeOut(duration: 0.14)) { draftOrder = order }
  }

  func moveBy(_ id: String, offset: Int) {
    var order = manageRows.map(\.id)
    guard let from = order.firstIndex(of: id) else { return }
    let to = from + offset
    guard to >= 0, to < order.count else { return }
    order.swapAt(from, to)
    withAnimation(.easeOut(duration: 0.14)) { draftOrder = order }
    commitOrder()
  }

  func commitOrder() {
    guard let draft = draftOrder else { return }
    Bridge.emitSettings(["order": draft])
  }

  func toggleHidden(_ row: MBManageRow) {
    guard let view else { return }
    var hidden = Set(view.settings.hidden)
    var shown = Set(view.settings.shown)
    if row.hidden {
      hidden.remove(row.id)
      shown.insert(row.id)
    } else {
      let visibleCount = view.manage.filter { !$0.hidden }.count
      if visibleCount <= 1 {
        shakeId = row.id
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.shakeId = nil }
        return
      }
      hidden.insert(row.id)
      shown.remove(row.id)
    }
    Bridge.emitSettings(["hidden": Array(hidden).sorted(), "shown": Array(shown).sorted()])
  }
}

// MARK: - Panel window

final class MenubarPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }
}

@MainActor
final class StatusController: NSObject, NSWindowDelegate {
  static let narrowWidth: CGFloat = 368
  private static let screenGap: CGFloat = 6
  private static let sideMargin: CGFloat = 12
  /// Screens with less visible height than this get the short layout.
  private static let shortScreenHeight: CGFloat = 1000
  /// The panel never takes more than this share of the visible height, so it reads as a
  /// menu and not a window; anything longer scrolls between the fixed header and footer.
  private static let heightShare: CGFloat = 0.86
  /// Preview mode only: forces the short layout regardless of the screen.
  var forceShort = false
  /// Preview mode only: focus moving to another app must not close the panel mid-snapshot.
  var pinned = false

  let store: MenubarStore
  private let statusItem: NSStatusItem
  private var statusAppearanceObservation: NSKeyValueObservation?
  private var panel: MenubarPanel?
  private var hosting: NSHostingView<PanelRoot>?
  private var outsideMonitor: Any?
  private var keyMonitor: Any?
  private var cancellables = Set<AnyCancellable>()
  private(set) var isOpen = false
  private var closing = false
  private var openRetries = 0
  /** True while the open animation runs; a frame set directly then would be overwritten. */
  private var openAnimating = false
  /** When a press on the status item closed the panel; that click's own action is then ignored. */
  private var closedByStatusPressAt: TimeInterval?

  init(store: MenubarStore) {
    self.store = store
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    super.init()
    if let button = statusItem.button {
      // Wallpaper can give the menu bar a different appearance from the app.
      statusAppearanceObservation = button.observe(\.effectiveAppearance, options: [.initial, .new]) { button, _ in
        MainActor.assumeIsolated {
          let dark = button.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
          button.image = Logos.statusIcon(dark: dark)
        }
      }
      button.imagePosition = .imageLeading
      button.target = self
      button.action = #selector(toggle)
      button.sendAction(on: [.leftMouseUp, .rightMouseUp])
      button.setAccessibilityLabel("Joko")
    }
    store.$view
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in self?.updateStatusTitle() }
      .store(in: &cancellables)
    store.$page
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] page in self?.layoutPanel(for: page, animated: true) }
      .store(in: &cancellables)
    store.$mainContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen else { return }
        self.layoutPanel(for: self.store.page, animated: false)
      }
      .store(in: &cancellables)
    store.$narrowWidth
      .removeDuplicates()
      .dropFirst()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen else { return }
        self.layoutPanel(for: self.store.page, animated: true)
      }
      .store(in: &cancellables)
    store.$manageContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, self.store.page == .manage else { return }
        self.layoutPanel(for: .manage, animated: true)
      }
      .store(in: &cancellables)
    store.$detailContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, case .detail = self.store.page else { return }
        self.layoutPanel(for: self.store.page, animated: true)
      }
      .store(in: &cancellables)
    store.$usageContentHeight
      .removeDuplicates()
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.isOpen, self.store.page == .usage else { return }
        self.layoutPanel(for: .usage, animated: true)
      }
      .store(in: &cancellables)
  }

  private func updateStatusTitle() {
    guard let button = statusItem.button else { return }
    let mode = store.view?.settings.statusText ?? "icon"
    let configured = (store.view?.statusTextByMode[mode] ?? nil) ?? ""
    let count = store.view?.gate == nil ? store.view?.attentionCount ?? 0 : 0
    let badge = count > 99 ? "99+" : String(count)
    let text = [count > 0 ? badge : "", configured].filter { !$0.isEmpty }.joined(separator: " · ")
    if text.isEmpty {
      button.attributedTitle = NSAttributedString(string: "")
      button.imagePosition = .imageOnly
    } else {
      button.imagePosition = .imageLeading
      button.attributedTitle = NSAttributedString(
        string: " " + text,
        attributes: [
          .font: NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold),
          .baselineOffset: 0,
        ]
      )
    }
    if let view = store.view {
      let attention = count > 0 ? store.s("activityAttentionCount", ["n": String(count)]) : ""
      button.setAccessibilityLabel(["Joko", attention, configured].filter { !$0.isEmpty }.joined(separator: ", "))
      button.toolTip = view.headlinePrimary
    }
  }

  @objc func toggle() {
    if let at = closedByStatusPressAt {
      closedByStatusPressAt = nil
      if ProcessInfo.processInfo.systemUptime - at < 0.6 { return }
    }
    isOpen ? close() : open()
  }

  func open() {
    guard !isOpen else { return }
    // Right after launch the status item may not be placed in the menu bar yet; its rect is
    // then empty or off every screen. Wait a few runloop turns before falling back.
    if statusAnchor() == nil && openRetries < 20 {
      openRetries += 1
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.open() }
      return
    }
    openRetries = 0
    isOpen = true
    closing = false
    store.panelVisible = true
    let panel = ensurePanel()
    let screen = statusAnchor()?.screen ?? NSScreen.main ?? NSScreen.screens.first
    let short = forceShort || (screen.map { $0.visibleFrame.height < Self.shortScreenHeight } ?? false)
    if store.short != short { store.short = short }
    store.page = .main
    store.fillToken += 1
    layoutPanel(for: .main, animated: false)
    let target = panel.frame
    panel.setFrame(target.offsetBy(dx: 0, dy: 6), display: false)
    panel.alphaValue = 0
    panel.makeKeyAndOrderFront(nil)
    openAnimating = true
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = 0.22
      context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
      panel.animator().alphaValue = 1
      panel.animator().setFrame(target, display: true)
    }, completionHandler: { [weak self] in
      Task { @MainActor in
        guard let self else { return }
        self.openAnimating = false
        // Opening asks main for fresh data, which often lands mid-animation and changes the
        // content height; settle on the latest frame once the animation is done.
        if self.isOpen { self.layoutPanel(for: self.store.page, animated: false) }
      }
    })
    statusItem.button?.highlight(true)
    installMonitors()
    Bridge.emit(["type": "panel", "open": true])
  }

  func close() {
    guard isOpen, let panel else { return }
    isOpen = false
    closing = true
    removeMonitors()
    statusItem.button?.highlight(false)
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = 0.16
      context.timingFunction = CAMediaTimingFunction(name: .easeIn)
      panel.animator().alphaValue = 0
    }, completionHandler: { [weak self] in
      Task { @MainActor in
        guard let self, self.closing else { return }
        panel.orderOut(nil)
        self.closing = false
        self.store.panelVisible = false
        self.store.page = .main
        self.store.draftOrder = nil
      }
    })
    Bridge.emit(["type": "panel", "open": false])
  }

  private func ensurePanel() -> MenubarPanel {
    if let panel { return panel }
    let panel = MenubarPanel(
      contentRect: NSRect(x: 0, y: 0, width: Self.narrowWidth, height: 600),
      styleMask: [.borderless, .nonactivatingPanel, .fullSizeContentView],
      backing: .buffered,
      defer: false
    )
    panel.isFloatingPanel = true
    panel.level = .popUpMenu
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = true
    panel.hidesOnDeactivate = false
    panel.isMovable = false
    panel.animationBehavior = .none
    panel.delegate = self

    let hosting = NSHostingView(rootView: PanelRoot(store: store, controller: self))
    hosting.translatesAutoresizingMaskIntoConstraints = true
    hosting.autoresizingMask = [.width, .height]
    hosting.frame = panel.contentLayoutRect
    hosting.sizingOptions = []
    panel.contentView = hosting
    self.hosting = hosting
    self.panel = panel
    return panel
  }

  /// The status button's rect on screen, or nil while the item is not placed yet.
  private func statusAnchor() -> (rect: NSRect, screen: NSScreen)? {
    guard let button = statusItem.button, let buttonWindow = button.window else { return nil }
    let rect = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
    guard rect.width > 0, rect.height > 0 else { return nil }
    let center = NSPoint(x: rect.midX, y: rect.midY)
    guard let screen = NSScreen.screens.first(where: { $0.frame.contains(center) }) else { return nil }
    return (rect, screen)
  }

  func visibleSystemStatus() -> [String: Any]? {
    guard statusItem.isVisible, let button = statusItem.button, !button.isHidden, button.toolTip != nil,
          let window = button.window, window.isVisible, let anchor = statusAnchor(),
          anchor.rect.maxY > anchor.screen.visibleFrame.maxY else { return nil }
    return ["type": "previewSystemStatus", "windowNumber": window.windowNumber,
            "title": button.attributedTitle.string, "accessibilityLabel": button.accessibilityLabel() ?? ""]
  }

  /// Keeps the panel's right edge under the status item (inside the screen) and its top just
  /// below the menu bar. Every page shares the narrow width; a detail page may grow the
  /// panel, and the usage and manage pages take their own height.
  private func targetFrame(for page: Page) -> NSRect? {
    let buttonRect: NSRect
    let screen: NSScreen
    if let anchor = statusAnchor() {
      buttonRect = anchor.rect
      screen = anchor.screen
    } else {
      // Not placed: anchor to the top-right of the main screen, where status items live.
      guard let main = NSScreen.main ?? NSScreen.screens.first else { return nil }
      screen = main
      let frame = main.frame
      buttonRect = NSRect(x: frame.maxX - store.narrowWidth / 2 - Self.sideMargin, y: main.visibleFrame.maxY, width: 0, height: 0)
    }
    let visible = screen.visibleFrame
    let top = min(buttonRect.minY, visible.maxY) - Self.screenGap
    let maxHeight = max(320, min(top - visible.minY - Self.sideMargin, (visible.height * Self.heightShare).rounded(.down)))
    let width = min(store.narrowWidth, visible.width - Self.sideMargin * 2)
    let right = min(visible.maxX - Self.sideMargin, buttonRect.midX + store.narrowWidth / 2)
    let x = max(visible.minX + Self.sideMargin, right - width)
    var natural = store.mainContentHeight > 0 ? store.mainContentHeight : 640
    if case .detail = page { natural = max(natural, store.detailContentHeight) }
    if page == .usage, store.usageContentHeight > 0 { natural = store.usageContentHeight }
    if page == .manage, store.manageContentHeight > 0 { natural = store.manageContentHeight }
    let height = min(maxHeight, natural)
    return NSRect(x: x, y: top - height, width: width, height: height)
  }

  func layoutPanel(for page: Page, animated: Bool) {
    guard let panel, isOpen, let target = targetFrame(for: page) else { return }
    if panel.frame.equalTo(target) { return }
    if openAnimating {
      // Retarget the running open animation instead of being overwritten by it.
      NSAnimationContext.runAnimationGroup { context in
        context.duration = 0.18
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        panel.animator().setFrame(target, display: true)
      }
      return
    }
    let widthChanged = abs(panel.frame.width - target.width) > 0.5
    let heightChanged = abs(panel.frame.height - target.height) > 0.5
    if animated && (widthChanged || heightChanged) && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
      NSAnimationContext.runAnimationGroup { context in
        // Width changes slide with the page; a height-only change just settles the bottom edge.
        context.duration = widthChanged ? 0.55 : 0.25
        context.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
        context.allowsImplicitAnimation = true
        panel.animator().setFrame(target, display: true)
      }
    } else {
      panel.setFrame(target, display: true)
    }
  }

  private func installMonitors() {
    removeMonitors()
    outsideMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
      Task { @MainActor in
        guard let self, !self.pinned else { return }
        // The menu bar reports a press on our own status item here too, and a quick tap may
        // never reach the item's action. Close on the press and let `toggle` skip that click.
        if self.statusAnchor()?.rect.contains(NSEvent.mouseLocation) == true {
          guard self.isOpen else { return }
          self.close()
          self.closedByStatusPressAt = ProcessInfo.processInfo.systemUptime
          return
        }
        self.close()
      }
    }
    keyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
      guard let self, self.isOpen else { return event }
      return self.handleKey(event) ? nil : event
    }
  }

  private func removeMonitors() {
    if let outsideMonitor { NSEvent.removeMonitor(outsideMonitor) }
    if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
    outsideMonitor = nil
    keyMonitor = nil
  }

  private func handleKey(_ event: NSEvent) -> Bool {
    let command = event.modifierFlags.contains(.command)
    let key = event.charactersIgnoringModifiers?.lowercased() ?? ""
    if event.keyCode == 53 {
      if store.page == .main { close() } else { store.go(.main) }
      return true
    }
    guard command else { return false }
    switch key {
    case "r":
      store.refresh()
    case "o":
      openApp()
    case ",":
      store.go(.manage)
    case "w":
      close()
    default:
      return false
    }
    return true
  }

  func openApp() {
    Bridge.emit(["type": "open-app"])
    close()
  }

  func emitAndClose(_ payload: [String: Any]) {
    Bridge.emit(payload)
    close()
  }

  func windowDidResignKey(_ notification: Notification) {
    // A press on our own status item takes focus first; its click then toggles the panel
    // closed. Closing here too would let that click reopen it.
    if let event = NSApp.currentEvent,
       event.type == .leftMouseDown || event.type == .rightMouseDown,
       let buttonWindow = statusItem.button?.window,
       event.window === buttonWindow {
      return
    }
    // Clicking another app: behave like a menu.
    if isOpen && !pinned { close() }
  }

  /// Preview mode only: open without a click so screenshots show the panel.
  /// `ready` runs once the requested page is showing, so a snapshot timed from it never
  /// captures the main page instead.
  func openForPreview(page: Page, ready: @escaping () -> Void) {
    pinned = true
    open()
    // `open` may retry until the status item is placed and then shows the main page; switch
    // pages only after it has settled.
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
      guard let self else { return }
      self.store.page = page
      self.layoutPanel(for: page, animated: false)
      ready()
    }
  }
}

// MARK: - Root

struct PanelRoot: View {
  static let radius: CGFloat = 4
  @ObservedObject var store: MenubarStore
  let controller: StatusController

  var body: some View {
    ZStack(alignment: .topTrailing) {
      if !store.panelVisible {
        // Ordered out: render nothing, so no clock or repeating animation keeps running.
      } else if let view = store.view {
        pages(view)
      } else {
        ProgressView().controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
    .background(Palette.panelSurface)
    .overlay(
      RoundedRectangle(cornerRadius: PanelRoot.radius, style: .circular)
        .strokeBorder(Palette.line, lineWidth: 1)
        .allowsHitTesting(false)
    )
    .clipShape(RoundedRectangle(cornerRadius: PanelRoot.radius, style: .circular))
    .foregroundStyle(Palette.ink)
    .environment(\.locale, Locale(identifier: store.locale))
  }

  @ViewBuilder
  private func pages(_ view: MBView) -> some View {
    ZStack(alignment: .topTrailing) {
      if store.page == .main, view.gate != nil {
        GatePage(store: store, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.asymmetric(
            insertion: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity),
            removal: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity)
          ))
      } else if store.page == .main {
        MainPage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.asymmetric(
            insertion: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity),
            removal: .offset(x: -store.narrowWidth * 0.3).combined(with: .opacity)
          ))
      }
      if case .detail(let id) = store.page, let detail = view.details[id] {
        DetailPage(store: store, detail: detail, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
      if store.page == .manage {
        ManagePage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
      if store.page == .usage {
        UsagePage(store: store, view: view, controller: controller)
          .frame(width: store.narrowWidth)
          .transition(.move(edge: .trailing).combined(with: .opacity))
      }
    }
  }
}

// MARK: - Shared pieces

struct IconButton: View {
  let systemName: String
  let label: String
  var help: String? = nil
  var rotation: Double = 0
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      Image(systemName: systemName)
        .font(.system(size: 12, weight: .medium))
        .rotationEffect(.degrees(rotation))
        .frame(width: 28, height: 28)
        .foregroundStyle(hovering ? Palette.ink : Palette.ink2)
        .background(RoundedRectangle(cornerRadius: 2).fill(hovering ? Palette.ink5 : .clear))
        .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .help(help ?? label)
    .accessibilityLabel(label)
  }
}

struct PanelActionButton: View {
  let title: String
  var shortcut: String? = nil
  var height: CGFloat = 30
  var fullWidth = false
  var disabled = false
  /// Opening Joko itself: the logo's red ">" leads the title, slides in when the panel opens,
  /// leans forward on hover and pushes on press.
  var brandMark = false
  var replayToken = 0
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    // The style draws the control; the label names the button for VoiceOver.
    Button(action: action) { Text(title) }
      .buttonStyle(PanelActionStyle(title: title, shortcut: shortcut, height: height, fullWidth: fullWidth,
                                brandMark: brandMark, hovering: hovering, replayToken: replayToken))
      .disabled(disabled)
      .opacity(disabled ? 0.4 : 1)
      .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
  }
}

private struct PanelActionStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let title: String
  let shortcut: String?
  let height: CGFloat
  let fullWidth: Bool
  let brandMark: Bool
  let hovering: Bool
  let replayToken: Int

  func makeBody(configuration: Configuration) -> some View {
    HStack(spacing: 8) {
      if brandMark {
        BrandPromptMark(replayToken: replayToken)
          .offset(x: reduceMotion ? 0 : configuration.isPressed ? 4 : hovering ? 2 : 0)
          .scaleEffect(x: !reduceMotion && configuration.isPressed ? 0.8 : 1, anchor: .trailing)
          .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
          .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hovering)
          .padding(.trailing, -2)
      }
      Text(title).font(.system(size: 12, weight: .semibold)).lineLimit(1)
      if let shortcut {
        Text(shortcut).font(.system(size: 12, weight: .medium, design: .monospaced)).opacity(0.55)
      }
    }
    .padding(.leading, brandMark ? 12 : 14)
    .padding(.trailing, 14)
    .frame(height: height)
    .frame(maxWidth: fullWidth ? .infinity : nil)
    .foregroundStyle(Palette.onInk)
    .background(RoundedRectangle(cornerRadius: 2).fill(Palette.cta))
    .contentShape(Rectangle())
    .offset(y: !reduceMotion && configuration.isPressed ? 1 : 0)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

struct BrandPromptMark: View {
  let replayToken: Int
  var body: some View {
    LogoView(svg: Logos.jokoSentinel, size: 12).accessibilityHidden(true)
  }
}

struct PanelPressStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .offset(y: !reduceMotion && configuration.isPressed ? 1 : 0)
      .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
  }
}

struct Tile<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    content
      .background(RoundedRectangle(cornerRadius: 4).fill(Palette.tile))
      .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.line, lineWidth: 0.5))
  }
}

/// The one hairline of the panel: 0.5pt in the soft `line` color. (A system `Divider` draws its
/// own darker separator, so an overlay on it only made lines heavier.)
struct Hairline: View {
  var body: some View {
    Rectangle().fill(Palette.line).frame(height: 0.5)
  }
}

/// Fixed bar above or below a scroll area; shows a hairline only while content runs under it.
struct EdgeLine: View {
  let visible: Bool
  var body: some View {
    Rectangle().fill(Palette.line).frame(height: 0.5).opacity(visible ? 1 : 0)
      .animation(Motion.quick, value: visible)
  }
}

private struct ScrollOffsetKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = nextValue() }
}

private struct ContentHeightKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// Scroll view that reports how far it is scrolled and how tall its content is.
struct TrackedScroll<Content: View>: View {
  @Binding var offset: CGFloat
  @Binding var contentHeight: CGFloat
  @ViewBuilder let content: Content
  private let space = UUID().uuidString

  var body: some View {
    GeometryReader { outer in
      ScrollView(.vertical, showsIndicators: false) {
        content
          .background(GeometryReader { inner in
            Color.clear
              .preference(key: ScrollOffsetKey.self, value: -inner.frame(in: .named(space)).minY)
              .preference(key: ContentHeightKey.self, value: inner.size.height)
          })
      }
      .coordinateSpace(name: space)
      .onPreferenceChange(ScrollOffsetKey.self) { offset = $0 }
      .onPreferenceChange(ContentHeightKey.self) { contentHeight = $0 }
      .frame(height: outer.size.height)
    }
  }
}

// MARK: - Tube

struct TubeView: View {
  let fill: Double?
  let level: String
  let reserve: Bool
  let emphasized: Bool
  /// A running task is drawing on this source: the liquid surface ripples gently.
  var active = false
  /// The pointer just came onto the tube: the liquid gives a small nudge, then settles.
  var hovered = false
  let index: Int
  let fillToken: Int
  var height: CGFloat = 104
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var shown = true
  /// Set while the opening slosh plays; the wave clock runs for every tube meanwhile.
  @State private var openedAt: Date?
  // The standing ripple of a source in use eases between levels on the wave clock itself
  // (not through SwiftUI's animator, which a per-frame clock would fight and make pop).
  @State private var rippleFrom: CGFloat = 0
  @State private var rippleGoal: CGFloat = 0
  @State private var rippleChangedAt: Date = .distantPast
  /// Keeps the clock alive while a ripple change eases in or out.
  @State private var rippleEasing = false
  /// Drawn anew every time the panel opens, so no two openings slosh the same way.
  @State private var slosh = SloshProfile.random()
  @State private var nudgedAt: Date?
  @State private var nudgeDirection: CGFloat = 1

  private static let inset: CGFloat = 3
  private static let outerRadius: CGFloat = 4
  /// Peak height of the ripple; small enough that the level still reads exactly.
  private static let rippleAmplitude: CGFloat = 1.5

  // Opening slosh. While the liquid rushes up it stays nearly flat; when it stops, inertia
  // tips the surface from side to side like a damped pendulum (first mode, one side up while
  // the other is down) with a faster, smaller second mode on top, and both decay to still.
  /// Seconds after a tube's own start at which the rising liquid has all but arrived.
  private static let arrival: Double = 0.5
  /// Edge height of the first tilt, in points, for a full tube (less when the tube is lower).
  private static let sloshTilt: CGFloat = 5.0
  /// While rising the surface only shivers this much…
  private static let riseShiver: CGFloat = 0.3
  /// …and rocks a little, quicker and far smaller than the slosh after it stops.
  private static let riseRock: CGFloat = 1.1
  private static let riseRockPeriod: Double = 0.34
  private static let sloshDuration: Double = 4.6
  /// Hover nudge: a small, short sway, a third of the opening slosh.
  private static let nudgeTilt: CGFloat = 1.7
  private static let nudgePeriod: Double = 0.72
  private static let nudgeDecay: Double = 0.5
  private static let nudgeDuration: Double = 2.2

  var body: some View {
    let wellHeight = height - Self.inset * 2
    let fraction = max(0, min(1, fill ?? 0))
    let liquid = fraction > 0 ? max(3, fraction * wellHeight) : 0
    let warn = Palette.level(level)
    ZStack {
      if fill == nil {
        RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
          .strokeBorder(Palette.ink4, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
      } else {
        RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
          .fill(Palette.tile)
        if reserve {
          HatchPattern()
            .stroke(Palette.ink4, lineWidth: 2)
            .clipShape(RoundedRectangle(cornerRadius: Self.outerRadius - Self.inset, style: .circular))
            .padding(Self.inset)
        }
        // Liquid lives in a well inset 3pt on every side; the well's rounded bottom shapes low
        // levels, so the liquid never touches the tube wall.
        VStack(spacing: 0) {
          Spacer(minLength: 0)
          surface(warn: warn)
            .frame(height: liquid)
            .scaleEffect(x: 1, y: shown ? 1 : 0.001, anchor: .bottom)
        }
        .clipShape(RoundedRectangle(cornerRadius: Self.outerRadius - Self.inset, style: .circular))
        .padding(Self.inset)
        .animation(Motion.liquid, value: liquid)
        RoundedRectangle(cornerRadius: Self.outerRadius, style: .circular)
          // The recommended tube: a 1pt secondary-gray outline, quiet enough not to read as a
          // selection; the headline names the source it marks.
          .strokeBorder(emphasized ? Palette.ink2 : Palette.ink4, lineWidth: emphasized ? 1 : 0.5)
      }
    }
    .frame(maxWidth: 40)
    .frame(height: height)
    .onChange(of: fillToken) { replay() }
    .onChange(of: active) { updateRipple() }
    .onChange(of: hovered) { _, isHovered in if isHovered { nudge() } }
    .onAppear {
      replay()
      updateRipple()
    }
  }

  /// The standing ripple at `now`, easing from where it was toward its goal.
  private func rippleLevel(at now: Date) -> CGFloat {
    let duration = rippleGoal > rippleFrom ? 0.8 : 1.4
    let p = max(0, min(1, now.timeIntervalSince(rippleChangedAt) / duration))
    let eased = CGFloat(p * p * (3 - 2 * p))
    return rippleFrom + (rippleGoal - rippleFrom) * eased
  }

  /// Surface state at `now`, including a hover nudge on top of whatever else is moving.
  private func surfaceState(at now: Date, fraction: Double) -> (ripple: CGFloat, tilt: CGFloat, second: CGFloat) {
    var state = baseSurfaceState(at: now, fraction: fraction)
    if let nudgedAt {
      let u = now.timeIntervalSince(nudgedAt)
      if u >= 0, u < Self.nudgeDuration {
        // Fuller tubes sway a little more; even a low one visibly answers the pointer.
        let m = CGFloat(0.35 + 0.65 * fraction)
        state.tilt += nudgeDirection * Self.nudgeTilt * m
          * CGFloat(exp(-u / Self.nudgeDecay) * sin(2 * .pi * u / Self.nudgePeriod))
        state.second -= nudgeDirection * Self.nudgeTilt * 0.3 * m
          * CGFloat(exp(-u / (Self.nudgeDecay * 0.7)) * sin(2 * .pi * u / (Self.nudgePeriod * 0.48)))
      }
    }
    return state
  }

  /// Surface state at `now`: wave amplitude and the side-to-side tilt, both in points.
  private func baseSurfaceState(at now: Date, fraction: Double) -> (ripple: CGFloat, tilt: CGFloat, second: CGFloat) {
    let standing = rippleLevel(at: now)
    guard let openedAt else { return (standing, 0, 0) }
    let t = now.timeIntervalSince(openedAt) - Double(index) * 0.06
    let arrival = Self.arrival + slosh.arrivalShift
    // How far the liquid climbs sets how hard it moves: a nearly full tube swings widely, a
    // low one barely does (momentum grows faster than the level).
    let momentum = CGFloat(max(0.04, pow(fraction, 1.5)))
    if t < arrival {
      // Rising: a small, quick rock that swells mid-climb and is back to level on arrival
      // (the envelope is zero at both ends), handing over smoothly to the slosh.
      let p = max(0, t) / arrival
      let rock = Self.riseRock * CGFloat(0.5 + 0.5 * fraction) * CGFloat(sin(.pi * p))
        * CGFloat(sin(2 * .pi * max(0, t) / Self.riseRockPeriod)) * slosh.direction
      return (max(standing, Self.riseShiver), rock, 0)
    }
    let s = t - arrival
    // Both modes start from zero (sin), so the surface leans away from flat smoothly the
    // moment the liquid stops rather than snapping to a lean.
    let tilt = slosh.direction * slosh.strength * Self.sloshTilt * momentum
      * CGFloat(exp(-s / slosh.decay) * sin(2 * .pi * s / slosh.period))
    let second = -slosh.direction * slosh.secondRatio * Self.sloshTilt * momentum
      * CGFloat(exp(-s / (slosh.decay * 0.7)) * sin(2 * .pi * s / (slosh.period * slosh.secondPeriodRatio)))
    let shiver = Self.riseShiver * CGFloat(exp(-s / 0.6))
    return (max(standing, shiver), tilt, second)
  }

  @ViewBuilder
  private func surface(warn: Color?) -> some View {
    let color = warn ?? Palette.liquid
    // The clock only runs for a source in use; when it stops, the amplitude eases to zero and
    // the frozen phase settles into a flat, still surface.
    TimelineView(.animation(minimumInterval: 1 / 30, paused: !(active || openedAt != nil || rippleEasing || nudgedAt != nil) || reduceMotion)) { context in
      let state = surfaceState(at: context.date, fraction: max(0, min(1, fill ?? 0)))
      LiquidSurface(
        phase: context.date.timeIntervalSinceReferenceDate * 2 * .pi / 3.6 + Double(index) * 1.3,
        amplitude: state.ripple,
        tilt: state.tilt,
        second: state.second
      )
      .fill(color)
    }
  }

  private var rippleTarget: CGFloat { active && !reduceMotion ? Self.rippleAmplitude : 0 }

  private func updateRipple() {
    // While the opening slosh plays the standing ripple waits; the slosh's end calls this.
    guard openedAt == nil, rippleTarget != rippleGoal else { return }
    let now = Date()
    let target = rippleTarget
    rippleFrom = rippleLevel(at: now)
    rippleGoal = target
    rippleChangedAt = now
    rippleEasing = true
    let duration = target > rippleFrom ? 0.8 : 1.4
    DispatchQueue.main.asyncAfter(deadline: .now() + duration + 0.1) {
      if rippleChangedAt == now { rippleEasing = false }
    }
  }

  private func nudge() {
    guard !reduceMotion, fill != nil else { return }
    let now = Date()
    // Sweeping the pointer across the row should not restart a nudge that just began.
    if let nudgedAt, now.timeIntervalSince(nudgedAt) < 0.35 { return }
    nudgeDirection = Bool.random() ? 1 : -1
    nudgedAt = now
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.nudgeDuration + 0.05) {
      if nudgedAt == now { nudgedAt = nil }
    }
  }

  private func replay() {
    guard !reduceMotion else {
      shown = true
      openedAt = nil
      rippleFrom = 0
      rippleGoal = 0
      return
    }
    let delay = Double(index) * 0.06
    let started = Date()
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) {
      shown = false
      openedAt = started
      slosh = SloshProfile.random()
      // The standing ripple restarts from still once the slosh is over.
      rippleFrom = 0
      rippleGoal = 0
    }
    DispatchQueue.main.async {
      withAnimation(Motion.liquid.delay(delay)) { shown = true }
    }
    // The slosh is over once the tilt has decayed; an active source then keeps its ripple.
    DispatchQueue.main.asyncAfter(deadline: .now() + delay + Self.arrival + 0.1 + Self.sloshDuration) {
      guard openedAt == started else { return }
      openedAt = nil
      updateRipple()
    }
  }
}

/// One opening's slosh: which way the surface first leans, how strongly, how fast it swings and
/// how quickly it dies down. Redrawn on every opening so the tubes never repeat themselves.
struct SloshProfile {
  /// +1 leans left-up first, -1 right-up first.
  var direction: CGFloat
  /// Scales the first tilt (0.8...1.15).
  var strength: CGFloat
  var period: Double
  var decay: Double
  var secondRatio: CGFloat
  var secondPeriodRatio: Double
  /// Moves the instant the liquid stops, so the tubes do not all lurch at once.
  var arrivalShift: Double

  static func random() -> SloshProfile {
    SloshProfile(
      direction: Bool.random() ? 1 : -1,
      strength: CGFloat.random(in: 0.8...1.15),
      period: Double.random(in: 0.82...1.12),
      decay: Double.random(in: 1.0...1.5),
      secondRatio: CGFloat.random(in: 0.18...0.4),
      secondPeriodRatio: Double.random(in: 0.4...0.55),
      arrivalShift: Double.random(in: -0.06...0.08)
    )
  }
}

/// Liquid with a gently waving top edge. The wave stays inside the frame (it dips at most
/// twice the amplitude below the top), and zero amplitude is a flat surface.
struct LiquidSurface: Shape {
  var phase: Double
  var amplitude: CGFloat
  /// First slosh mode: the surface leans, left edge up while the right is down (and back).
  var tilt: CGFloat = 0
  /// Second slosh mode: both edges rise while the middle sinks.
  var second: CGFloat = 0

  var animatableData: CGFloat {
    get { amplitude }
    set { amplitude = newValue }
  }

  func path(in rect: CGRect) -> Path {
    var path = Path()
    guard rect.width > 0, rect.height > 0 else { return path }
    let amp = min(amplitude, rect.height / 4)
    let wavelength = Double(rect.width) * 1.35
    func y(_ x: CGFloat) -> CGFloat {
      let k = 2 * Double.pi / wavelength
      let wave = 0.65 * sin(k * Double(x) + phase) + 0.35 * sin(1.7 * k * Double(x) - 1.3 * phase)
      // Both slosh modes average to zero across the width, so the liquid volume is unchanged;
      // the surface may rise above the nominal level (the well clips it).
      let u = Double(x / rect.width)
      let lean = Double(tilt) * (1 - 2 * u)
      let mode2 = Double(second) * cos(2 * Double.pi * u)
      return rect.minY + amp * CGFloat(1 + wave) - CGFloat(lean + mode2)
    }
    path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.minX, y: y(0)))
    let steps = 16
    for step in 1...steps {
      let x = rect.width * CGFloat(step) / CGFloat(steps)
      path.addLine(to: CGPoint(x: rect.minX + x, y: y(x)))
    }
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
    path.closeSubpath()
    return path
  }
}

struct HatchPattern: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    let step: CGFloat = 7
    var x = -rect.height
    while x < rect.width {
      path.move(to: CGPoint(x: x, y: rect.maxY))
      path.addLine(to: CGPoint(x: x + rect.height, y: rect.minY))
      x += step
    }
    return path
  }
}

// MARK: - Main page

struct MainPage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var topHeight: CGFloat = 0
  @State private var footHeight: CGFloat = 0
  @State private var viewportHeight: CGFloat = 0
  @State private var activityFilter: TaskActivityFilter?

  var body: some View {
    VStack(spacing: 0) {
      topBar
        .background(GeometryReader { g in Color.clear.onAppear { topHeight = g.size.height }.onChange(of: g.size.height) { _, h in topHeight = h } })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        content
      }
      .background(GeometryReader { g in Color.clear.onAppear { viewportHeight = g.size.height }.onChange(of: g.size.height) { _, h in viewportHeight = h } })
      EdgeLine(visible: offset + viewportHeight < contentHeight - 2)
      foot
        .background(GeometryReader { g in Color.clear.onAppear { footHeight = g.size.height }.onChange(of: g.size.height) { _, h in footHeight = h } })
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: topHeight) { report() }
    .onChange(of: footHeight) { report() }
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (topHeight + contentHeight + footHeight + 1).rounded(.up)
    if abs(store.mainContentHeight - natural) > 0.5 { store.mainContentHeight = natural }
  }

  private var topBar: some View {
    HStack(spacing: 0) {
      Wordmark().frame(height: 13)
      TimelineView(.periodic(from: .now, by: 15)) { context in
        Text(updatedText(now: context.date))
          .font(.system(size: 11))
          .foregroundStyle(Palette.ink3)
          .lineLimit(1)
          .padding(.leading, 8)
      }
      Spacer(minLength: 0)
      RefreshButton(store: store)
    }
    .padding(EdgeInsets(top: 14, leading: 18, bottom: 4, trailing: 12))
  }

  private func updatedText(now: Date) -> String {
    guard let updated = view.updatedAtMs else { return "" }
    let seconds = max(0, now.timeIntervalSince1970 - updated / 1000)
    if seconds < 60 { return store.s("updatedJustNow") }
    if seconds < 3600 { return store.s("updatedMinutes", ["n": String(Int(seconds / 60))]) }
    if seconds < 86400 { return store.s("updatedHours", ["n": String(Int(seconds / 3600))]) }
    return store.s("updatedDays", ["n": String(Int(seconds / 86400))])
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 0) {
      Headline(
        primary: view.headlinePrimary,
        secondary: view.headlineSecondary,
        alert: view.headlineAlert == true,
        short: store.short
      )
        .padding(EdgeInsets(top: store.short ? 6 : 10, leading: 20, bottom: 0, trailing: 20))

      // Only sources with a level get a tube; the rest (not read yet, pay-as-you-go) are
      // listed as quiet rows so an empty tube never stands in for missing data.
      let measured = view.sources.filter { $0.fill != nil }
      let unmeasured = view.sources.filter { $0.fill == nil }
      if !measured.isEmpty {
        Cells(store: store, cells: measured)
          .padding(.horizontal, 16)
          .padding(.top, store.short ? 10 : 14)
      }
      if !unmeasured.isEmpty {
        UnmeasuredSources(store: store, cells: unmeasured)
          .padding(.horizontal, 10)
          .padding(.top, measured.isEmpty ? 12 : 4)
      }

      if let activities = view.activities {
        activitySection(activities)
          .padding(EdgeInsets(top: 14, leading: 18, bottom: 0, trailing: 18))
      }

      Caption(title: store.s("tasks"), detail: view.taskSummary) {
        TaskTotal(tasks: view.tasks, tokenUnit: store.s("tokenUnit"), showsTokens: store.narrowWidth >= 350, replayToken: store.fillToken)
      }
      .padding(EdgeInsets(top: store.short ? 14 : 18, leading: 20, bottom: 6, trailing: 20))

      TaskList(store: store, tasks: view.tasks, controller: controller)
        .padding(.horizontal, 10)

      MonthCard(store: store, view: view)
        .padding(EdgeInsets(top: 8, leading: 12, bottom: 12, trailing: 12))
    }
    .frame(width: store.narrowWidth, alignment: .leading)
  }

  private enum TaskActivityFilter: Hashable {
    case unread, inProgress
  }

  private func activitySection(_ activities: [MBTaskActivity]) -> some View {
    let filter = activityFilter ?? (activities.contains(where: \.attention) ? .unread : .inProgress)
    let shown = activities.filter { filter == .unread ? $0.attention : !$0.attention }
    return VStack(alignment: .leading, spacing: 5) {
      Picker(store.s("activityFilter"), selection: Binding(get: { filter }, set: { activityFilter = $0 })) {
        Text(store.s("activityUnread")).tag(TaskActivityFilter.unread)
        Text(store.s("activityInProgress")).tag(TaskActivityFilter.inProgress)
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      if shown.isEmpty {
        Text(store.s(filter == .unread ? "activityNoUnread" : "activityNoInProgress"))
          .font(.system(size: 11)).foregroundStyle(Palette.ink3)
          .padding(.vertical, 5)
      }
      ForEach(shown) { activity in
        Button {
          controller.emitAndClose(["type": "open-session", "sessionId": activity.sessionId])
        } label: {
          HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 1).fill(activity.phase == "error" ? Palette.error : activity.attention ? Palette.warn : Palette.fill)
              .frame(width: 6, height: 6).padding(.top, 5).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
              Text(activity.title).font(.system(size: 12, weight: .semibold)).lineLimit(1)
              HStack(spacing: 5) {
                Text(activity.status)
                if activity.updatedAtMs > 0 {
                  Text(Date(timeIntervalSince1970: activity.updatedAtMs / 1000), style: .relative)
                }
              }
              .font(.system(size: 10)).foregroundStyle(Palette.ink3).lineLimit(1)
              if activity.preview != activity.status {
                Text(activity.preview).font(.system(size: 11)).foregroundStyle(Palette.ink3).lineLimit(2)
              }
            }
            Spacer(minLength: 0)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.vertical, 4)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
  }

  private var foot: some View {
    HStack(spacing: 6) {
      PanelActionButton(title: store.s("openApp"), shortcut: "⌘O", brandMark: true, replayToken: store.fillToken) { controller.openApp() }
      Spacer(minLength: 0)
      IconButton(systemName: "gearshape", label: store.s("settings"), help: store.s("settings") + " ⌘,") {
        store.go(.manage)
      }
    }
    .padding(EdgeInsets(top: 8, leading: 12, bottom: 12, trailing: 10))
  }
}

/// No authenticated node is connected, so only the way back to the app is shown.
struct GatePage: View {
  @ObservedObject var store: MenubarStore
  let controller: StatusController

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Wordmark().frame(height: 13)
        .padding(EdgeInsets(top: 18, leading: 18, bottom: 0, trailing: 18))

      Image(systemName: "person.crop.circle")
        .font(.system(size: 26, weight: .regular))
        .foregroundStyle(Palette.ink3)
        .accessibilityHidden(true)
        .padding(EdgeInsets(top: 22, leading: 20, bottom: 10, trailing: 20))

      Text(store.s("gateTitle"))
        .font(.system(size: 19, weight: .semibold))
        .tracking(-0.3)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityAddTraits(.isHeader)
        .padding(.horizontal, 20)

      Text(store.s("gateBody"))
        .font(.system(size: 12.5))
        .lineSpacing(2)
        .foregroundStyle(Palette.ink3)
        .fixedSize(horizontal: false, vertical: true)
        .padding(EdgeInsets(top: 6, leading: 20, bottom: 0, trailing: 20))

      HStack(spacing: 6) {
        PanelActionButton(title: store.s("openApp"), shortcut: "⌘O", brandMark: true, replayToken: store.fillToken) { controller.openApp() }
        Spacer(minLength: 0)
        IconButton(systemName: "gearshape", label: store.s("settings"), help: store.s("settings") + " ⌘,") {
          store.go(.manage)
        }
      }
      .padding(EdgeInsets(top: 20, leading: 12, bottom: 12, trailing: 10))
    }
    .frame(maxWidth: .infinity, alignment: .topLeading)
    .fixedSize(horizontal: false, vertical: true)
    .background(GeometryReader { g in
      Color.clear
        .onAppear { report(g.size.height) }
        .onChange(of: g.size.height) { _, h in report(h) }
    })
    .frame(maxHeight: .infinity, alignment: .top)
  }

  private func report(_ height: CGFloat) {
    let natural = (height + 1).rounded(.up)
    if natural > 0, abs(store.mainContentHeight - natural) > 0.5 { store.mainContentHeight = natural }
  }
}

struct Wordmark: View {
  var body: some View {
    Text("Joko").font(.system(size: 13, weight: .bold)).foregroundStyle(Palette.ink)
  }
}

/// System numbers retain the panel's compact numeric layout.
enum NumFont {
  static func font(_ size: CGFloat, _ weight: Font.Weight = .semibold) -> Font {
    .system(size: max(10, (size * 0.8).rounded()), weight: weight, design: .monospaced).monospacedDigit()
  }
  /// A pure number ("53", "$31.17", "12.5k", "98%") takes the number font. Anything that mixes
  /// in words or Chinese ("15天12时后重置", "周四 14:13", "5d 11h") stays entirely in the system
  /// font: a condensed face next to Chinese reads uneven.
  static func adaptive(_ string: String, size: CGFloat, weight: Font.Weight = .semibold, textSize: CGFloat, textWeight: Font.Weight = .medium) -> Text {
    if isPureNumber(string) { return Text(string).font(font(size, weight)) }
    return Text(string).font(.system(size: textSize, weight: textWeight)).monospacedDigit()
  }

  static func isPureNumber(_ string: String) -> Bool {
    var previousDigit = false
    var digits = 0
    for character in string {
      let isDigit = character.isNumber && character.isASCII
      let allowed = isDigit || "$¥€.,:%+-−".contains(character) || (previousDigit && "kKMB".contains(character))
      if !allowed { return false }
      if isDigit { digits += 1 }
      previousDigit = isDigit
    }
    return digits > 0
  }
}


struct RefreshButton: View {
  @ObservedObject var store: MenubarStore
  @State private var angle: Double = 0

  var body: some View {
    IconButton(systemName: "arrow.clockwise", label: store.s("refresh"), help: store.s("refresh") + " ⌘R", rotation: angle) {
      store.refresh()
    }
    .onChange(of: store.refreshing) { _, refreshing in
      guard refreshing else { return }
      withAnimation(.timingCurve(0.4, 0.1, 0.3, 1, duration: 0.9)) { angle += 360 }
    }
  }
}

struct Headline: View {
  let primary: String
  let secondary: String?
  var alert = false
  var short = false

  var body: some View {
    VStack(alignment: .leading, spacing: 1) {
      Text(primary)
        .font(.system(size: short ? 19 : 21, weight: .semibold))
        .tracking(-0.5)
        .lineSpacing(1)
      if let secondary {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          if alert {
            // Centered on the x-height of the first line, so it sits right on wrapped text too.
            RoundedRectangle(cornerRadius: 1)
              .fill(Palette.warn)
              .frame(width: 7, height: 7)
              .alignmentGuide(.firstTextBaseline) { $0[.bottom] + (short ? 1.5 : 2) }
          }
          Text(secondary)
            .font(.system(size: short ? 14.5 : 16, weight: .semibold))
            .tracking(-0.3)
            .foregroundStyle(Palette.ink3)
        }
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }
}

struct Caption<Trailing: View>: View {
  let title: String
  let detail: String
  @ViewBuilder let trailing: Trailing

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(title).font(.system(size: 12.5, weight: .semibold)).tracking(-0.1).lineLimit(1).fixedSize()
      Text(detail).font(.system(size: 11.5)).foregroundStyle(Palette.ink3).monospacedDigit().lineLimit(1)
      Spacer(minLength: 4)
      trailing
    }
  }
}

struct Cells: View {
  @ObservedObject var store: MenubarStore
  let cells: [MBCell]

  var body: some View {
    HStack(alignment: .top, spacing: cells.count > 6 ? 4 : 8) {
      ForEach(Array(cells.enumerated()), id: \.element.id) { index, cell in
        CellView(cell: cell, index: index, fillToken: store.fillToken, tubeHeight: store.short ? 82 : 104) {
          store.go(.detail(cell.id))
        }
      }
    }
  }
}

/// Sources without a level: logo, name and why there is no tube, opening the detail page.
struct UnmeasuredSources: View {
  @ObservedObject var store: MenubarStore
  let cells: [MBCell]

  var body: some View {
    VStack(spacing: 2) {
      ForEach(cells) { cell in
        UnmeasuredRow(cell: cell) { store.go(.detail(cell.id)) }
      }
    }
  }
}

struct UnmeasuredRow: View {
  let cell: MBCell
  let action: () -> Void
  @State private var hovering = false

  private var status: String {
    [cell.valueLabel, cell.when]
      .compactMap { $0 }
      .filter { !$0.isEmpty && $0 != "—" }
      .joined(separator: " · ")
  }

  var body: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        LogoView(svg: cell.logoSvg, size: 12)
          .frame(width: 24, height: 24)
          .background(RoundedRectangle(cornerRadius: 2).fill(Palette.ink5))
        Text(cell.name)
          .font(.system(size: 12.5, weight: .semibold))
          .tracking(-0.1)
          .lineLimit(1)
        Spacer(minLength: 8)
        Text(status)
          .font(.system(size: 11.5))
          .foregroundStyle(Palette.ink3)
          .lineLimit(1)
        Image(systemName: "chevron.right")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(Palette.ink4)
      }
      .padding(EdgeInsets(top: 4, leading: 10, bottom: 4, trailing: 10))
      .background(RoundedRectangle(cornerRadius: 2).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(RoundedRectangle(cornerRadius: 2))
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityLabel(cell.accessibilityLabel)
  }
}

struct CellView: View {
  let cell: MBCell
  let index: Int
  let fillToken: Int
  var tubeHeight: CGFloat = 96
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      VStack(spacing: 7) {
        valueLabel.frame(height: 22, alignment: .bottom)
        TubeView(
          fill: cell.kind == "payg" ? nil : cell.fill,
          level: cell.level,
          reserve: cell.reserve,
          emphasized: cell.emphasized,
          active: cell.active == true,
          hovered: hovering,
          index: index,
          fillToken: fillToken,
          height: tubeHeight
        )
        VStack(spacing: 4) {
          LogoView(svg: cell.logoSvg, size: 12)
          Text(cell.name)
            .font(.system(size: 10.5))
            .foregroundStyle(Palette.ink2)
            .lineLimit(1)
            .truncationMode(.tail)
        }
        NumFont.adaptive(cell.when, size: 12, weight: .medium, textSize: 10)
          .foregroundStyle(Palette.level(cell.whenLevel) ?? Palette.ink2)
          .lineLimit(1)
          .minimumScaleFactor(0.8)
          .frame(height: 15)
          .padding(.top, -4)
      }
      .padding(.top, 4)
      .padding(.bottom, 2)
      .frame(maxWidth: .infinity)
      .contentShape(Rectangle())
      .offset(y: hovering ? -3 : 0)
    }
    .buttonStyle(CellPressStyle())
    .onHover { hovering in
      withAnimation(.timingCurve(0.22, 1, 0.36, 1, duration: 0.25)) { self.hovering = hovering }
    }
    .help(cell.accessibilityLabel)
    .accessibilityLabel(cell.accessibilityLabel)
  }

  @ViewBuilder
  private var valueLabel: some View {
    if let value = cell.value {
      // The % sign uses the number font at about 60% of the value, on the same baseline.
      HStack(alignment: .firstTextBaseline, spacing: 1) {
        CountUpText(text: value, font: NumFont.font(cell.kind == "balance" ? 16 : 18), replayToken: fillToken, delay: Double(index) * 0.06)
          .lineLimit(1)
          .minimumScaleFactor(0.75)
        if let unit = cell.valueUnit {
          Text(unit).font(NumFont.font(11)).foregroundStyle(Palette.ink3)
        }
      }
      .monospacedDigit()
      .foregroundStyle(Palette.level(cell.level) ?? Palette.ink)
      .animation(Motion.quick, value: value)
    } else if let label = cell.valueLabel {
      Text(label)
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(Palette.ink2)
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .padding(.top, 3)
    }
  }
}

/// A plain number ("53", "$31.17", "$20.0k") counts up from zero each time the panel opens
/// (`replayToken`), alongside the rising liquid. The final text reserves the width, so the
/// count never shifts its neighbours; anything that is not a plain number shows as-is.
struct CountUpText: View {
  let text: String
  let font: Font
  let replayToken: Int
  var delay: Double = 0
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var progress: Double = 1

  var body: some View {
    if let parts = CountUpParts(text) {
      Text(text)
        .opacity(0)
        .modifier(CountUpModifier(progress: progress, parts: parts))
        .font(font.monospacedDigit())
        .onAppear { replay() }
        .onChange(of: replayToken) { replay() }
    } else {
      Text(text).font(font.monospacedDigit())
    }
  }

  private func replay() {
    guard !reduceMotion else { progress = 1; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { progress = 0 }
    DispatchQueue.main.async {
      withAnimation(Motion.liquid.delay(delay)) { progress = 1 }
    }
  }
}

private struct CountUpModifier: ViewModifier, Animatable {
  var progress: Double
  let parts: CountUpParts

  var animatableData: Double {
    get { progress }
    set { progress = newValue }
  }

  /// The visible count is laid out in the hidden final text's frame and inherits the same
  /// line limit and scale factor, so a long value shrinks together with its placeholder.
  func body(content: Content) -> some View {
    content.overlay(alignment: .trailing) {
      Text(parts.render(progress)).accessibilityHidden(true)
    }
  }
}

/// "$20.0k" → prefix "$", value 20.0 with one decimal, suffix "k".
struct CountUpParts: Equatable {
  let prefix: String
  let value: Double
  let decimals: Int
  let grouped: Bool
  let suffix: String

  private static let pattern = try? NSRegularExpression(pattern: "^([^0-9]*)([0-9][0-9,]*(?:\\.[0-9]+)?)([^0-9]*)$")

  init?(_ text: String) {
    let range = NSRange(text.startIndex..., in: text)
    guard let match = Self.pattern?.firstMatch(in: text, range: range),
          let prefixRange = Range(match.range(at: 1), in: text),
          let numberRange = Range(match.range(at: 2), in: text),
          let suffixRange = Range(match.range(at: 3), in: text)
    else { return nil }
    let number = String(text[numberRange])
    guard let value = Double(number.replacingOccurrences(of: ",", with: "")) else { return nil }
    prefix = String(text[prefixRange])
    suffix = String(text[suffixRange])
    self.value = value
    decimals = number.split(separator: ".").dropFirst().first?.count ?? 0
    grouped = number.contains(",")
  }

  func render(_ progress: Double) -> String {
    let current = value * max(0, min(1, progress))
    let body: String
    if grouped {
      let formatter = NumberFormatter()
      formatter.numberStyle = .decimal
      formatter.locale = Locale(identifier: "en_US")
      formatter.minimumFractionDigits = decimals
      formatter.maximumFractionDigits = decimals
      body = formatter.string(from: NSNumber(value: current)) ?? String(format: "%.\(decimals)f", current)
    } else {
      body = String(format: "%.\(decimals)f", current)
    }
    return prefix + body + suffix
  }
}

/// Pressing a source squeezes it a little, then it springs back as the detail page opens.
struct CellPressStyle: ButtonStyle {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .scaleEffect(!reduceMotion && configuration.isPressed ? 0.95 : 1)
      .animation(configuration.isPressed ? .easeOut(duration: 0.1) : .spring(response: 0.35, dampingFraction: 0.55), value: configuration.isPressed)
  }
}

// MARK: - Tasks

struct TaskTotal: View {
  let tasks: [MBTask]
  let tokenUnit: String
  /// A narrow panel keeps just the money; each task row still shows its tokens.
  var showsTokens = true
  var replayToken = 0

  /// Today's total reads larger than each task's own amount below it.
  var body: some View {
    let money = tasks.reduce(0) { $0 + $1.value }
    let tokens = tasks.reduce(0) { $0 + $1.tokens }
    // Tokens first, then the amount: the amount ends flush with the task amounts below, so the
    // two columns line up. Without tokens (a narrow panel) the amount alone sits at the right.
    HStack(alignment: .firstTextBaseline, spacing: 0) {
      if showsTokens {
        Text("\(Fmt.tokens(tokens)) \(tokenUnit) · ")
          .font(.system(size: 11.5))
          .foregroundStyle(Palette.ink3)
          .monospacedDigit()
      }
      CountUpText(text: Fmt.money(money), font: NumFont.font(19), replayToken: replayToken)
        .foregroundStyle(Palette.ink)
    }
    .lineLimit(1)
  }
}

struct TaskList: View {
  @ObservedObject var store: MenubarStore
  let tasks: [MBTask]
  let controller: StatusController

  var body: some View {
    let sorted = tasks.sorted { $0.value > $1.value }
    let total = max(0.0001, sorted.reduce(0) { $0 + $1.value })
    // A short screen keeps two rows; the rest are one click away on the usage page.
    let shown = store.short ? 2 : 3
    let top = Array(sorted.prefix(shown))
    let rest = Array(sorted.dropFirst(shown))
    VStack(spacing: 0) {
      if sorted.isEmpty {
        Text(store.s("noTasksToday"))
          .font(.system(size: 11.5))
          .foregroundStyle(Palette.ink3)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 10)
          .padding(.vertical, 4)
      }
      ForEach(top) { task in
        TaskRow(store: store, task: task, share: task.value / total) {
          controller.emitAndClose(["type": "open-session", "sessionId": task.sessionId])
        }
      }
      if !rest.isEmpty {
        MoreRow(
          label: store.s("moreTasks", ["n": String(rest.count)]),
          value: Fmt.money(rest.reduce(0) { $0 + $1.value })
        ) {
          store.usageList = .tasks
          store.go(.usage)
        }
        .padding(.horizontal, 10)
      }
    }
  }
}

struct TaskRow: View {
  @ObservedObject var store: MenubarStore
  let task: MBTask
  let share: Double
  let action: () -> Void
  @State private var hovering = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: action) {
      HStack(alignment: .center, spacing: 10) {
        TaskIcon(svg: task.logoSvg, running: task.running)
        // Two baseline-aligned lines: the amount sits on the title's baseline and the share on
        // the meta line's, so the number font and the system text read as one row.
        VStack(alignment: .leading, spacing: 0) {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(task.title)
              .font(.system(size: 12.5, weight: .semibold))
              .tracking(-0.1)
              .lineLimit(1)
              .frame(maxWidth: .infinity, alignment: .leading)
            CountUpText(text: Fmt.money(task.value), font: NumFont.font(14), replayToken: store.fillToken, delay: 0.12)
              .fixedSize()
          }
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            metaLine
              .frame(maxWidth: .infinity, alignment: .leading)
            Text("\(Int((share * 100).rounded()))%")
              .font(NumFont.font(11, .medium))
              .foregroundStyle(Palette.ink3)
              .monospacedDigit()
              .fixedSize()
          }
        }
      }
      .padding(EdgeInsets(top: 6, leading: 10, bottom: 8, trailing: 10))
      .background(alignment: .bottomLeading) { shareBar }
      .background(RoundedRectangle(cornerRadius: 2).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .help(task.title)
    .accessibilityLabel("\(task.title), \(Fmt.money(task.value))")
  }

  private var shareBar: some View {
    GeometryReader { geometry in
      // Starts under the title: 10pt inset + 28pt icon + 10pt gap.
      let width = geometry.size.width - 48 - 10
      ZStack(alignment: .leading) {
        Rectangle().fill(Palette.ink5)
        ShareFill(running: task.running && !reduceMotion).frame(width: max(4, width * share))
      }
      .frame(width: max(0, width), height: 2)
      .offset(x: 48, y: geometry.size.height - 3 - 2)
    }
  }

  @ViewBuilder
  private var metaLine: some View {
    if task.running, let started = task.startedAtMs {
      TimelineView(.periodic(from: .now, by: 1)) { context in
        HStack(spacing: 0) {
          BreathingDot(animate: !reduceMotion)
            .padding(.trailing, 5)
          Text(store.s("running") + " " + Fmt.clock(context.date.timeIntervalSince1970 - started / 1000))
            .fontWeight(.semibold)
            .foregroundStyle(Palette.ink2)
          Text(" · " + task.meta).foregroundStyle(Palette.ink3)
        }
        .font(.system(size: 10.5))
        .monospacedDigit()
        .lineLimit(1)
      }
    } else {
      Text(task.idleStatus + " · " + task.meta)
        .font(.system(size: 10.5))
        .foregroundStyle(Palette.ink3)
        .monospacedDigit()
        .lineLimit(1)
    }
  }
}

/// A task's share of today's value. While it runs, a soft highlight travels along the bar:
/// tokens are being spent right now.
struct ShareFill: View {
  let running: Bool

  var body: some View {
    if running {
      TimelineView(.animation(minimumInterval: 1 / 30)) { context in
        let t = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.8) / 1.8
        Rectangle()
          .fill(LinearGradient(
            stops: [
              .init(color: Palette.ink3, location: 0),
              .init(color: Palette.ink, location: 0.5),
              .init(color: Palette.ink3, location: 1),
            ],
            startPoint: UnitPoint(x: -1 + 2 * t, y: 0.5),
            endPoint: UnitPoint(x: 2 * t, y: 0.5)
          ))
      }
    } else {
      Rectangle().fill(Palette.ink3)
    }
  }
}

struct TaskIcon: View {
  let svg: String
  let running: Bool
  @State private var pulse = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    ZStack {
      RoundedRectangle(cornerRadius: 2).fill(Palette.tile)
      RoundedRectangle(cornerRadius: 2).strokeBorder(Palette.line, lineWidth: 0.5)
      LogoView(svg: svg, size: 13)
      if running && !reduceMotion {
        RoundedRectangle(cornerRadius: 2)
          .strokeBorder(Palette.ink3, lineWidth: 1)
          .padding(-3)
          .scaleEffect(pulse ? 1.12 : 0.92)
          .opacity(pulse ? 0 : 0.7)
          .onAppear {
            withAnimation(.easeOut(duration: 2.2).repeatForever(autoreverses: false)) { pulse = true }
          }
      }
    }
    .frame(width: 28, height: 28)
  }
}

struct BreathingDot: View {
  let animate: Bool
  var color: Color = Palette.ink2
  var size: CGFloat = 5
  @State private var dim = false

  var body: some View {
    RoundedRectangle(cornerRadius: 1)
      .fill(color)
      .frame(width: size, height: size)
      .opacity(dim ? 0.2 : 1)
      .onAppear {
        guard animate else { return }
        withAnimation(.easeInOut(duration: 0.8).repeatForever(autoreverses: true)) { dim = true }
      }
  }
}

struct MoreRow: View {
  let label: String
  let value: String
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack {
        Text(label)
        Spacer()
        Text(value + " ›").monospacedDigit()
      }
      .font(.system(size: 11.5))
      .foregroundStyle(hovering ? Palette.ink : Palette.ink3)
      .padding(.vertical, 4)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
  }
}

// MARK: - Month card

struct MonthCard: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  @State private var hovering = false

  var body: some View {
    let scope = view.settings.scope
    let data = view.usage.scopes[scope] ?? view.usage.scopes["all"]
    let last = Array((data?.daily ?? []).suffix(30))
    let days = Array(view.usage.days.suffix(30))
    let total = last.reduce(0) { $0 + $1.money.reduce(0, +) }
    Button {
      store.usageList = .models
      store.go(.usage)
    } label: {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 0) {
          Text(store.s(scope == "local" ? "monthScopeLocal" : "monthScopeAll"))
            .font(.system(size: 10.5))
            .foregroundStyle(Palette.ink3)
            .lineLimit(1)
          CountUpText(text: Fmt.money(total), font: NumFont.font(22), replayToken: store.fillToken, delay: 0.2)
            .lineLimit(1)
        }
        .fixedSize()
        UsageChart(days: days, daily: last, money: !view.moneySymbol.isEmpty, compact: true, selection: .constant(nil))
          .frame(height: 28)
        HStack(spacing: 4) {
          Text(store.s("expand")).lineLimit(1)
          Image(systemName: "arrow.up.right").font(.system(size: 8.5, weight: .semibold))
        }
        .font(.system(size: 11.5, weight: .semibold))
        .foregroundStyle(Palette.ink2)
        .fixedSize()
      }
      .padding(EdgeInsets(top: 9, leading: 12, bottom: 9, trailing: 12))
      .background(RoundedRectangle(cornerRadius: 4).fill(Palette.tile))
      .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.line, lineWidth: 0.5))
      .contentShape(RoundedRectangle(cornerRadius: 4))
      .offset(y: hovering ? -1 : 0)
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .accessibilityLabel(store.s("expandUsage"))
  }
}

// MARK: - Usage chart (Swift Charts)

struct UsagePoint: Identifiable {
  let id: String
  let date: Date
  let harness: String
  let value: Double
}

/// Harness stacking order, bottom to top: Codex, Claude Code, Pi.
let harnessOrder: [(index: Int, key: String)] = [(0, "first"), (1, "second"), (2, "other")]

struct UsageChart: View {
  let days: [String]
  let daily: [MBDaily]
  let money: Bool
  let compact: Bool
  @Binding var selection: Int?
  var axisLabels: [(Int, String)] = []

  var body: some View {
    let count = min(days.count, daily.count)
    let dates = days.suffix(count).map(Fmt.day)
    let rows = Array(daily.suffix(count))
    let points = harnessOrder.flatMap { harness in
      (0..<count).map { i in
        UsagePoint(
          id: "\(harness.key)-\(i)",
          date: dates[i],
          harness: harness.key,
          value: money ? rows[i].money[harness.index] : rows[i].tokens[harness.index]
        )
      }
    }
    let totals = (0..<count).map { i in
      money ? rows[i].money.reduce(0, +) : rows[i].tokens.reduce(0, +)
    }
    let maxTotal = max(totals.max() ?? 0, 0.0001) * 1.08
    Chart {
      ForEach(points) { point in
        AreaMark(
          x: .value("Day", point.date),
          y: .value("Value", point.value),
          stacking: .standard
        )
        .foregroundStyle(by: .value("Harness", point.harness))
        .interpolationMethod(.monotone)
      }
      ForEach(0..<count, id: \.self) { i in
        LineMark(x: .value("Day", dates[i]), y: .value("Total", totals[i]), series: .value("Series", "total"))
          .foregroundStyle(Palette.ink.opacity(0.55))
          .lineStyle(StrokeStyle(lineWidth: compact ? 1 : 1.2))
          .interpolationMethod(.monotone)
      }
      if let selection, selection < count {
        RuleMark(x: .value("Day", dates[selection]))
          .foregroundStyle(Palette.ink3)
          .lineStyle(StrokeStyle(lineWidth: 1))
        PointMark(x: .value("Day", dates[selection]), y: .value("Total", totals[selection]))
          .symbol {
            Circle()
              .fill(Palette.ink)
              .frame(width: 8, height: 8)
              .overlay(Circle().stroke(Color(nsColor: .windowBackgroundColor), lineWidth: 2))
          }
      }
    }
    .chartForegroundStyleScale([
      "second": gradient(Palette.codex),
      "first": gradient(Palette.claude),
      "other": gradient(Palette.pi),
    ])
    .chartLegend(.hidden)
    .chartYAxis(.hidden)
    .chartYScale(domain: 0...maxTotal)
    .chartXAxis {
      if compact || axisLabels.isEmpty {
        AxisMarks { _ in }
      } else {
        AxisMarks(values: axisLabels.map { dates[$0.0] }) { value in
          AxisValueLabel(anchor: .top) {
            if let date = value.as(Date.self), let label = axisLabels.first(where: { dates[$0.0] == date })?.1 {
              Text(label).font(.system(size: 10)).foregroundStyle(Palette.ink3)
            }
          }
        }
      }
    }
    .chartPlotStyle { plot in plot.clipped(antialiased: true) }
    .chartOverlay { proxy in
      if !compact {
        GeometryReader { geometry in
          Rectangle()
            .fill(Color.clear)
            .contentShape(Rectangle())
            .onContinuousHover { phase in
              switch phase {
              case .active(let location):
                guard !dates.isEmpty, let plotFrame = proxy.plotFrame else { selection = nil; return }
                let origin = geometry[plotFrame].origin
                let x = location.x - origin.x
                guard let date: Date = proxy.value(atX: x) else { return }
                let index = nearestIndex(dates: dates, to: date)
                if selection != index { selection = index }
              case .ended:
                selection = nil
              }
            }
        }
      }
    }
    .accessibilityHidden(compact)
  }

  private func gradient(_ color: Color) -> LinearGradient {
    LinearGradient(colors: [color.opacity(0.95), color.opacity(0.55)], startPoint: .top, endPoint: .bottom)
  }

  private func nearestIndex(dates: [Date], to date: Date) -> Int {
    var best = 0
    var bestDistance = Double.greatestFiniteMagnitude
    for (i, candidate) in dates.enumerated() {
      let distance = abs(candidate.timeIntervalSince(date))
      if distance < bestDistance {
        best = i
        bestDistance = distance
      }
    }
    return best
  }
}

// MARK: - Detail page

struct RingArc: Shape {
  var progress: Double
  let lineWidth: CGFloat

  var animatableData: Double {
    get { progress }
    set { progress = newValue }
  }

  /// The visible arc including both round caps spans exactly 0...progress of the circle:
  /// the stroke starts half a line width after 12 o'clock and ends half a line width early.
  /// A full ring uses butt caps so two round caps never meet; zero draws nothing.
  func path(in rect: CGRect) -> Path {
    let radius = min(rect.width, rect.height) / 2 - lineWidth / 2
    let center = CGPoint(x: rect.midX, y: rect.midY)
    guard progress > 0.0005, radius > 0 else { return Path() }
    var arc = Path()
    if progress >= 0.9995 {
      arc.addArc(center: center, radius: radius, startAngle: .degrees(-90), endAngle: .degrees(270), clockwise: false)
      return arc.strokedPath(StrokeStyle(lineWidth: lineWidth, lineCap: .butt))
    }
    let cap = Double(lineWidth / 2 / radius)
    let start = -Double.pi / 2 + cap
    let end = max(start + 0.0001, -Double.pi / 2 + 2 * Double.pi * progress - cap)
    arc.addArc(center: center, radius: radius, startAngle: .radians(start), endAngle: .radians(end), clockwise: false)
    return arc.strokedPath(StrokeStyle(lineWidth: lineWidth, lineCap: .round))
  }
}

struct RingsView: View {
  let rings: [MBRing]
  let fillToken: Int
  var size: CGFloat = 196
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var shown = true

  var body: some View {
    // Line width follows the ring size so the nested rings keep the same proportions.
    let lineWidth: CGFloat = (size * (rings.count > 1 ? 0.06 : 0.068)).rounded()
    let gap: CGFloat = 3
    ZStack {
      ForEach(Array(rings.enumerated()), id: \.offset) { index, ring in
        let inset = 3 + CGFloat(index) * (lineWidth + gap)
        ZStack {
          Circle()
            .strokeBorder(Palette.ink5, lineWidth: lineWidth)
          RingArc(progress: shown ? max(0, min(1, ring.fraction)) : 0, lineWidth: lineWidth)
            .fill(Palette.named(ring.color))
            .animation(Motion.fill.delay(Double(index) * 0.06), value: shown)
            .animation(Motion.fill, value: ring.fraction)
        }
        .padding(inset)
      }
    }
    .frame(width: size, height: size)
    .onAppear { replay() }
    .onChange(of: fillToken) { replay() }
  }

  private func replay() {
    guard !reduceMotion else { shown = true; return }
    var transaction = Transaction()
    transaction.disablesAnimations = true
    withTransaction(transaction) { shown = false }
    DispatchQueue.main.async { shown = true }
  }
}

struct DetailPage: View {
  @ObservedObject var store: MenubarStore
  let detail: MBDetail
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0
  @State private var footerHeight: CGFloat = 0

  /// Back and the action stay put; only the body between them scrolls when the screen is short.
  var body: some View {
    VStack(spacing: 0) {
    HStack(spacing: 6) {
      IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
      LogoView(svg: detail.logoSvg, size: 13)
      Text(detail.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
      Text(detail.plan).font(.system(size: 10.5, weight: .medium)).foregroundStyle(Palette.ink3).lineLimit(1)
      Spacer(minLength: 0)
    }
    .padding(EdgeInsets(top: 12, leading: 10, bottom: 10, trailing: 14))
        .background(GeometryReader { g in
          Color.clear
            .onAppear { headerHeight = g.size.height }
            .onChange(of: g.size.height) { _, h in headerHeight = h }
        })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        VStack(alignment: .leading, spacing: 0) {

        let ring: CGFloat = store.short ? 160 : 188
        ZStack {
          RingsView(rings: detail.rings, fillToken: store.fillToken, size: ring)
          VStack(spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 2) {
              CountUpText(text: detail.bigValue, font: NumFont.font((detail.bigCompact ? 48 : 68) * ring / 188, .medium), replayToken: store.fillToken)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
              if let unit = detail.bigUnit {
                Text(unit).font(NumFont.font(24 * ring / 188, .medium)).foregroundStyle(Palette.ink3)
              }
            }
            .monospacedDigit()
            .foregroundStyle(detail.bigColor.map(Palette.named) ?? Palette.ink)
            Text(detail.bigCaption).font(.system(size: 11)).foregroundStyle(Palette.ink3).lineLimit(1)
          }
          .frame(maxWidth: ring - 44)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)

        if !detail.legend.isEmpty {
          HStack(spacing: 12) {
            ForEach(detail.legend, id: \.self) { item in
              HStack(spacing: 5) {
                RoundedRectangle(cornerRadius: 1).fill(Palette.named(item.color)).frame(width: 7, height: 7)
                Text(item.label).lineLimit(1)
              }
            }
          }
          .font(.system(size: 11))
          .foregroundStyle(Palette.ink2)
          .monospacedDigit()
          .frame(maxWidth: .infinity)
          .padding(.horizontal, 16)
          .padding(.top, 10)
        }

        sayText
          .font(.system(size: 15.5, weight: .semibold))
          .tracking(-0.3)
          .lineSpacing(2)
          .fixedSize(horizontal: false, vertical: true)
          .padding(EdgeInsets(top: 14, leading: 20, bottom: 0, trailing: 20))

        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
          ForEach(Array(detail.facts.enumerated()), id: \.offset) { _, fact in
            FactCard(fact: fact).id(fact)
          }
        }
        .padding(EdgeInsets(top: 14, leading: 14, bottom: 14, trailing: 14))

        }
        .frame(width: store.narrowWidth, alignment: .leading)
      }
      // The panel may be taller than this page (it keeps the main page's height); the
      // action then follows the content instead of sinking to the bottom.
      .frame(maxHeight: contentHeight > 0 ? contentHeight : nil)
    PanelActionButton(title: detail.actionLabel, height: 32, fullWidth: true, disabled: detail.action.kind == "none") {
      var intent: [String: Any] = ["type": "detail-action", "sourceId": detail.id]
      if detail.action.kind == "new-task", let actionId = detail.action.providerId { intent["actionId"] = actionId }
      controller.emitAndClose(intent)
    }
    .padding(EdgeInsets(top: 0, leading: 14, bottom: 14, trailing: 14))
        .background(GeometryReader { g in
          Color.clear
            .onAppear { footerHeight = g.size.height }
            .onChange(of: g.size.height) { _, h in footerHeight = h }
        })
    }
    .frame(maxHeight: .infinity, alignment: .top)
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
    .onChange(of: footerHeight) { report() }
  }

  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + footerHeight + 1).rounded(.up)
    if abs(store.detailContentHeight - natural) > 0.5 { store.detailContentHeight = natural }
  }

  /// Chinese and Japanese run sentences together; other languages need a space between them.
  private var sayText: Text {
    var text = Text(detail.sayPrimary)
    if let secondary = detail.saySecondary {
      let joined = store.locale.hasPrefix("zh") || store.locale.hasPrefix("ja")
      text = text + Text((joined ? "" : " ") + secondary).foregroundColor(Palette.ink3)
    }
    return text
  }
}

struct FactCard: View {
  let fact: MBFact
  @State private var expanded = false

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let detail = fact.detail {
        Button(action: { expanded.toggle() }) {
          HStack(spacing: 4) {
            Text(fact.label).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            Image(systemName: expanded ? "chevron.up" : "info.circle")
          }
        }
        .buttonStyle(.plain)
        .font(.system(size: 10.5))
        .foregroundStyle(Palette.ink2)
        .help(detail)
      } else {
        Text(fact.label).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).lineLimit(1)
      }
      Text(fact.value)
        .font(.system(size: fact.value.count > 14 ? 12 : 15, weight: .semibold))
        .tracking(fact.value.count > 14 ? 0 : -0.3)
        .monospacedDigit()
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .padding(.top, fact.value.count > 14 ? 4 : 2)
      Text(fact.sub).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).lineLimit(fact.detail == nil ? 1 : 3).padding(.top, 1)
      if expanded, let detail = fact.detail {
        Text(detail).font(.system(size: 10.5)).foregroundStyle(Palette.ink2)
          .fixedSize(horizontal: false, vertical: true).padding(.top, 4)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(EdgeInsets(top: 9, leading: 11, bottom: 9, trailing: 11))
    .background(RoundedRectangle(cornerRadius: 4).fill(Palette.tile))
    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.line, lineWidth: 0.5))
  }
}

// MARK: - Usage page

/// Usage over 7/30/90 days at the panel's own width: one total, one chart, the harness split
/// and a short list. It slides in like a detail page instead of turning into a dashboard.
struct UsagePage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var selection: Int?
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0

  private var scope: String { view.settings.scope }
  private var scopeData: MBScopeData? { view.usage.scopes[scope] ?? view.usage.scopes["all"] }

  var body: some View {
    let data = scopeData
    let range = store.usageRange
    let days = Array(view.usage.days.suffix(range))
    let daily = Array((data?.daily ?? []).suffix(range))
    let byHarness = harnessTotals(daily)
    let total = byHarness.reduce(0, +)
    VStack(spacing: 0) {
      header
        .background(GeometryReader { g in
          Color.clear
            .onAppear { headerHeight = g.size.height }
            .onChange(of: g.size.height) { _, h in headerHeight = h }
        })
      EdgeLine(visible: offset > 2)
      // Only the body scrolls, so back and the range switch stay in reach on long task lists.
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        VStack(alignment: .leading, spacing: 0) {
          summary(days: days, daily: daily, total: total)
            .padding(.horizontal, 18)
          UsageChart(days: days, daily: daily, money: !view.moneySymbol.isEmpty, compact: false, selection: $selection)
            .frame(height: store.short ? 84 : 100)
            .padding(EdgeInsets(top: 12, leading: 18, bottom: 0, trailing: 18))
          dateRange(days: days)
            .padding(EdgeInsets(top: 4, leading: 18, bottom: 0, trailing: 18))
          harnessSplit(byHarness: byHarness, total: total)
            .padding(EdgeInsets(top: 14, leading: 18, bottom: 0, trailing: 18))
          Picker("", selection: $store.usageList) {
            Text(store.s("listModels", ["n": String(range)])).tag(UsageList.models)
            Text(store.s("listTasks")).tag(UsageList.tasks)
            if !view.usage.plans.isEmpty {
              Text(store.s("listPlans")).tag(UsageList.plans)
            }
          }
          .pickerStyle(.segmented)
          .labelsHidden()
          .controlSize(.small)
          .fixedSize()
          .padding(EdgeInsets(top: 16, leading: 14, bottom: 4, trailing: 14))
          Group {
            if store.usageList == .models {
              modelList(data?.models[String(range)] ?? [])
            } else if store.usageList == .plans {
              planList
            } else {
              taskList
            }
          }
          .padding(.horizontal, 10)
          if let note = store.usageList == .plans ? store.s("plansNote") : data?.note, !note.isEmpty {
            Text(note)
              .font(.system(size: 10.5))
              .foregroundStyle(Palette.ink3)
              .lineSpacing(2)
              .fixedSize(horizontal: false, vertical: true)
              .padding(EdgeInsets(top: 12, leading: 18, bottom: 16, trailing: 18))
          }
        }
        .frame(width: store.narrowWidth, alignment: .leading)
      }
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
    .onChange(of: store.usageRange) { selection = nil }
    .onChange(of: view.usage.plans.isEmpty) { _, empty in
      if empty && store.usageList == .plans { store.usageList = .models }
    }
  }

  /// Sizes the panel to the whole page; it only scrolls when the screen is shorter.
  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + 1).rounded(.up)
    if abs(store.usageContentHeight - natural) > 0.5 { store.usageContentHeight = natural }
  }

  private var header: some View {
    HStack(spacing: 4) {
      IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
      Text(store.s("usageTitle")).font(.system(size: 13, weight: .bold)).lineLimit(1)
      Spacer(minLength: 8)
      Picker("", selection: $store.usageRange) {
        Text(store.s("range7")).tag(7)
        Text(store.s("range30")).tag(30)
        Text(store.s("range90")).tag(90)
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .controlSize(.small)
      .fixedSize()
    }
    .padding(EdgeInsets(top: 12, leading: 10, bottom: 8, trailing: 14))
  }

  /// The total, or the hovered day's amount and its harness split.
  @ViewBuilder
  private func summary(days: [String], daily: [MBDaily], total: Double) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      if let selection, days.indices.contains(selection), daily.indices.contains(selection) {
        let row = daily[selection]
        let date = Fmt.day(days[selection])
        bigNumber(Fmt.money(row.money.reduce(0, +)))
        caption(Fmt.monthDay(date, locale: store.locale) + " " + Fmt.weekday(date, locale: store.locale))
        let present = harnessOrder.filter { row.money[$0.index] > 0 }
        caption(present.isEmpty
          ? store.s("noUsage")
          : present.map { "\(store.s("harness." + $0.key)) \(Fmt.money(row.money[$0.index]))" }.joined(separator: " · "))
      } else {
        bigNumber(Fmt.money(total))
        caption(store.s("wideCaptionMoney", ["n": String(store.usageRange)]) + " · " + store.s(scope == "local" ? "scopeLocal" : "scopeAll"))
        caption(stats(daily: daily, total: total))
      }
    }
  }

  private func bigNumber(_ text: String) -> some View {
    Text(text)
      .font(NumFont.font(34))
      .monospacedDigit()
      .lineLimit(1)
      .minimumScaleFactor(0.7)
      .contentTransition(.numericText())
      .animation(Motion.quick, value: text)
  }

  private func caption(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 11))
      .foregroundStyle(Palette.ink3)
      .monospacedDigit()
      .lineLimit(1)
      .truncationMode(.tail)
  }

  private func stats(daily: [MBDaily], total: Double) -> String {
    let range = Double(max(1, store.usageRange))
    let paid = daily.reduce(0) { $0 + $1.paid }
    let tokens = daily.reduce(0) { $0 + $1.tokens.reduce(0, +) }
    return [
      "\(store.s("dailyAverage")) \(Fmt.money(total / range))",
      "\(store.s("paid")) \(Fmt.money(paid))",
      "\(Fmt.tokens(tokens)) \(store.s("tokenUnit"))",
    ].joined(separator: " · ")
  }

  private func harnessTotals(_ daily: [MBDaily]) -> [Double] {
    var totals = [0.0, 0.0, 0.0]
    for day in daily {
      for j in 0..<3 { totals[j] += day.money[j] }
    }
    return totals
  }

  /// One thin bar and three columns: name and share above, amount below.
  @ViewBuilder
  private func harnessSplit(byHarness: [Double], total: Double) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HarnessBar(values: harnessOrder.map { ($0.key, byHarness[$0.index]) })
        .frame(height: 4)
      HStack(alignment: .top, spacing: 0) {
        ForEach(Array(harnessOrder.enumerated()), id: \.element.index) { position, harness in
          if position > 0 { Spacer(minLength: 10) }
          VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 5) {
              RoundedRectangle(cornerRadius: 1).fill(Palette.harness(harness.key)).frame(width: 6, height: 6)
              Text(store.s("harness." + harness.key)).lineLimit(1)
              Text("\(Int((byHarness[harness.index] / max(total, 0.0001) * 100).rounded()))%")
                .foregroundStyle(Palette.ink3)
            }
            .font(.system(size: 10.5))
            .foregroundStyle(Palette.ink2)
            Text(Fmt.money(byHarness[harness.index]))
              .font(NumFont.font(16))
              .padding(.leading, 11)
          }
          .monospacedDigit()
          .fixedSize()
        }
      }
    }
    .accessibilityElement(children: .combine)
  }

  /// First day on the left, "Today" on the right; hovering the chart names the exact day.
  private func dateRange(days: [String]) -> some View {
    HStack {
      if let first = days.first {
        Text(Fmt.monthDay(Fmt.day(first), locale: store.locale))
      }
      Spacer(minLength: 0)
      Text(store.s("today"))
    }
    .font(.system(size: 10))
    .foregroundStyle(Palette.ink3)
    .monospacedDigit()
    .accessibilityHidden(true)
  }

  @ViewBuilder
  private func modelList(_ models: [MBModelUsage]) -> some View {
    let rows = models.filter { view.moneySymbol.isEmpty ? $0.tokens > 0 : $0.money > 0 }
      .sorted { view.moneySymbol.isEmpty ? $0.tokens > $1.tokens : $0.money > $1.money }.prefix(5)
    VStack(spacing: 0) {
      if rows.isEmpty {
        emptyRow(store.s("noUsage"))
      }
      ForEach(Array(rows.enumerated()), id: \.offset) { _, model in
        HStack(spacing: 8) {
          RoundedRectangle(cornerRadius: 1).fill(Palette.harness(model.harness)).frame(width: 6, height: 6)
          Text(model.name).lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading)
          Text(view.moneySymbol.isEmpty ? Fmt.tokens(model.tokens) : Fmt.money(model.money)).fontWeight(.semibold)
        }
        .font(.system(size: 12))
        .monospacedDigit()
        .padding(.horizontal, 8)
        .frame(height: 26)
      }
    }
  }

  private var planList: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(Array(view.usage.plans.enumerated()), id: \.offset) { _, plan in
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(plan.name).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
            Text(plan.value).fontWeight(.semibold).monospacedDigit()
          }
          .font(.system(size: 12))
          Text(plan.label).font(.system(size: 10.5)).foregroundStyle(Palette.ink3)
          ProgressView(value: plan.fraction).progressViewStyle(.linear).tint(Palette.fill)
          HStack(spacing: 6) {
            Text(plan.sub).frame(maxWidth: .infinity, alignment: .leading)
            Text(plan.fraction.formatted(.percent.precision(.fractionLength(0))))
          }
          .font(.system(size: 10.5)).monospacedDigit().foregroundStyle(Palette.ink2)
        }
      }
    }
    .padding(.horizontal, 8)
    .padding(.top, 6)
  }

  private var taskList: some View {
    let tasks = view.tasks.sorted { $0.value > $1.value }
    return VStack(spacing: 0) {
      if tasks.isEmpty {
        emptyRow(store.s("noTasksToday"))
      }
      ForEach(tasks) { task in
        UsageTaskRow(task: task, runningLabel: store.s("running")) {
          controller.emitAndClose(["type": "open-session", "sessionId": task.sessionId])
        }
      }
    }
  }

  private func emptyRow(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 12))
      .foregroundStyle(Palette.ink3)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 8)
      .frame(height: 26)
  }
}

struct UsageTaskRow: View {
  let task: MBTask
  let runningLabel: String
  let action: () -> Void
  @State private var hovering = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        // A running task's harness dot breathes; one dot carries both facts. With Reduce
        // Motion the dot stays still, so a ring marks it as running instead.
        if task.running {
          BreathingDot(animate: !reduceMotion, color: Palette.harness(task.harness), size: 6)
            .overlay {
              if reduceMotion {
                RoundedRectangle(cornerRadius: 1).strokeBorder(Palette.harness(task.harness).opacity(0.5), lineWidth: 1.5).frame(width: 11, height: 11)
              }
            }
        } else {
          RoundedRectangle(cornerRadius: 1).fill(Palette.harness(task.harness)).frame(width: 6, height: 6)
        }
        Text(task.title).lineLimit(1).truncationMode(.tail).frame(maxWidth: .infinity, alignment: .leading)
        Text(Fmt.money(task.value)).fontWeight(.semibold)
      }
      .font(.system(size: 12))
      .monospacedDigit()
      .padding(.horizontal, 8)
      .frame(height: 26)
      .background(RoundedRectangle(cornerRadius: 2).fill(hovering ? Palette.ink5 : .clear))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .help(task.title)
    .accessibilityLabel(task.running
      ? "\(task.title), \(runningLabel), \(Fmt.money(task.value))"
      : "\(task.title), \(Fmt.money(task.value))")
  }
}

/// Capsule segments in harness order. Each segment is its own capsule, so rounding comes from
/// a single shape per segment and tiny shares keep a readable minimum width.
struct HarnessBar: View {
  let values: [(String, Double)]

  var body: some View {
    GeometryReader { geometry in
      let present = values.filter { $0.1 > 0 }
      let total = max(present.reduce(0) { $0 + $1.1 }, 0.0001)
      let gaps = CGFloat(max(0, present.count - 1)) * 2
      let available = max(0, geometry.size.width - gaps)
      let minimum: CGFloat = 6
      let raw = present.map { CGFloat($0.1 / total) * available }
      let deficit = raw.reduce(0) { $0 + max(0, minimum - $1) }
      let flexible = raw.reduce(0) { $0 + ($1 > minimum ? $1 : 0) }
      HStack(spacing: 2) {
        ForEach(Array(present.enumerated()), id: \.offset) { index, item in
          let width = raw[index] <= minimum ? minimum : raw[index] - deficit * (raw[index] / max(flexible, 0.0001))
          Rectangle().fill(Palette.harness(item.0)).frame(width: max(minimum, width))
        }
      }
    }
  }
}

// MARK: - Manage page

struct ManagePage: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  let controller: StatusController
  @State private var offset: CGFloat = 0
  @State private var contentHeight: CGFloat = 0
  @State private var headerHeight: CGFloat = 0
  @State private var dragging: String?

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 4) {
        IconButton(systemName: "chevron.left", label: store.s("back")) { store.go(.main) }
        Text(store.s("manageTitle")).font(.system(size: 13, weight: .bold)).lineLimit(1)
        Spacer(minLength: 0)
        Button { store.go(.main) } label: {
          Text(store.s("done"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Palette.onInk)
            .lineLimit(1)
            .padding(.horizontal, 12)
            .frame(height: 26)
            .background(RoundedRectangle(cornerRadius: 2).fill(Palette.cta))
        }
        .buttonStyle(PanelPressStyle())
        .keyboardShortcut(.defaultAction)
      }
      .padding(EdgeInsets(top: 12, leading: 10, bottom: 8, trailing: 14))
      .background(GeometryReader { g in
        Color.clear
          .onAppear { headerHeight = g.size.height }
          .onChange(of: g.size.height) { _, h in headerHeight = h }
      })
      EdgeLine(visible: offset > 2)
      TrackedScroll(offset: $offset, contentHeight: $contentHeight) {
        content
      }
    }
    .onChange(of: contentHeight) { report() }
    .onChange(of: headerHeight) { report() }
    .onDisappear {
      if let dragging { cancelDrag(dragging) }
    }
  }

  private func cancelDrag(_ id: String) {
    guard dragging == id else { return }
    dragging = nil
    store.draftOrder = nil
  }

  /// Sizes the panel to the whole page; it only scrolls when the screen is shorter.
  private func report() {
    guard contentHeight > 0 else { return }
    let natural = (headerHeight + contentHeight + 1).rounded(.up)
    if abs(store.manageContentHeight - natural) > 0.5 { store.manageContentHeight = natural }
  }

  private var content: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let error = view.strings["settingsError"] {
        VStack(alignment: .leading, spacing: 6) {
          Text(error).font(.system(size: 12)).foregroundStyle(Palette.error)
          Button(view.strings["retrySettings"] ?? "Retry") { Bridge.emit(["type": "retry-settings"]) }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
      }
      section(store.s("sources"), store.s("sourcesShown", [
        "a": String(view.manage.filter { !$0.hidden }.count),
        "b": String(view.manage.count),
      ]))
      sourceList

      section(store.s("statusIcon"), nil)
      StatusPreview(store: store, view: view)
        .padding(.horizontal, 12)
      // Four labels never fit one segmented row in every language; two columns always do.
      ChoiceGrid(
        label: store.s("statusIcon"),
        options: ["icon", "lowest", "today", "task"].map { ($0, store.s("statusIconMode." + $0)) },
        selected: view.settings.statusText
      ) { Bridge.emitSettings(["statusText": $0]) }
      .padding(EdgeInsets(top: 8, leading: 12, bottom: 0, trailing: 12))

      section(store.s("other"), nil)
      Tile {
        VStack(spacing: 0) {
          settingRow(store.s("lowAlert"), nil) {
            Toggle("", isOn: Binding(get: { view.settings.lowAlert }, set: { Bridge.emitSettings(["lowAlert": $0]) }))
              .toggleStyle(.switch).controlSize(.small).labelsHidden()
          }
          Hairline()
          settingRow(store.s("privacy"), nil) {
            Toggle("", isOn: Binding(get: { view.settings.privacy }, set: { Bridge.emitSettings(["privacy": $0]) }))
              .toggleStyle(.switch).controlSize(.small).labelsHidden()
          }
          Hairline()
          // The picker moves under its title when the two labels don't fit beside it.
          ViewThatFits(in: .horizontal) {
            settingRow(store.s("usageScope"), nil) { scopePicker }
            VStack(alignment: .leading, spacing: 6) {
              Text(store.s("usageScope")).font(.system(size: 12.5))
              scopePicker
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 8)
          }
          Hairline()
          settingRow(store.s("usageCurrency"), nil) {
            Picker("", selection: Binding(get: { view.settings.currency ?? "auto" }, set: { Bridge.emitSettings(["currency": $0]) })) {
              Text(store.s("currencyAuto")).tag("auto")
              Text("USD").tag("USD")
              Text("CNY").tag("CNY")
            }
            .labelsHidden().controlSize(.small)
          }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 1)
      }
      .padding(.horizontal, 12)

      Button { controller.emitAndClose(["type": "open-provider-settings"]) } label: {
        Text(store.s("manageFoot"))
          .font(.system(size: 11))
          .foregroundStyle(Palette.ink3)
          .lineSpacing(3)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
      }
      .buttonStyle(.plain)
      .padding(EdgeInsets(top: 14, leading: 18, bottom: 16, trailing: 18))
    }
    .frame(width: store.narrowWidth, alignment: .leading)
  }

  private var scopePicker: some View {
    Picker("", selection: Binding(get: { view.settings.scope }, set: { Bridge.emitSettings(["scope": $0]) })) {
      Text(store.s("scopeLocal")).tag("local")
      Text(store.s("scopeAll")).tag("all")
    }
    .pickerStyle(.segmented)
    .labelsHidden()
    .controlSize(.small)
    .fixedSize()
  }

  private func section(_ title: String, _ detail: String?) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(title).font(.system(size: 12.5, weight: .semibold)).lineLimit(1).fixedSize()
      Spacer(minLength: 0)
      if let detail {
        Text(detail).font(.system(size: 11)).foregroundStyle(Palette.ink3).monospacedDigit().lineLimit(1).truncationMode(.tail)
      }
    }
    .padding(EdgeInsets(top: 16, leading: 18, bottom: 6, trailing: 18))
  }

  private func settingRow<Control: View>(_ title: String, _ sub: String?, @ViewBuilder control: () -> Control) -> some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 1) {
        Text(title).font(.system(size: 12.5)).fixedSize(horizontal: false, vertical: true)
        if let sub {
          Text(sub).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      control()
    }
    .padding(.vertical, 8)
  }

  private var sourceList: some View {
    let rows = store.manageRows
    return Tile {
      VStack(spacing: 0) {
        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
          ManageRow(
            store: store,
            row: row,
            showDivider: index > 0,
            dragging: dragging == row.id,
            beginDrag: { dragging = row.id },
            cancelDrag: { cancelDrag(row.id) }
          )
          .onDrop(of: [.text], delegate: ReorderDropDelegate(target: row.id, store: store, dragging: $dragging))
        }
      }
      .padding(3)
    }
    .padding(.horizontal, 12)
  }
}

/// Exclusive choice laid out in two columns of equal chips; used where a segmented control
/// would be wider than the panel in some languages.
/// Two columns of mutually exclusive choices. Assistive technologies see one radio group,
/// like the segmented control it replaces, rather than four separate buttons.
struct ChoiceGrid: View {
  let label: String
  let options: [(id: String, label: String)]
  let selected: String
  let choose: (String) -> Void

  var body: some View {
    LazyVGrid(columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)], spacing: 6) {
      ForEach(options, id: \.id) { option in
        ChoiceChip(label: option.label, selected: option.id == selected) { choose(option.id) }
      }
    }
    .accessibilityRepresentation {
      Picker(label, selection: Binding(get: { selected }, set: { choose($0) })) {
        ForEach(options, id: \.id) { option in Text(option.label).tag(option.id) }
      }
      .pickerStyle(.radioGroup)
    }
  }
}

struct ChoiceChip: View {
  let label: String
  let selected: Bool
  let action: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      Text(label)
        .font(.system(size: 12, weight: selected ? .semibold : .regular))
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .frame(maxWidth: .infinity)
        .frame(height: 28)
        .padding(.horizontal, 8)
        .foregroundStyle(selected ? Palette.onInk : Palette.ink2)
        .background(
          Rectangle()
            .fill(selected ? Palette.ink : (hovering ? Palette.ink5 : Palette.tile))
        )
        .overlay(
          Rectangle()
            .strokeBorder(selected ? Color.clear : Palette.line, lineWidth: 0.5)
        )
        .contentShape(Rectangle())
    }
    .buttonStyle(PanelPressStyle())
    .onHover { hovering in withAnimation(Motion.quick) { self.hovering = hovering } }
    .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
  }
}

struct ReorderDropDelegate: DropDelegate {
  let target: String
  let store: MenubarStore
  @Binding var dragging: String?

  func dropEntered(info: DropInfo) {
    guard let id = dragging, id != target else { return }
    Task { @MainActor in
      if dragging == id { store.move(id, into: target) }
    }
  }

  func dropUpdated(info: DropInfo) -> DropProposal? { DropProposal(operation: .move) }

  func performDrop(info: DropInfo) -> Bool {
    guard let id = dragging else { return false }
    Task { @MainActor in
      guard dragging == id else { return }
      store.commitOrder()
      dragging = nil
    }
    return true
  }

  func dropExited(info: DropInfo) {}
}

struct ManageDragHandle: NSViewRepresentable {
  let id: String
  let beginDrag: () -> Void
  let cancelDrag: () -> Void

  func makeNSView(context: Context) -> Source { Source(frame: .zero) }

  func updateNSView(_ source: Source, context: Context) {
    source.id = id
    source.begin = beginDrag
    source.cancel = cancelDrag
  }

  class Source: NSView, NSDraggingSource {
    var id = ""
    var begin: () -> Void = {}
    var cancel: () -> Void = {}
    private var dragging = false

    override func mouseDragged(with event: NSEvent) {
      guard !dragging else { return }
      let pasteboard = NSPasteboardItem()
      pasteboard.setString(id, forType: .string)
      let item = NSDraggingItem(pasteboardWriter: pasteboard)
      item.setDraggingFrame(bounds, contents: NSImage(systemSymbolName: "line.3.horizontal", accessibilityDescription: nil))
      dragging = true
      begin()
      beginDraggingSession(with: [item], event: event, source: self)
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
      context == .withinApplication ? .move : []
    }

    func draggingSession(_ session: NSDraggingSession, endedAt point: NSPoint, operation: NSDragOperation) {
      dragging = false
      if operation.isEmpty { cancel() }
    }
  }
}

struct ManageRow: View {
  @ObservedObject var store: MenubarStore
  let row: MBManageRow
  let showDivider: Bool
  let dragging: Bool
  let beginDrag: () -> Void
  let cancelDrag: () -> Void
  @State private var hovering = false
  @State private var shake: CGFloat = 0

  var body: some View {
    HStack(spacing: 9) {
      Image(systemName: "line.3.horizontal")
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(Palette.ink3)
        .frame(width: 14, height: 24)
        .overlay { ManageDragHandle(id: row.id, beginDrag: beginDrag, cancelDrag: cancelDrag) }
        .accessibilityHidden(true)
      ZStack {
        RoundedRectangle(cornerRadius: 2).fill(Palette.ink5)
        LogoView(svg: row.logoSvg, size: 13)
      }
      .frame(width: 26, height: 26)
      .opacity(row.hidden ? 0.4 : 1)
      VStack(alignment: .leading, spacing: 0) {
        Text(row.title).font(.system(size: 12.5, weight: .semibold)).lineLimit(1)
        Text(row.subtitle).font(.system(size: 10.5)).foregroundStyle(Palette.ink3).lineLimit(1)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .opacity(row.hidden ? 0.4 : 1)
      Text(row.value)
        .font(.system(size: 11.5))
        .foregroundStyle(Palette.ink3)
        .monospacedDigit()
        .lineLimit(1)
        .fixedSize()
      Toggle("", isOn: Binding(get: { !row.hidden }, set: { _ in store.toggleHidden(row) }))
        .toggleStyle(.switch)
        .controlSize(.small)
        .labelsHidden()
        .offset(x: shake)
        .accessibilityLabel(store.s("showSource", ["name": row.title]))
    }
    .padding(EdgeInsets(top: 6, leading: 6, bottom: 6, trailing: 8))
    .background(RoundedRectangle(cornerRadius: 2).fill(hovering ? Palette.ink5 : .clear))
    .overlay(alignment: .top) {
      // Starts under the title: 6pt inset + 14pt handle + 9pt + 26pt logo + 9pt.
      if showDivider {
        Rectangle().fill(Palette.line).frame(height: 0.5).padding(.leading, 64).padding(.trailing, 10)
      }
    }
    .opacity(dragging ? 0.35 : 1)
    .contentShape(Rectangle())
    .onHover { hovering in withAnimation(.easeOut(duration: 0.15)) { self.hovering = hovering } }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(row.title)
    .accessibilityHint(store.s("reorderHint"))
    .accessibilityAction(named: store.s("moveUp")) { store.moveBy(row.id, offset: -1) }
    .accessibilityAction(named: store.s("moveDown")) { store.moveBy(row.id, offset: 1) }
    .contextMenu {
      Button(store.s("moveUp")) { store.moveBy(row.id, offset: -1) }
      Button(store.s("moveDown")) { store.moveBy(row.id, offset: 1) }
    }
    .onChange(of: store.shakeId) { _, id in
      guard id == row.id else { return }
      withAnimation(.easeInOut(duration: 0.06).repeatCount(4, autoreverses: true)) { shake = 4 }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { withAnimation(.easeOut(duration: 0.05)) { shake = 0 } }
    }
  }
}

/// A slice of a menu bar over a wallpaper, showing exactly what the status item will look like.
struct StatusPreview: View {
  @ObservedObject var store: MenubarStore
  let view: MBView
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let text = (view.statusTextByMode[view.settings.statusText] ?? nil) ?? ""
    let dark = colorScheme == .dark
    ZStack(alignment: .topLeading) {
      wallpaper(dark: dark)
      HStack(spacing: 4) {
        Spacer()
        Image(systemName: "wifi").font(.system(size: 12, weight: .semibold)).opacity(0.5).padding(.horizontal, 6)
        HStack(spacing: 5) {
          if let icon = Logos.statusIcon(dark: dark) {
            Image(nsImage: icon).renderingMode(.original).resizable().frame(width: 16, height: 16)
          }
          if !text.isEmpty {
            Text(text).font(.system(size: 12, weight: .semibold)).monospacedDigit().lineLimit(1).fixedSize()
          }
        }
        .padding(.horizontal, 7)
        .frame(height: 22)
        .background(RoundedRectangle(cornerRadius: 2).fill(dark ? Color.white.opacity(0.18) : Color.black.opacity(0.11)))
        .layoutPriority(1)
        TimelineView(.periodic(from: .now, by: 30)) { context in
          Text(Fmt.clockTime(context.date, locale: store.locale))
            .font(.system(size: 12, weight: .medium))
            .monospacedDigit()
            .lineLimit(1)
            .opacity(0.8)
            .padding(.horizontal, 6)
        }
      }
      .foregroundStyle(dark ? Color(white: 0.957) : Color(white: 0.063))
      .padding(.horizontal, 10)
      .frame(height: 26)
      .background(.ultraThinMaterial)
      .padding(.top, 16)
    }
    .frame(height: 68)
    .frame(maxWidth: .infinity)
    .clipShape(RoundedRectangle(cornerRadius: 4))
    .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.line, lineWidth: 0.5))
    .animation(Motion.quick, value: text)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(text.isEmpty ? "Joko" : "Joko \(text)")
  }

  private func wallpaper(dark: Bool) -> some View {
    Color(white: dark ? 0.12 : 0.94)
  }
}

// MARK: - App

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
  let store = MenubarStore()
  var controller: StatusController?
  private let decoder = JSONDecoder()

  func applicationDidFinishLaunching(_ notification: Notification) {
    controller = StatusController(store: store)
    let args = CommandLine.arguments
    if let index = args.firstIndex(of: "--preview"), index + 1 < args.count {
      startPreview(path: args[index + 1], args: args)
      return
    }
    startReadingStdin()
    Bridge.emit(["type": "ready"])
  }

  /// Development preview: render a saved view model and open the panel without main.
  private func startPreview(path: String, args: [String]) {
    guard let data = FileManager.default.contents(atPath: path) else {
      FileHandle.standardError.write(Data("menubar: preview file missing\n".utf8))
      NSApp.terminate(nil)
      return
    }
    do {
      let view = try decoder.decode(MBView.self, from: data)
      store.apply(view)
    } catch {
      FileHandle.standardError.write(Data("menubar: preview decode failed: \(error)\n".utf8))
      NSApp.terminate(nil)
      return
    }
    if args.contains("--inspect-system-status") {
      reportPreviewSystemStatus(remaining: 40)
      return
    }
    if let index = args.firstIndex(of: "--appearance"), index + 1 < args.count {
      NSApp.appearance = NSAppearance(named: args[index + 1] == "dark" ? .darkAqua : .aqua)
    }
    var page: Page = .main
    if let index = args.firstIndex(of: "--page"), index + 1 < args.count {
      let value = args[index + 1]
      if value == "usage" || value == "wide" { page = .usage }
      if value == "manage" { page = .manage }
      if value.hasPrefix("detail:") { page = .detail(String(value.dropFirst(7))) }
    }
    if args.contains("--short") { controller?.forceShort = true }
    if let index = args.firstIndex(of: "--list"), index + 1 < args.count, args[index + 1] == "tasks" {
      store.usageList = .tasks
    }
    var snapshotPath: String?
    if let index = args.firstIndex(of: "--snapshot"), index + 1 < args.count {
      snapshotPath = args[index + 1]
    }
    var snapshotDelay = 1.2
    if let index = args.firstIndex(of: "--delay"), index + 1 < args.count, let value = Double(args[index + 1]) {
      snapshotDelay = value
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
      self?.controller?.openForPreview(page: page) {
        guard let window = NSApp.windows.first(where: { $0 is MenubarPanel }) else { return }
        FileHandle.standardError.write(Data("menubar: preview window \(window.windowNumber)\n".utf8))
        guard let snapshotPath else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + snapshotDelay) {
          Self.writeSnapshot(of: window, to: snapshotPath)
          NSApp.terminate(nil)
        }
      }
    }
  }

  private func reportPreviewSystemStatus(remaining: Int) {
    if let status = controller?.visibleSystemStatus() {
      Bridge.emit(status)
      NSApp.terminate(nil)
    } else if remaining > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in
        self?.reportPreviewSystemStatus(remaining: remaining - 1)
      }
    } else {
      Bridge.emit(["type": "error", "message": "The native status item did not appear in the system menu bar."])
      NSApp.terminate(nil)
    }
  }

  /// Renders the panel into a PNG without screen recording access.
  private static func writeSnapshot(of window: NSWindow, to path: String) {
    guard let view = window.contentView else { return }
    let scale = window.backingScaleFactor
    let size = view.bounds.size
    guard let rep = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
      colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
    else { return }
    rep.size = size
    view.cacheDisplay(in: view.bounds, to: rep)
    try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
  }

  private func startReadingStdin() {
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      while let line = readLine(strippingNewline: true) {
        self?.handle(line)
      }
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  nonisolated private func handle(_ line: String) {
    guard let data = line.data(using: .utf8) else { return }
    let decoder = JSONDecoder()
    do {
      let message = try decoder.decode(MBIncoming.self, from: data)
      switch message.type {
      case "shutdown":
        DispatchQueue.main.async { NSApp.terminate(nil) }
      case "update":
        guard let view = message.view else { return }
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.store.apply(view) }
        }
      case "open":
        DispatchQueue.main.async { [weak self] in
          MainActor.assumeIsolated { self?.controller?.open() }
        }
      default:
        break
      }
    } catch {
      Bridge.emit(["type": "error", "message": "Could not decode menu bar update: \(error)"])
    }
  }
}

@main
enum MenubarHelperMain {
  static func main() {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
  }
}
