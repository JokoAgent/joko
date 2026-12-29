import ApplicationServices

@main
struct ConsoleLockButtonFixture {
  static func main() {
    precondition(ConsoleLockButton.accepts(type: 14, subtype: 16, physical: true, unlocked: true))
    precondition(!ConsoleLockButton.accepts(type: 14, subtype: 8, physical: true, unlocked: true))
    precondition(!ConsoleLockButton.accepts(type: 10, subtype: 16, physical: true, unlocked: true))
    precondition(!ConsoleLockButton.accepts(type: 14, subtype: 16, physical: false, unlocked: true))
    precondition(!ConsoleLockButton.accepts(type: 14, subtype: 16, physical: true, unlocked: false))
    var gate = ConsoleLockButton()
    precondition(gate.begin(at: 0) == 1)
    precondition(gate.begin(at: 0.1) == nil)
    gate.acknowledge(1, at: 0.2)
    precondition(!gate.pending && gate.begin(at: 0.5) == nil)
    precondition(gate.begin(at: 1.5) == 2)
    gate.acknowledge(1, at: 1.6)
    precondition(gate.pending && !gate.expired(at: 3.49))
    precondition(gate.begin(at: 3.49) == nil)
    gate.acknowledge(2, at: 3.5)
    precondition(gate.pending && gate.expired(at: 3.5))
    print("Physical lock button, duplicate taps, stale acknowledgements and fallback deadline verified.")
    var keyboard = RemoteKeyboardModifiers()
    precondition(keyboard.updateCapsLock(true) == true)
    precondition(keyboard.updateCapsLock(true) == nil)
    precondition(keyboard.updateCapsLock(false) == nil)
    precondition(keyboard.flags([]).contains(.maskAlphaShift))
    precondition(keyboard.updateCapsLock(true) == false)
    precondition(keyboard.updateCapsLock(false) == nil)
    let right = keyboard.flags([54, 60, 61, 62])
    precondition(right.contains([.maskCommand, .maskShift, .maskAlternate, .maskControl]))
    precondition(right.rawValue & 0x207f == 0x2054)
    let left = keyboard.flags([55, 56, 58, 59], metadata: right)
    precondition(left.rawValue & 0x207f == 0x002b)
    precondition(keyboard.flags([], metadata: left).isEmpty)
    print("Remote left and right modifier flags, stale metadata and Caps Lock edges verified.")
    let layout: [Character: RemoteTextSequence.Stroke] = [
      "a": .init(key: 0, modifiers: []), "A": .init(key: 0, modifiers: [56]),
      "å": .init(key: 0, modifiers: [58]), "\r\n": .init(key: 36, modifiers: [])
    ]
    var budget = 18
    let plan = RemoteTextSequence.plan("AAå\r\n", layout: layout, held: [54, 60], capsLock: true, budget: &budget)
    let expected: [RemoteTextSequence.Action] = [
      .key(54, false), .key(60, false), .caps(false), .key(56, true),
      .key(0, true), .key(0, false), .key(0, true), .key(0, false),
      .key(56, false), .key(58, true), .key(0, true), .key(0, false),
      .key(58, false), .key(36, true), .key(36, false), .caps(true), .key(54, true), .key(60, true)
    ]
    precondition(plan == expected && budget == 0)
    precondition(RemoteTextSequence.plan("a", layout: layout, held: [], capsLock: false, budget: &budget) == nil)
    budget = 500
    precondition(RemoteTextSequence.plan("a☃", layout: layout, held: [], capsLock: false, budget: &budget) == nil)
    precondition(RemoteTextSequence.plan("a", layout: layout, held: [0], capsLock: false, budget: &budget) == nil)
    let full = String(repeating: "a", count: 250)
    precondition(RemoteTextSequence.plan(full, layout: layout, held: [], capsLock: true, budget: &budget) == nil)
    precondition(budget == 500)
    precondition(RemoteTextSequence.plan(full, layout: layout, held: [], capsLock: false, budget: &budget)?.count == 500)
    precondition(budget == 0)
    var sent: [RemoteTextSequence.Action] = []
    let completed = RemoteTextSequence.deliver(expected, current: { sent.count < 4 }, send: { sent.append($0) })
    precondition(!completed && sent == Array(expected.prefix(4)))
    precondition(keyboard.updateCapsLock(true) == true)
    keyboard.setTextCapsLock(false)
    precondition(!keyboard.flags([]).contains(.maskAlphaShift))
    keyboard.setTextCapsLock(true)
    precondition(keyboard.updateCapsLock(true) == nil && keyboard.flags([]).contains(.maskAlphaShift))
    print("Screen Sharing physical text, complete batch budget, modifier restoration and focus retirement verified.")
  }
}
