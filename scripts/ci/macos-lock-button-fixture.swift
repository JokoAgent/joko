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
  }
}
