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

  private struct ActiveSession {
    let lease: Lease
    let previous: Configuration
    let installed: Configuration
    var idle: Bool
  }

  private static let lock = NSLock()
  private static var generation: UInt64 = 0
  private static var active: ActiveSession?

  /// A real start can replace an idle prewarm. Live call, capture and playback
  /// leases keep their configuration until their own native engine stops.
  public static func acquire(
    replacing lease: Lease?, idle: Bool = false,
    configure: (AVAudioSession, Bool) throws -> Void
  ) throws -> Lease {
    lock.lock()
    defer { lock.unlock() }
    let session = AVAudioSession.sharedInstance()
    if let current = active, current.lease != lease {
      guard !idle && current.idle else {
        throw NSError(domain: "JokoAudioSession", code: 1,
          userInfo: [NSLocalizedDescriptionKey: "The audio session is in use."])
      }
      retire(current, session: session)
    }
    let starting = Configuration(session)
    let canReuse = active?.installed == starting
    let previous = canReuse ? (active?.previous ?? starting) : starting
    do {
      try configure(session, canReuse)
    } catch {
      starting.restore(session)
      throw error
    }
    generation += 1
    let next = Lease(generation: generation)
    active = ActiveSession(lease: next, previous: previous, installed: Configuration(session), idle: idle)
    return next
  }

  public static func markIdle(_ lease: Lease?) {
    lock.lock()
    defer { lock.unlock() }
    guard let lease, active?.lease == lease else { return }
    active?.idle = true
  }

  public static func release(_ lease: Lease?) {
    lock.lock()
    defer { lock.unlock() }
    guard let lease, let current = active, current.lease == lease else { return }
    retire(current, session: AVAudioSession.sharedInstance())
  }

  private static func retire(_ current: ActiveSession, session: AVAudioSession) {
    active = nil
    guard Configuration(session) == current.installed else { return }
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    current.previous.restore(session)
  }
}
