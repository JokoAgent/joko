// Adapted for Joko. See third-party/hold-to-talk/NOTICE and LICENSE.
import Foundation

struct HoldToTalkTranscript: Equatable, Sendable {
  var settled = ""
  var pending = ""
  var text: String { settled + pending }
}

@available(macOS 13.0, iOS 16.0, *)
@MainActor
final class HoldToTalkFinalization {
  static let finishWait: Duration = .milliseconds(1_500)

  // Capture the transcript on the same actor turn that wins the race. Cancellation
  // may wake the recognizer before the caller of finish gets to run again.
  static func finish(_ work: Task<Void, Never>, read: @escaping @MainActor () -> HoldToTalkTranscript) async -> HoldToTalkTranscript {
    await withCheckedContinuation { continuation in
      let first = HoldToTalkFinalization()
      first.resolve = { continuation.resume(returning: read()) }
      let timer = Task { @MainActor in
        guard (try? await Task.sleep(for: finishWait)) != nil, first.capture() else { return }
        work.cancel()
      }
      Task { @MainActor in
        await work.value
        if first.capture() { timer.cancel() }
      }
    }
  }

  private var resolve: (() -> Void)?

  private func capture() -> Bool {
    guard let resolve else { return false }
    self.resolve = nil
    resolve()
    return true
  }
}
