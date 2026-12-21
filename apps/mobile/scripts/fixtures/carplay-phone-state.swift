import Foundation

@MainActor private final class Receipts {
  var states: [String] = []
}

@main struct PhoneStateTest {
  @MainActor static func main() {
    let phone = JokoCarPlayPhoneState()
    let owner = ObjectIdentifier(phone)
    let receipts = Receipts()
    let observer = NotificationCenter.default.addObserver(
      forName: JokoCarPlayPhoneState.didChange, object: phone, queue: nil
    ) { notification in
      guard let source = notification.object as? JokoCarPlayPhoneState,
            let state = notification.userInfo?["state"] as? String else { preconditionFailure("Missing phone state") }
      precondition(ObjectIdentifier(source) == owner && source.current.rawValue == state)
      MainActor.assumeIsolated { receipts.states.append(state) }
    }
    defer { NotificationCenter.default.removeObserver(observer) }

    precondition(phone.current == .background)
    JokoCarPlayPhoneState().update(.active, for: "unrelated-phone")
    precondition(receipts.states.isEmpty)
    phone.update(.background, for: "original-phone")
    phone.update(.active, for: "original-phone")
    phone.update(.inactive, for: "original-phone")
    phone.update(.active, for: "second-phone")
    phone.update(.background, for: "original-phone")
    phone.update(nil, for: "original-phone")
    precondition(phone.current == .active)
    phone.update(.inactive, for: "second-phone")
    phone.update(.background, for: "second-phone")
    phone.update(nil, for: "second-phone")
    precondition(receipts.states == ["active", "inactive", "active", "inactive", "background"])
    precondition(phone.current == .background)
    print("Phone scene activation, aggregate ownership and disconnection passed")
  }
}
