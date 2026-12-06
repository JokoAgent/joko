import Foundation

private struct Configuration: Equatable {
  enum Mode: Equatable { case ambient, measurement, voiceChat, moviePlayback }
  let mode: Mode
  var bluetoothHFP = false
}

private final class AudioSession {
  var configuration = Configuration(mode: .ambient)
  var active = false
  var deactivations = 0

  func activate(_ configuration: Configuration) {
    self.configuration = configuration
    active = true
  }

  func deactivate() {
    deactivations += 1
    active = false
  }

  func coordinator() -> JokoAudioSessionOwnership<Configuration> {
    JokoAudioSessionOwnership(configuration: { self.configuration },
      restore: { self.configuration = $0 }, deactivate: deactivate)
  }
}

@main
enum PartnerAudioSessionChecks {
  private static let voice = Configuration(mode: .voiceChat, bluetoothHFP: true)
  private static let pictureInPicture = Configuration(mode: .moviePlayback)

  static func main() throws {
    try backgroundPreservesOwner(voice)
    print("Dictation background release preserves the Partner voice session and Bluetooth HFP.")
    try backgroundPreservesOwner(pictureInPicture)
    print("Dictation background release preserves the picture-in-picture playback session.")
    try keepAlivePreservesNewOwner(prewarm: false)
    try keepAlivePreservesNewOwner(prewarm: true)
    print("Expired dictation capture and prewarm leases preserve the active Partner voice session and Bluetooth HFP.")
  }

  private static func backgroundPreservesOwner(_ configuration: Configuration) throws {
    let audio = AudioSession()
    let ownership = audio.coordinator()
    let owner = try ownership.acquire(replacing: nil, idle: false) { _ in audio.activate(configuration) }
    ownership.release(nil)
    precondition(audio.deactivations == 0 && audio.active && audio.configuration == configuration)
    ownership.release(owner)
    precondition(audio.deactivations == 1 && !audio.active && audio.configuration.mode == .ambient)
  }

  private static func keepAlivePreservesNewOwner(prewarm: Bool) throws {
    let audio = AudioSession()
    let ownership = audio.coordinator()
    let dictation = try ownership.acquire(replacing: nil, idle: prewarm) { _ in
      audio.activate(Configuration(mode: .measurement))
    }
    if !prewarm { ownership.markIdle(dictation) }
    let call = try ownership.acquire(replacing: nil, idle: false) { canReuse in
      precondition(!canReuse)
      audio.activate(voice)
    }
    precondition(audio.deactivations == 1)
    ownership.markIdle(dictation)
    ownership.release(dictation)
    precondition(audio.deactivations == 1 && audio.active && audio.configuration == voice)
    for idle in [true, false] {
      do {
        _ = try ownership.acquire(replacing: dictation, idle: idle) { _ in
          preconditionFailure("Dictation attempted to configure an active call.")
        }
        preconditionFailure("Dictation acquired an active call's session.")
      } catch let error as NSError {
        precondition(error.domain == "JokoAudioSession" && error.code == 1)
      }
    }
    precondition(audio.deactivations == 1 && audio.active && audio.configuration == voice)
    ownership.release(call)
    precondition(audio.deactivations == 2 && !audio.active && audio.configuration.mode == .ambient)
  }
}
