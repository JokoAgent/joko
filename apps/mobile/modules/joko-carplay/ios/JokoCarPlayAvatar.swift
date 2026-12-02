import UIKit

enum JokoCarPlayAvatar {
  enum ActionButtonKind { case start, mute, unmute, endCall, retry }

  static func signature(for row: [String: String]) -> String {
    ["id", "name", "avatarEmoji", "avatarText", "avatarUri", "hostOnline"].map { row[$0] ?? "" }.joined(separator: "\u{1f}")
  }

  private static func symbol(_ name: String, _ size: CGFloat) -> UIImage {
    UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: .medium)) ?? UIImage()
  }

  static func actionButtonImage(kind: ActionButtonKind, scale: CGFloat) -> UIImage {
    let name: String
    switch kind {
    case .start: name = "phone.fill"
    case .endCall: name = "phone.down.fill"
    case .mute: name = "mic.slash.fill"
    case .unmute: name = "mic.fill"
    case .retry: name = "arrow.clockwise"
    }
    return symbol(name, 22)
  }

  static func navBarMuteImage(muted: Bool, scale: CGFloat) -> UIImage { symbol(muted ? "mic.slash.fill" : "mic.fill", 18) }
  static func navBarRefreshImage(scale: CGFloat) -> UIImage { symbol("arrow.clockwise", 18) }
  static func selectedAccessoryImage(scale: CGFloat) -> UIImage { symbol("checkmark", 16) }

  static func listItemImage(for row: [String: String], maxSize: CGSize, scale: CGFloat, showPresence: Bool = true) -> UIImage {
    let side = max(20, min(maxSize.width, maxSize.height, 48))
    let bounds = CGRect(x: 0, y: 0, width: side, height: side)
    let format = UIGraphicsImageRendererFormat()
    format.scale = max(1, scale)
    return UIGraphicsImageRenderer(size: bounds.size, format: format).image { _ in
      if let url = JokoCarPlayAvatarPath.validatedLocalFileURL(for: row["avatarUri"]),
         let picture = UIImage(contentsOfFile: url.path) { picture.draw(in: bounds); return }
      let text = (row["avatarEmoji"] ?? row["avatarText"] ?? String((row["name"] ?? "?").prefix(1))) as NSString
      let attributes: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: side * 0.62, weight: .semibold), .foregroundColor: UIColor.label]
      let size = text.size(withAttributes: attributes)
      text.draw(at: CGPoint(x: (side - size.width) / 2, y: (side - size.height) / 2), withAttributes: attributes)
    }
  }

  static func voiceStateImage(for row: [String: String]?, state: String, muted: Bool, reason: String,
                              style: UIUserInterfaceStyle, scale: CGFloat) -> UIImage {
    if let row { return listItemImage(for: row, maxSize: CGSize(width: 48, height: 48), scale: scale) }
    return symbol(muted ? "mic.slash" : "waveform", 28)
  }
}
