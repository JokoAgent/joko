import AVFoundation
import NaturalLanguage

/// Speech never activates the application's microphone or changes its audio session.
@MainActor
final class CarPlayReader: NSObject, AVSpeechSynthesizerDelegate {
  private let synthesizer = AVSpeechSynthesizer()
  private var pending: (utterance: AVSpeechUtterance, complete: () -> Void)?

  func play(_ text: String, completion: @escaping () -> Void) {
    stop()
    let utterance = AVSpeechUtterance(string: String(text.prefix(50)))
    if let language = NLLanguageRecognizer.dominantLanguage(for: utterance.speechString) {
      let locale: String
      switch language {
      case .simplifiedChinese: locale = "zh-CN"
      case .traditionalChinese: locale = "zh-TW"
      default: locale = language.rawValue
      }
      utterance.voice = AVSpeechSynthesisVoice(language: locale)
    }
    synthesizer.delegate = self
    synthesizer.usesApplicationAudioSession = false
    pending = (utterance, completion)
    synthesizer.speak(utterance)
  }

  func stop() {
    guard pending != nil else { return }
    pending = nil
    synthesizer.stopSpeaking(at: .immediate)
  }

  private func finish(_ utterance: AVSpeechUtterance) {
    guard let delivery = pending, delivery.utterance === utterance else { return }
    pending = nil
    delivery.complete()
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    Task { @MainActor [weak self] in self?.finish(utterance) }
  }

  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    Task { @MainActor [weak self] in self?.finish(utterance) }
  }
}
