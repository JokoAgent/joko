import Foundation

@main
struct HoldToTalkFinalizationChecks {
  @MainActor
  static func main() async {
    guard #available(macOS 13.0, *) else { fatalError("Duration-based timeout unavailable") }
    let audio = HoldToTalkInterruption.audioInterruption.fields(now: 6, started: 5.5, touch: 5,
      tapMode: false, inWindow: true, audioReason: 1)
    precondition(NSDictionary(dictionary: audio).isEqual(to: ["source": "audioInterruption", "tapMode": false,
      "targetInWindow": true, "touchElapsedMs": 1_000, "nativeElapsedMs": 500, "audioReason": 1]))
    let detached = HoldToTalkInterruption.releaseWhileDetached.fields(now: 0, started: 1, touch: 0,
      tapMode: true, inWindow: false, audioReason: 1)
    precondition(NSDictionary(dictionary: detached).isEqual(to: ["source": "releaseWhileDetached",
      "tapMode": true, "targetInWindow": false, "nativeElapsedMs": 0]))
    let delayed = HoldToTalkInterruption.audioInterruption.fields(now: 90_000, started: 0, touch: nil,
      tapMode: false, inWindow: false, audioReason: UInt.max)
    precondition(delayed["nativeElapsedMs"] as? Int == 86_400_000 && delayed["audioReason"] == nil)
    precondition(HoldToTalkFinalization.finishWait == .milliseconds(1_500))
    var transcript = HoldToTalkTranscript(settled: "Meet ", pending: "at 5")
    var reads = 0
    let slow = Task { @MainActor in
      do {
        try await Task.sleep(for: .seconds(20))
        fatalError("Recognition was not cancelled at the deadline")
      } catch {
        transcript.pending = "late replacement"
      }
    }
    let start = ContinuousClock.now
    let partial = await HoldToTalkFinalization.finish(slow) {
      reads += 1
      return transcript
    }
    precondition(start.duration(to: .now) >= HoldToTalkFinalization.finishWait)
    await slow.value
    precondition(slow.isCancelled && transcript.pending == "late replacement")
    precondition(partial.text == "Meet at 5" && reads == 1)

    let fast = Task { @MainActor in
      transcript = HoldToTalkTranscript(settled: "Confirmed")
    }
    let complete = await HoldToTalkFinalization.finish(fast) {
      reads += 1
      return transcript
    }
    precondition(!fast.isCancelled && complete.text == "Confirmed" && reads == 2)
    print("Hold-to-talk captured pending and settled text exactly once before cancellation or after completion")
  }
}
