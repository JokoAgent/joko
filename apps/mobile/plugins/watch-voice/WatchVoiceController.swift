#if os(watchOS)
import Foundation
import WatchConnectivity

struct WatchPartnerItem: Identifiable, Equatable {
  let id: String
  let name: String
  let hostName: String?
  let hostOnline: Bool
}

struct WatchCaptionItem: Identifiable, Equatable {
  let id: String
  let role: String
  let text: String
}

@MainActor
final class WatchVoiceController: NSObject, ObservableObject, WCSessionDelegate {
  @Published private(set) var snapshot: JokoWatchVoiceSnapshot
  @Published private(set) var partners: [WatchPartnerItem] = []
  @Published private(set) var selectedPartnerId: String = ""
  @Published private(set) var captions: [WatchCaptionItem] = []
  @Published private(set) var liveDraft: String = ""
  @Published private(set) var level: Double = 0

  private let machine = JokoWatchVoiceStateMachine()
  private let audioEngine = WatchVoiceAudioEngine()
  private var graceTimer: DispatchWorkItem?
  private var uplinkSeq: UInt32 = 0

  var activePartnerName: String {
    partners.first(where: { $0.id == selectedPartnerId })?.name
      ?? partners.first?.name
      ?? "Joko"
  }

  override init() {
    self.snapshot = machine.snapshot
    super.init()
    audioEngine.onCapturedFrame = { [weak self] pcm16, level in
      Task { @MainActor [weak self] in
        self?.handleCapturedAudio(pcm16: pcm16, level: level)
      }
    }
    audioEngine.onPlaybackProgress = { [weak self] generation, itemId, playedMs, finished in
      Task { @MainActor [weak self] in
        guard let self, let callId = self.snapshot.callId, !callId.isEmpty else { return }
        self.sendWatchCommand([
          "type": "playback_progress",
          "callId": callId,
          "itemId": itemId,
          "playbackGeneration": Int(generation),
          "playedMs": playedMs,
          "finished": finished,
        ])
      }
    }
    audioEngine.onAudioInterruption = { [weak self] began, shouldResume in
      Task { @MainActor [weak self] in
        guard let self else { return }
        if began {
          self.level = 0
        } else if shouldResume && self.snapshot.phase.isLive && self.snapshot.audioMode == .watchAudio {
          self.audioEngine.start()
        } else if !shouldResume && self.snapshot.phase.isLive && self.snapshot.audioMode == .watchAudio {
          self.endCall()
        }
      }
    }
    if WCSession.isSupported() {
      let session = WCSession.default
      session.delegate = self
      session.activate()
      syncReachability(session)
      if !session.receivedApplicationContext.isEmpty {
        handlePhonePayload(session.receivedApplicationContext)
      }
    }
  }

  func updateWristState(sceneActive: Bool, luminanceReduced: Bool) {
    apply(machine.handle(.wristChanged(sceneActive: sceneActive, luminanceReduced: luminanceReduced)))
  }

  func selectPartner(_ partnerId: String) {
    selectedPartnerId = partnerId
    sendWatchCommand(["type": "select_partner", "partnerId": partnerId])
  }

  func startCall(audioMode: JokoWatchAudioMode) {
    let requestId = UUID().uuidString
    apply(machine.handle(.userStartCall(requestId: requestId, audioMode: audioMode)))
  }

  func toggleMute() {
    apply(machine.handle(.userToggleMute))
  }

  func interrupt() {
    apply(machine.handle(.userInterrupt))
  }

  func endCall() {
    apply(machine.handle(.userEndCall))
  }

  private func apply(_ effects: [JokoWatchVoiceEffect]) {
    let priorCallId = snapshot.callId
    let interruptPosition = audioEngine.currentPlaybackPosition()
    snapshot = machine.snapshot
    for effect in effects {
      switch effect {
      case .startAudioCapture:
        audioEngine.start()
      case .stopAudioCapture:
        audioEngine.stop()
        level = 0
      case let .flushPlayback(generation):
        audioEngine.flushPlayback(nextGeneration: generation)
      case let .sendCommand(type, requestId):
        var payload: [String: Any] = ["type": type]
        if let requestId { payload["startRequestId"] = requestId }
        if let callId = snapshot.callId ?? priorCallId, !callId.isEmpty {
          payload["callId"] = callId
        }
        if !selectedPartnerId.isEmpty { payload["partnerId"] = selectedPartnerId }
        if type == "start_call" { payload["audioMode"] = snapshot.audioMode.rawValue }
        if type == "interrupt" {
          payload["playbackGeneration"] = Int(snapshot.generation)
          if let pos = interruptPosition {
            payload["position"] = ["itemId": pos.itemId, "playedMs": pos.playedMs]
          }
        }
        sendWatchCommand(payload)
      }
    }
  }

  private func handleCapturedAudio(pcm16: Data, level: Double) {
    self.level = level
    guard snapshot.phase.isLive, !snapshot.muted, snapshot.audioMode == .watchAudio else { return }
    let encoded = JokoWatchImaAdpcm.encode(pcm16: pcm16)
    uplinkSeq &+= 1
    let frame = JokoWatchAudioFrame(
      direction: .uplink,
      codec: .imaAdpcm,
      flags: level > 0.04 ? [.speechActive] : [],
      sampleRate: 16_000,
      seq: uplinkSeq,
      generation: snapshot.generation,
      timestampMs: UInt32(truncatingIfNeeded: Int(Date().timeIntervalSince1970 * 1000)),
      payload: encoded
    )
    guard let wire = try? frame.encode(), WCSession.isSupported(), WCSession.default.isReachable else { return }
    WCSession.default.sendMessageData(wire, replyHandler: nil, errorHandler: nil)
  }

  private func sendWatchCommand(_ payload: [String: Any]) {
    guard WCSession.isSupported(), WCSession.default.isReachable else { return }
    WCSession.default.sendMessage(JokoWatchControlPayload.propertyList(payload), replyHandler: nil, errorHandler: nil)
  }

  private func syncReachability(_ session: WCSession) {
    let reachable = session.activationState == .activated && session.isReachable
    apply(machine.handle(.reachabilityChanged(paired: true, reachable: reachable)))
    graceTimer?.cancel()
    graceTimer = nil
    if !reachable && snapshot.phase == .reconnecting {
      let work = DispatchWorkItem { [weak self] in
        Task { @MainActor [weak self] in
          guard let self else { return }
          self.apply(self.machine.handle(.disconnectGraceExpired))
        }
      }
      graceTimer = work
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(JokoWatchVoiceStateMachine.unreachableGraceMs), execute: work)
    } else if reachable {
      sendWatchCommand(["type": "request_sync"])
    }
  }

  private func handlePhonePayload(_ payload: [String: Any]) {
    guard let type = payload["type"] as? String else { return }
    switch type {
    case "roster_sync":
      let fallbackHostName = payload["hostName"] as? String
      let rawPartners = (payload["partners"] as? [[String: Any]]) ?? []
      partners = rawPartners.compactMap { row in
        guard let id = row["id"] as? String, let name = row["name"] as? String else { return nil }
        return WatchPartnerItem(
          id: id,
          name: name,
          hostName: (row["hostName"] as? String) ?? fallbackHostName,
          hostOnline: (row["hostOnline"] as? Bool) ?? true
        )
      }
      if let selected = payload["selectedPartnerId"] as? String, !selected.isEmpty {
        selectedPartnerId = selected
      }
    case "call_state":
      if let reqId = payload["startRequestId"] as? String,
         let pendingReq = snapshot.startRequestId,
         reqId != pendingReq {
        return
      }
      let callId = payload["callId"] as? String
      let phaseRaw = (payload["phase"] as? String) ?? "idle"
      let phase = JokoWatchVoicePhase(rawValue: phaseRaw) ?? .idle
      let muted = (payload["muted"] as? Bool) ?? false
      let rawGen = payload["generation"] as? Int
      let phoneGen: UInt32? = rawGen.flatMap { $0 > 0 ? UInt32(exactly: $0) : nil }
      let errorMsg = payload["error"] as? String
      apply(machine.handle(.phoneStateSynced(
        callId: callId,
        phase: phase,
        muted: muted,
        generation: phoneGen,
        errorMessage: errorMsg
      )))
    case "captions":
      liveDraft = (payload["liveDraft"] as? String) ?? ""
      let rawItems = (payload["items"] as? [[String: Any]]) ?? []
      captions = rawItems.compactMap { row in
        guard let id = row["id"] as? String, let text = row["text"] as? String else { return nil }
        return WatchCaptionItem(id: id, role: (row["kind"] as? String) ?? "assistant", text: text)
      }
    default:
      break
    }
  }

  nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
    Task { @MainActor [weak self] in
      guard let self else { return }
      self.syncReachability(session)
      if activationState == .activated && !session.receivedApplicationContext.isEmpty {
        self.handlePhonePayload(session.receivedApplicationContext)
      }
    }
  }

  nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
    Task { @MainActor [weak self] in self?.syncReachability(session) }
  }

  nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
    Task { @MainActor [weak self] in self?.handlePhonePayload(applicationContext) }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    Task { @MainActor [weak self] in self?.handlePhonePayload(message) }
  }

  nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data) {
    guard let frame = JokoWatchAudioFrame.decode(messageData), frame.direction == .downlink else { return }
    let pcm: Data?
    switch frame.codec {
    case .pcm16: pcm = frame.payload
    case .imaAdpcm: pcm = JokoWatchImaAdpcm.decode(packet: frame.payload)
    }
    guard let pcm16 = pcm, !pcm16.isEmpty else { return }
    Task { @MainActor [weak self] in
      self?.audioEngine.enqueuePlayback(
        pcm16: pcm16,
        sampleRate: Int(frame.sampleRate),
        generation: frame.generation,
        itemId: frame.itemId
      )
    }
  }
}
#endif
