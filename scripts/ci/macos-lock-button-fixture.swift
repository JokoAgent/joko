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
  }
}
