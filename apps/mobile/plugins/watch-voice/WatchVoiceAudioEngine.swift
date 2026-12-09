#if os(watchOS)
import AVFoundation
import Foundation

final class WatchVoiceAudioEngine {
  var onCapturedFrame: ((Data, Double) -> Void)?
  var onPlaybackProgress: ((UInt32, String, Int, Bool) -> Void)?
  var onAudioInterruption: ((Bool, Bool) -> Void)?
  var onRouteChanged: ((String) -> Void)?

  private let engine = AVAudioEngine()
  private let playerNode = AVAudioPlayerNode()
  private let captureFormat16k = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: 16_000,
    channels: 1,
    interleaved: true
  )!
  private let playbackFormat24k = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: 24_000,
    channels: 1,
    interleaved: false
  )!
  private var interruptionObserver: NSObjectProtocol?
  private var routeObserver: NSObjectProtocol?
  private var currentGeneration: UInt32 = 1
  private var playbackEpoch: UInt64 = 0
  private var activeItemId: String = ""
  private var activeItemPlayedSamples24k: Int = 0
  private var tapInstalled = false
  private var running = false

  func start() {
    guard !running else { return }
    do {
      let session = AVAudioSession.sharedInstance()
      if #available(watchOS 11.0, *) {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
      } else {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [])
      }
      try session.setActive(true)
      installObservers(session)
      onRouteChanged?(resolveRoute(session))

      if !engine.attachedNodes.contains(playerNode) {
        engine.attach(playerNode)
      }
      engine.connect(playerNode, to: engine.mainMixerNode, format: playbackFormat24k)

      let input = engine.inputNode
      let inputFormat = input.inputFormat(forBus: 0)
      guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
        stop()
        return
      }
      let converter = AVAudioConverter(from: inputFormat, to: captureFormat16k)
      if tapInstalled {
        input.removeTap(onBus: 0)
        tapInstalled = false
      }
      input.installTap(onBus: 0, bufferSize: 1_024, format: inputFormat) { [weak self] buffer, _ in
        guard let self, let converter else { return }
        let ratio = 16_000.0 / max(1.0, buffer.format.sampleRate)
        let frameCapacity = AVAudioFrameCount(max(1, Int((Double(buffer.frameLength) * ratio).rounded(.up))))
        guard let converted = AVAudioPCMBuffer(pcmFormat: self.captureFormat16k, frameCapacity: frameCapacity) else { return }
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
      tapInstalled = true

      engine.prepare()
      try engine.start()
      if !playerNode.isPlaying { playerNode.play() }
      running = true
    } catch {
      stop()
    }
  }

  func stop(preservingInterruption: Bool = false) {
    if !preservingInterruption {
      removeObservers()
    }
    if tapInstalled {
      engine.inputNode.removeTap(onBus: 0)
      tapInstalled = false
    }
    playbackEpoch &+= 1
    activeItemId = ""
    activeItemPlayedSamples24k = 0
    playerNode.stop()
    if engine.isRunning {
      engine.stop()
    }
    running = false
    if !preservingInterruption {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  func currentPlaybackPosition() -> (itemId: String, playedMs: Int)? {
    guard !activeItemId.isEmpty else { return nil }
    return (activeItemId, activeItemPlayedSamples24k / 24)
  }

  func flushPlayback(nextGeneration: UInt32) {
    currentGeneration = nextGeneration
    playbackEpoch &+= 1
    activeItemId = ""
    activeItemPlayedSamples24k = 0
    playerNode.stop()
    if running { playerNode.play() }
  }

  func enqueuePlayback(pcm16: Data, sampleRate: Int = 24_000, generation: UInt32, itemId: String = "") {
    guard running, generation >= currentGeneration else { return }
    let pcm24k = sampleRate == 24_000
      ? pcm16
      : JokoWatchPcmResampler.resampleLinear(pcm16: pcm16, from: max(1, sampleRate), to: 24_000)
    let frameCount = AVAudioFrameCount(pcm24k.count / 2)
    guard frameCount > 0,
          let buffer = AVAudioPCMBuffer(pcmFormat: playbackFormat24k, frameCapacity: frameCount),
          let floatChannel = buffer.floatChannelData?[0] else { return }
    buffer.frameLength = frameCount
    pcm24k.withUnsafeBytes { raw in
      guard let bytes = raw.bindMemory(to: UInt8.self).baseAddress else { return }
      for i in 0..<Int(frameCount) {
        let sample = Int16(bitPattern: UInt16(bytes[i * 2]) | (UInt16(bytes[i * 2 + 1]) << 8))
        floatChannel[i] = Float(sample) / 32_768.0
      }
    }
    if !itemId.isEmpty && itemId != activeItemId {
      activeItemId = itemId
      activeItemPlayedSamples24k = 0
    }
    let trackedItem = itemId.isEmpty ? activeItemId : itemId
    let samples = Int(frameCount)
    let epoch = playbackEpoch
    if !playerNode.isPlaying { playerNode.play() }
    playerNode.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      DispatchQueue.main.async { [weak self] in
        guard let self, self.playbackEpoch == epoch else { return }
        if !trackedItem.isEmpty {
          if self.activeItemId == trackedItem {
            self.activeItemPlayedSamples24k += samples
          } else {
            self.activeItemId = trackedItem
            self.activeItemPlayedSamples24k = samples
          }
          let playedMs = self.activeItemPlayedSamples24k / 24
          self.onPlaybackProgress?(generation, trackedItem, playedMs, false)
        }
      }
    }
  }

  private func resolveRoute(_ session: AVAudioSession) -> String {
    for port in session.currentRoute.outputs {
      if port.portType == .bluetoothHFP || port.portType == .bluetoothA2DP || port.portType == .bluetoothLE {
        return "bluetooth_headphones"
      }
    }
    return "watch_speaker"
  }

  private func installObservers(_ session: AVAudioSession) {
    removeObservers()
    let center = NotificationCenter.default
    interruptionObserver = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: session,
      queue: .main
    ) { [weak self] note in
      guard let self,
            let rawType = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            let type = AVAudioSession.InterruptionType(rawValue: rawType) else {
        return
      }
      if type == .began {
        self.stop(preservingInterruption: true)
        self.onAudioInterruption?(true, false)
      } else if type == .ended {
        let rawOpts = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
        let shouldResume = AVAudioSession.InterruptionOptions(rawValue: rawOpts).contains(.shouldResume)
        self.onAudioInterruption?(false, shouldResume)
      }
    }
    routeObserver = center.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: session,
      queue: .main
    ) { [weak self] _ in
      guard let self else { return }
      self.onRouteChanged?(self.resolveRoute(AVAudioSession.sharedInstance()))
    }
  }

  private func removeObservers() {
    let center = NotificationCenter.default
    if let obs = interruptionObserver {
      center.removeObserver(obs)
      interruptionObserver = nil
    }
    if let obs = routeObserver {
      center.removeObserver(obs)
      routeObserver = nil
    }
  }
}
#endif
