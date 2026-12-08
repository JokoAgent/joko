#if os(watchOS)
import AVFoundation
import Foundation

final class WatchVoiceAudioEngine {
  var onCapturedFrame: ((Data, Double) -> Void)?

  private let engine = AVAudioEngine()
  private let playerNode = AVAudioPlayerNode()
  private let format16k = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
  private var currentGeneration: UInt32 = 1
  private var running = false

  func start() {
    guard !running else { return }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth])
      try session.setActive(true)

      if !engine.attachedNodes.contains(playerNode) {
        engine.attach(playerNode)
        engine.connect(playerNode, to: engine.mainMixerNode, format: format16k)
      }

      let input = engine.inputNode
      let inputFormat = input.outputFormat(forBus: 0)
      let converter = AVAudioConverter(from: inputFormat, to: format16k)
      input.removeTap(onBus: 0)
      input.installTap(onBus: 0, bufferSize: 1_024, format: inputFormat) { [weak self] buffer, _ in
        guard let self, let converter else { return }
        let ratio = 16_000.0 / max(1.0, inputFormat.sampleRate)
        let frameCapacity = AVAudioFrameCount(max(1, Int(Double(buffer.frameLength) * ratio)))
        guard let converted = AVAudioPCMBuffer(pcmFormat: self.format16k, frameCapacity: frameCapacity) else { return }
        var provided = false
        var error: NSError?
        converter.convert(to: converted, error: &error) { _, outStatus in
          if provided {
            outStatus.pointee = .noDataNow
            return nil
          }
          provided = true
          outStatus.pointee = .haveData
          return buffer
        }
        guard error == nil, converted.frameLength > 0, let channelData = converted.int16ChannelData else { return }
        let byteCount = Int(converted.frameLength) * 2
        let pcm16 = Data(bytes: channelData[0], count: byteCount)
        let energy = JokoWatchPcmEnergy.measure(pcm16: pcm16)
        self.onCapturedFrame?(pcm16, energy.level)
      }

      try engine.start()
      if !playerNode.isPlaying { playerNode.play() }
      running = true
    } catch {
      stop()
    }
  }

  func stop() {
    guard running else { return }
    engine.inputNode.removeTap(onBus: 0)
    playerNode.stop()
    engine.stop()
    running = false
  }

  func flushPlayback(nextGeneration: UInt32) {
    currentGeneration = nextGeneration
    playerNode.stop()
    if running { playerNode.play() }
  }

  func enqueuePlayback(pcm16: Data, generation: UInt32) {
    guard running, generation >= currentGeneration else { return }
    let frameCount = AVAudioFrameCount(pcm16.count / 2)
    guard frameCount > 0,
          let buffer = AVAudioPCMBuffer(pcmFormat: format16k, frameCapacity: frameCount),
          let channelData = buffer.int16ChannelData else { return }
    buffer.frameLength = frameCount
    pcm16.withUnsafeBytes { raw in
      if let base = raw.baseAddress {
        memcpy(channelData[0], base, Int(frameCount) * 2)
      }
    }
    if !playerNode.isPlaying { playerNode.play() }
    playerNode.scheduleBuffer(buffer, completionHandler: nil)
  }
}
#endif
