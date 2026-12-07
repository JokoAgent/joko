import CoreGraphics
import Foundation

@main
struct MacOSInputWindowOwnershipFixture {
  static func window(_ id: CGWindowID, pid: Int32, bounds: CGRect, opacity: Double = 1) -> [String: Any] {
    [
      kCGWindowNumber as String: NSNumber(value: id),
      kCGWindowOwnerPID as String: NSNumber(value: pid),
      kCGWindowLayer as String: 0,
      kCGWindowBounds as String: bounds.dictionaryRepresentation,
      kCGWindowAlpha as String: opacity,
    ]
  }

  static func main() {
    let bounds = CGRect(x: 0, y: 0, width: 300, height: 200)
    let frame: [Double] = [0, 0, 300, 200]
    let point = CGPoint(x: 100, y: 100)
    let pid: Int32 = 50
    let target: CGWindowID = 30
    let selected = window(target, pid: pid, bounds: bounds)
    let sibling = window(31, pid: pid, bounds: bounds.offsetBy(dx: 20, dy: 20))
    let otherApp = window(32, pid: 51, bounds: bounds)

    precondition(handoffWindowIDMatching([sibling, selected], pid: pid, frame: frame) == target)
    precondition(handoffWindowIDMatching([otherApp, selected], pid: pid, frame: frame) == target)
    precondition(handoffWindowIDMatching([window(31, pid: pid, bounds: bounds), selected], pid: pid, frame: frame) == nil)
    precondition(handoffWindowIDMatching([sibling], pid: pid, frame: frame) == nil)
    print("Resolved the original window and rejected an ambiguous same-application frame.")

    precondition(handoffTopWindowMatches([selected, sibling], pid: pid, window: target, point: point))
    precondition(!handoffTopWindowMatches([sibling, selected], pid: pid, window: target, point: point))
    precondition(!handoffTopWindowMatches([otherApp, selected], pid: pid, window: target, point: point))
    precondition(!handoffTopWindowMatches([selected], pid: pid, window: target, point: CGPoint(x: 350, y: 210)))
    let transparent = window(33, pid: 51, bounds: bounds, opacity: 0)
    precondition(handoffTopWindowMatches([transparent, selected], pid: pid, window: target, point: point))
    print("Accepted only the selected window at the input point through the front-to-back window list.")

    var sentReturns = 0
    precondition(!handoffSendReturn(windowTakesKeys: false, fieldIsFocused: true) { sentReturns += 1 })
    precondition(!handoffSendReturn(windowTakesKeys: true, fieldIsFocused: false) { sentReturns += 1 })
    precondition(sentReturns == 0)
    precondition(handoffSendReturn(windowTakesKeys: true, fieldIsFocused: true) { sentReturns += 1 })
    precondition(sentReturns == 1)
    print("Sent Return only when the original window and field were still focused.")
  }
}
