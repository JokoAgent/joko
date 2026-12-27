import ApplicationServices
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

  static func protection(roles: [String], secure: Int? = nil, unreadableParent: Int? = nil,
                         parentOverrides: [Int: Int] = [:]) -> Bool? {
    let elements = roles.indices.map { AXUIElementCreateApplication(pid_t(10_000 + $0)) }
    return handoffSecureClassification(elements[0]) { element, attribute in
      guard let index = elements.firstIndex(where: { CFEqual(element, $0) }) else { return (.invalidUIElement, nil) }
      switch attribute {
      case kAXRoleAttribute:
        return (.success, roles[index] as CFString)
      case kAXSubroleAttribute:
        return index == secure ? (.success, kAXSecureTextFieldSubrole as CFString) : (.attributeUnsupported, nil)
      case kAXParentAttribute:
        if index == unreadableParent { return (.cannotComplete, nil) }
        let parent = parentOverrides[index] ?? index + 1
        return elements.indices.contains(parent) ? (.success, elements[parent]) : (.noValue, nil)
      default:
        return (.attributeUnsupported, nil)
      }
    }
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

    let fieldLabels = ["AXTextField", "", "Password"]
    let protected = handoffControlFingerprint(fieldLabels, textField: true, secure: true)
    let visible = handoffControlFingerprint(fieldLabels, textField: true, secure: false)
    let unclassified = handoffControlFingerprint(fieldLabels, textField: true, secure: nil)
    precondition(Set([protected, visible, unclassified]).count == 3)
    precondition(handoffControlFingerprint(["AXButton", "", "Sign in"], textField: false, secure: nil) == "AXButton||Sign in")
    print("Distinguished protected, visible and unclassified text controls with the same leaf labels.")

    let nested = [kAXStaticTextRole, kAXGroupRole, kAXGroupRole, kAXTextFieldRole, kAXWindowRole, kAXApplicationRole]
    precondition(protection(roles: nested, secure: 0) == true)
    precondition(protection(roles: nested, secure: 3) == true)
    precondition(protection(roles: nested) == false)
    precondition(protection(roles: Array(nested.prefix(3))) == nil)
    precondition(protection(roles: nested, unreadableParent: 2) == nil)
    precondition(protection(roles: nested, parentOverrides: [2: 1]) == nil)
    precondition(protection(roles: Array(repeating: kAXGroupRole, count: 66) + [kAXApplicationRole]) == nil)
    print("Recognized the protected ancestor beyond two parents and required a readable application root for plain text.")

    let field = AXUIElementCreateApplication(pid)
    precondition(handoffTargetProtection(nil, pid: pid, owner: { _ in pid }, classify: { _ in false }) == nil)
    precondition(handoffTargetProtection(field, pid: pid, owner: { _ in nil }, classify: { _ in false }) == nil)
    precondition(handoffTargetProtection(field, pid: pid, owner: { _ in pid + 1 }, classify: { _ in false }) == nil)
    precondition(handoffTargetProtection(field, pid: pid, owner: { _ in pid }, classify: { _ in nil }) == nil)
    precondition(handoffTargetProtection(field, pid: pid, owner: { _ in pid }, classify: { _ in true }) == true)
    precondition(handoffTargetProtection(field, pid: pid, owner: { _ in pid }, classify: { _ in false }) == false)
    print("Required an owned accessibility element and a definite secure field verdict.")
  }
}
