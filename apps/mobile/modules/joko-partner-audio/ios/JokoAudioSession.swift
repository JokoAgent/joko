import AVFoundation

public enum JokoAudioSession {
  public struct Lease: Equatable {
    fileprivate let generation: UInt64
  }

  private struct Configuration: Equatable {
    let category: AVAudioSession.Category
    let mode: AVAudioSession.Mode
    let options: AVAudioSession.CategoryOptions
    let allowsRecordingHaptics: Bool

    init(_ session: AVAudioSession) {
      category = session.category
      mode = session.mode
      options = session.categoryOptions
      allowsRecordingHaptics = session.allowHapticsAndSystemSoundsDuringRecording
    }

    func restore(_ session: AVAudioSession) {
      if session.category != category || session.mode != mode || session.categoryOptions != options {
        try? session.setCategory(category, mode: mode, options: options)
      }
      if session.allowHapticsAndSystemSoundsDuringRecording != allowsRecordingHaptics {
        try? session.setAllowHapticsAndSystemSoundsDuringRecording(allowsRecordingHaptics)
      }
    }
  }

  private static let ownership = JokoAudioSessionOwnership(
    configuration: { Configuration(AVAudioSession.sharedInstance()) },
    restore: { $0.restore(AVAudioSession.sharedInstance()) },
    deactivate: { _ = try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
  )

  /// A real start can replace an idle prewarm. Live call, capture and playback
  /// leases keep their configuration until their own native engine stops.
  public static func acquire(
    replacing lease: Lease?, idle: Bool = false,
    configure: (AVAudioSession, Bool) throws -> Void
  ) throws -> Lease {
    let generation = try ownership.acquire(replacing: lease?.generation, idle: idle) { canReuse in
      try configure(AVAudioSession.sharedInstance(), canReuse)
    }
    return Lease(generation: generation)
  }

  public static func markIdle(_ lease: Lease?) {
    ownership.markIdle(lease?.generation)
  }

  public static func release(_ lease: Lease?) {
    ownership.release(lease?.generation)
  }
}
