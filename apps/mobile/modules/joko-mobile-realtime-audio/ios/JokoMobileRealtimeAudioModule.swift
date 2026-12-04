import AVFoundation
import ExpoModulesCore
import JokoPartnerAudio

private let onAudioChunk = "onAudioChunk"
private let onAudioError = "onAudioError"

public class JokoMobileRealtimeAudioModule: Module {
  private let engine = AVAudioEngine()
  private let sessionStateQueue = DispatchQueue(label: "app.joko.realtime-audio.session-state")
  private let captureLock = NSLock()
  private let sessionKeepAliveSeconds: TimeInterval = 10
  private var isCapturing = false
  private var tapInstalled = false
  private var targetSampleRate = 16_000.0
  private var activeTargetSampleRate = 16_000.0
  private var chunkIndex = 0
  private var interruptionObserver: NSObjectProtocol?
  private var routeChangeObserver: NSObjectProtocol?
  private var deactivateWorkItem: DispatchWorkItem?
  private var audioLease: JokoAudioSession.Lease?

  public func definition() -> ModuleDefinition {
    Name("JokoMobileRealtimeAudio")
    Events(onAudioChunk, onAudioError)

    AsyncFunction("start") { (options: [String: Any]?) in
      try self.startCapture(options: options)
    }
    AsyncFunction("stop") {
      self.stopCapture()
    }
    AsyncFunction("prewarm") {
      self.prewarmAudioSession()
    }
    OnAppEntersBackground {
      self.stopCapture(deactivateImmediately: true)
    }
    OnDestroy {
      self.stopCapture(deactivateImmediately: true)
    }
  }

  private func isCurrentlyCapturing() -> Bool {
    captureLock.lock()
    defer { captureLock.unlock() }
    return isCapturing
  }

  private func prewarmAudioSession() {
    sessionStateQueue.sync {
      self.cancelScheduledDeactivateLocked()
      guard !self.isCurrentlyCapturing() else { return }
      defer { self.scheduleDeactivateLocked() }
      guard AVAudioSession.sharedInstance().recordPermission == .granted else { return }
      do {
        try self.activateAudioSessionLocked(idle: true)
      } catch {
        // Best effort only; start reports the actionable failure.
      }
    }
  }

  private func startCapture(options: [String: Any]?) throws {
    try sessionStateQueue.sync {
      self.cancelScheduledDeactivateLocked()
      if self.isCurrentlyCapturing() { return }
      if let sampleRate = numericOption(options, key: "sampleRate"), sampleRate > 0, sampleRate.isFinite {
        self.targetSampleRate = sampleRate
      }
      let requestedSampleRate = self.targetSampleRate
      let bufferSize = AVAudioFrameCount(integerOption(options, key: "bufferSize") ?? 2_048)
      guard AVAudioSession.sharedInstance().recordPermission != .denied else {
        self.scheduleDeactivateLocked()
        throw Exception(name: "ERR_MIC_PERMISSION_DENIED", description: "Microphone permission is required for voice input.")
      }
      do {
        try self.activateAudioSessionLocked(idle: false)
      } catch {
        self.scheduleDeactivateLocked()
        throw Exception(name: "ERR_AUDIO_SESSION", description: "Failed to configure the voice audio session: \(error.localizedDescription)")
      }

      self.installAudioSessionObservers()
      let inputNode = self.engine.inputNode
      let inputFormat = inputNode.inputFormat(forBus: 0)
      guard inputFormat.channelCount > 0, inputFormat.sampleRate > 0, inputFormat.sampleRate.isFinite else {
        self.removeAudioSessionObservers()
        self.scheduleDeactivateLocked()
        throw Exception(name: "ERR_AUDIO_INPUT_FORMAT", description: "Voice input microphone format is unavailable.")
      }
      if self.tapInstalled {
        inputNode.removeTap(onBus: 0)
        self.tapInstalled = false
      }
      self.captureLock.lock()
      self.activeTargetSampleRate = requestedSampleRate
      self.chunkIndex = 0
      self.isCapturing = true
      self.captureLock.unlock()
      inputNode.installTap(onBus: 0, bufferSize: bufferSize, format: inputFormat) { [weak self] buffer, time in
        self?.handleInputBuffer(buffer, time: time)
      }
      self.tapInstalled = true
      do {
        self.engine.prepare()
        try self.engine.start()
      } catch {
        self.captureLock.lock()
        self.isCapturing = false
        self.captureLock.unlock()
        self.removeAudioSessionObservers()
        if self.tapInstalled {
          inputNode.removeTap(onBus: 0)
          self.tapInstalled = false
        }
        self.scheduleDeactivateLocked()
        throw Exception(name: "ERR_AUDIO_ENGINE_START", description: "Failed to start voice capture.")
      }
    }
  }

  private func stopCapture(deactivateImmediately: Bool = false) {
    sessionStateQueue.sync {
      self.captureLock.lock()
      self.isCapturing = false
      self.captureLock.unlock()
      self.removeAudioSessionObservers()
      if self.tapInstalled {
        self.engine.inputNode.removeTap(onBus: 0)
        self.tapInstalled = false
      }
      if self.engine.isRunning {
        self.engine.stop()
      }
      if deactivateImmediately {
        self.cancelScheduledDeactivateLocked()
        self.releaseAudioSessionLocked()
      } else {
        self.scheduleDeactivateLocked()
      }
    }
  }

  private func handleInputBuffer(_ buffer: AVAudioPCMBuffer, time: AVAudioTime) {
    let targetRate: Double
    let currentChunkIndex: Int
    captureLock.lock()
    guard isCapturing else {
      captureLock.unlock()
      return
    }
    targetRate = activeTargetSampleRate
    let frameCount = Int(buffer.frameLength)
    let inputSampleRate = buffer.format.sampleRate
    let channelCount = Int(buffer.format.channelCount)
    guard frameCount > 0, inputSampleRate > 0, inputSampleRate.isFinite, targetRate > 0, targetRate.isFinite, channelCount > 0 else {
      captureLock.unlock()
      return
    }
    currentChunkIndex = chunkIndex
    chunkIndex += 1
    captureLock.unlock()

    guard let channelData = buffer.floatChannelData else {
      emitError("Voice input did not provide PCM samples.")
      return
    }
    let targetFrameCount = max(1, Int((Double(frameCount) * targetRate / inputSampleRate).rounded(.down)))
    var pcm = Data(capacity: targetFrameCount * 2)
    let scale = inputSampleRate / targetRate
    for targetIndex in 0..<targetFrameCount {
      let sourceIndex = min(frameCount - 1, Int(Double(targetIndex) * scale))
      var mono: Float = 0
      for channelIndex in 0..<channelCount {
        mono += channelData[channelIndex][sourceIndex]
      }
      mono /= Float(channelCount)
      let clamped = max(-1, min(1, mono))
      var sample = Int16(clamped * Float(Int16.max)).littleEndian
      withUnsafeBytes(of: &sample) { pcm.append(contentsOf: $0) }
    }
    let payload: [String: Any] = [
      "base64Pcm16": pcm.base64EncodedString(),
      "capturedAt": Date().timeIntervalSince1970 * 1_000,
      "chunkIndex": currentChunkIndex,
      "sampleRate": Int(targetRate),
      "durationMs": Double(targetFrameCount) / targetRate * 1_000
    ]
    DispatchQueue.main.async { [weak self] in self?.sendEvent(onAudioChunk, payload) }
  }

  private func installAudioSessionObservers() {
    removeAudioSessionObservers()
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    interruptionObserver = center.addObserver(
      forName: AVAudioSession.interruptionNotification,
      object: session,
      queue: .main
    ) { [weak self] notification in
      guard let self, self.isCurrentlyCapturing() else { return }
      let rawType = unsignedIntegerValue(notification.userInfo?[AVAudioSessionInterruptionTypeKey])
      guard rawType == AVAudioSession.InterruptionType.began.rawValue else { return }
      self.emitError("Voice input was interrupted by the system.")
      self.stopCapture(deactivateImmediately: true)
    }
    routeChangeObserver = center.addObserver(
      forName: AVAudioSession.routeChangeNotification,
      object: session,
      queue: .main
    ) { [weak self] notification in
      guard let self, self.isCurrentlyCapturing() else { return }
      let rawReason = unsignedIntegerValue(notification.userInfo?[AVAudioSessionRouteChangeReasonKey])
      guard rawReason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue else { return }
      self.emitError("The voice input microphone route became unavailable.")
      self.stopCapture(deactivateImmediately: true)
    }
  }

  private func removeAudioSessionObservers() {
    let center = NotificationCenter.default
    if let observer = interruptionObserver { center.removeObserver(observer); interruptionObserver = nil }
    if let observer = routeChangeObserver { center.removeObserver(observer); routeChangeObserver = nil }
  }

  private func scheduleDeactivateLocked() {
    cancelScheduledDeactivateLocked()
    guard audioLease != nil else { return }
    JokoAudioSession.markIdle(audioLease)
    let workItem = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.deactivateWorkItem = nil
      guard !self.isCurrentlyCapturing() else { return }
      self.releaseAudioSessionLocked()
    }
    deactivateWorkItem = workItem
    sessionStateQueue.asyncAfter(deadline: .now() + sessionKeepAliveSeconds, execute: workItem)
  }

  private func activateAudioSessionLocked(idle: Bool) throws {
    audioLease = try JokoAudioSession.acquire(replacing: audioLease, idle: idle) { session, canReuse in
      guard !canReuse else { return }
      try session.setCategory(.playAndRecord, mode: .measurement, options: [.duckOthers, .defaultToSpeaker])
      try session.setActive(true)
    }
  }

  private func releaseAudioSessionLocked() {
    JokoAudioSession.release(audioLease)
    audioLease = nil
  }

  private func cancelScheduledDeactivateLocked() {
    deactivateWorkItem?.cancel()
    deactivateWorkItem = nil
  }

  private func emitError(_ message: String) {
    DispatchQueue.main.async { [weak self] in self?.sendEvent(onAudioError, ["message": message]) }
  }
}

private func numericOption(_ options: [String: Any]?, key: String) -> Double? {
  if let value = options?[key] as? Double { return value }
  if let value = options?[key] as? Int { return Double(value) }
  if let value = options?[key] as? NSNumber { return value.doubleValue }
  return nil
}

private func integerOption(_ options: [String: Any]?, key: String) -> Int? {
  if let value = options?[key] as? Int { return value }
  if let value = options?[key] as? Double { return Int(value) }
  if let value = options?[key] as? NSNumber { return value.intValue }
  return nil
}

private func unsignedIntegerValue(_ value: Any?) -> UInt? {
  if let value = value as? UInt { return value }
  if let value = value as? Int { return UInt(value) }
  if let value = value as? NSNumber { return value.uintValue }
  return nil
}
