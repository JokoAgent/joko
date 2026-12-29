import Foundation

@main
struct HoldToTalkFinalizationChecks {
  @MainActor
  static func main() async {
    guard #available(macOS 13.0, *) else { fatalError("Duration-based timeout unavailable") }
    let cancelled = HoldToTalkInterruption.touchCancelled
    precondition(cancelled.canContinueHandsFree(tapMode: false, closing: false, activeTarget: true))
    precondition(!cancelled.canContinueHandsFree(tapMode: true, closing: false, activeTarget: true))
    precondition(!cancelled.canContinueHandsFree(tapMode: false, closing: true, activeTarget: true))
    precondition(!cancelled.canContinueHandsFree(tapMode: false, closing: false, activeTarget: false))
    for source: HoldToTalkInterruption in [.gestureCancelled, .gestureFailed, .windowDetached, .windowChanged,
        .releaseWhileDetached, .appBackground, .audioInterruption] {
      precondition(!source.canContinueHandsFree(tapMode: false, closing: false, activeTarget: true))
    }
    var metrics = HoldToTalkTouchMetrics(started: 5, origin: CGPoint(x: 44, y: 80), window: CGSize(width: 430, height: 932))
    metrics.record(CGPoint(x: 47, y: 84), radius: 11.6, count: 2)
    metrics.record(CGPoint(x: 44.2, y: 81.6), radius: 3, count: 1)
    let audio = HoldToTalkInterruption.audioInterruption.fields(now: 6, started: 5.5, touch: metrics,
      tapMode: false, inWindow: true, audioReason: 1)
    precondition(NSDictionary(dictionary: audio).isEqual(to: ["source": "audioInterruption", "tapMode": false,
      "touchX": 44, "touchY": 82, "touchTravel": 5, "touchRadius": 12, "touchCount": 2, "windowWidth": 430, "windowHeight": 932,
      "targetInWindow": true, "touchElapsedMs": 1_000, "nativeElapsedMs": 500, "audioReason": 1]))
    metrics.record(CGPoint(x: -10, y: 70_000), radius: 1.1, count: 99)
    precondition(metrics.fields["touchX"] == 0 && metrics.fields["touchY"] == 65_535 && metrics.fields["touchCount"] == 64)
    metrics.record(CGPoint(x: CGFloat.nan, y: 0), radius: 1, count: 1)
    precondition(metrics.fields.isEmpty)
    let detached = HoldToTalkInterruption.releaseWhileDetached.fields(now: 0, started: 1, touch: metrics,
      tapMode: true, inWindow: false, audioReason: 1)
    precondition(NSDictionary(dictionary: detached).isEqual(to: ["source": "releaseWhileDetached",
      "tapMode": true, "targetInWindow": false, "nativeElapsedMs": 0]))
    let delayed = HoldToTalkInterruption.audioInterruption.fields(now: 90_000, started: 0, touch: nil,
      tapMode: false, inWindow: false, audioReason: UInt.max)
    precondition(delayed["nativeElapsedMs"] as? Int == 86_400_000 && delayed["audioReason"] == nil)
    print("hold cancellation resumes only on an active target, with bounded touch metrics")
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
