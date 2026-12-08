import Foundation

public enum JokoWatchVoicePhase: String, Sendable, Equatable {
  case idle
  case connecting
  case listening
  case preparing
  case speaking
  case paused
  case reconnecting
  case ended
  case error

  public var isLive: Bool {
    switch self {
    case .connecting, .listening, .preparing, .speaking, .reconnecting:
      return true
    case .idle, .paused, .ended, .error:
      return false
    }
  }
}

public enum JokoWatchAudioMode: String, Sendable, Equatable {
  case watchAudio = "watch_audio"
  case phoneAudio = "phone_audio"
}

public enum JokoWatchPhoneProximity: String, Sendable, Equatable {
  case nearbyReachable = "nearby_reachable"
  case reachableOffline = "reachable_offline"
  case phoneOutOfRange = "phone_out_of_range"
  case notPaired = "not_paired"
}

public struct JokoWatchVoiceSnapshot: Sendable, Equatable {
  public var phase: JokoWatchVoicePhase
  public var audioMode: JokoWatchAudioMode
  public var phoneProximity: JokoWatchPhoneProximity
  public var muted: Bool
  public var lowPowerUi: Bool
  public var generation: UInt32
  public var callId: String?
  public var startRequestId: String?
  public var errorMessage: String?

  public init(
    phase: JokoWatchVoicePhase = .idle,
    audioMode: JokoWatchAudioMode = .watchAudio,
    phoneProximity: JokoWatchPhoneProximity = .notPaired,
    muted: Bool = false,
    lowPowerUi: Bool = false,
    generation: UInt32 = 1,
    callId: String? = nil,
    startRequestId: String? = nil,
    errorMessage: String? = nil
  ) {
    self.phase = phase
    self.audioMode = audioMode
    self.phoneProximity = phoneProximity
    self.muted = muted
    self.lowPowerUi = lowPowerUi
    self.generation = generation
    self.callId = callId
    self.startRequestId = startRequestId
    self.errorMessage = errorMessage
  }
}

public enum JokoWatchVoiceEffect: Sendable, Equatable {
  case startAudioCapture
  case stopAudioCapture
  case flushPlayback(generation: UInt32)
  case sendCommand(type: String, requestId: String?)
}

public enum JokoWatchVoiceEvent: Sendable, Equatable {
  case reachabilityChanged(paired: Bool, reachable: Bool)
  case userStartCall(requestId: String, audioMode: JokoWatchAudioMode)
  case userCancelStart
  case userToggleMute
  case userInterrupt
  case userEndCall
  case phoneStateSynced(callId: String? = nil, phase: JokoWatchVoicePhase, muted: Bool, generation: UInt32? = nil, errorMessage: String?)
  case wristChanged(sceneActive: Bool, luminanceReduced: Bool)
  case disconnectGraceExpired
}

public final class JokoWatchVoiceStateMachine {
  public static let unreachableGraceMs: Int = 12_000

  public private(set) var snapshot: JokoWatchVoiceSnapshot
  private var captureActive = false

  public init(initial: JokoWatchVoiceSnapshot = JokoWatchVoiceSnapshot()) {
    self.snapshot = initial
  }

  @discardableResult
  public func handle(_ event: JokoWatchVoiceEvent) -> [JokoWatchVoiceEffect] {
    var effects: [JokoWatchVoiceEffect] = []
    switch event {
    case let .reachabilityChanged(paired, reachable):
      if !paired {
        snapshot.phoneProximity = .notPaired
      } else if reachable {
        snapshot.phoneProximity = .nearbyReachable
        if snapshot.phase == .reconnecting {
          snapshot.phase = .listening
        }
      } else {
        snapshot.phoneProximity = .phoneOutOfRange
        if snapshot.phase.isLive {
          snapshot.phase = .reconnecting
        }
      }

    case let .userStartCall(requestId, audioMode):
      guard !snapshot.phase.isLive else { return effects }
      guard snapshot.phoneProximity == .nearbyReachable else {
        snapshot.phase = .error
        snapshot.errorMessage = "iPhone is out of range."
        return effects
      }
      snapshot.phase = .connecting
      snapshot.audioMode = audioMode
      snapshot.startRequestId = requestId
      snapshot.muted = false
      snapshot.errorMessage = nil
      effects.append(.sendCommand(type: "start_call", requestId: requestId))

    case .userCancelStart:
      guard snapshot.phase == .connecting, let reqId = snapshot.startRequestId else { return effects }
      snapshot.startRequestId = nil
      snapshot.callId = nil
      snapshot.phase = .idle
      captureActive = false
      effects.append(.sendCommand(type: "cancel_start", requestId: reqId))
      effects.append(.stopAudioCapture)

    case .userToggleMute:
      guard snapshot.phase.isLive else { return effects }
      snapshot.muted.toggle()
      effects.append(.sendCommand(type: "toggle_mute", requestId: nil))

    case .userInterrupt:
      guard snapshot.phase == .speaking || snapshot.phase == .preparing else { return effects }
      snapshot.generation &+= 1
      snapshot.phase = .listening
      effects.append(.flushPlayback(generation: snapshot.generation))
      effects.append(.sendCommand(type: "interrupt", requestId: nil))

    case .userEndCall:
      let pendingReq = snapshot.startRequestId
      snapshot.startRequestId = nil
      snapshot.callId = nil
      snapshot.phase = .ended
      snapshot.muted = false
      captureActive = false
      snapshot.generation &+= 1
      effects.append(.flushPlayback(generation: snapshot.generation))
      effects.append(.stopAudioCapture)
      effects.append(.sendCommand(type: pendingReq != nil ? "cancel_start" : "end_call", requestId: pendingReq))

    case let .phoneStateSynced(callId, phase, muted, phoneGeneration, errorMessage):
      let wasLive = snapshot.phase.isLive
      let callChanged = callId != nil && !callId!.isEmpty && callId != snapshot.callId
      if let callId, !callId.isEmpty {
        snapshot.callId = callId
      } else if !phase.isLive {
        snapshot.callId = nil
      }
      snapshot.phase = phase
      snapshot.muted = muted
      snapshot.errorMessage = errorMessage
      if let phoneGeneration, phoneGeneration > 0 {
        let shouldResyncCall = (callChanged || !wasLive || !captureActive) && phoneGeneration != snapshot.generation
        if shouldResyncCall || phoneGeneration > snapshot.generation {
          snapshot.generation = phoneGeneration
          effects.append(.flushPlayback(generation: phoneGeneration))
        }
      } else if !wasLive && phase.isLive {
        // Align audio engine generation with state machine before starting playback/capture on subsequent calls.
        effects.append(.flushPlayback(generation: snapshot.generation))
      }
      if phase == .listening || phase == .speaking {
        snapshot.startRequestId = nil
        if !captureActive && snapshot.audioMode == .watchAudio {
          captureActive = true
          effects.append(.startAudioCapture)
        }
      } else if !phase.isLive {
        snapshot.startRequestId = nil
        if captureActive || wasLive {
          captureActive = false
          effects.append(.stopAudioCapture)
        }
      }

    case let .wristChanged(sceneActive, luminanceReduced):
      snapshot.lowPowerUi = !sceneActive || luminanceReduced

    case .disconnectGraceExpired:
      guard snapshot.phase == .reconnecting else { return effects }
      snapshot.phase = .ended
      snapshot.callId = nil
      snapshot.startRequestId = nil
      snapshot.muted = false
      captureActive = false
      snapshot.errorMessage = "Connection to iPhone lost."
      effects.append(.stopAudioCapture)
    }
    return effects
  }
}

public enum JokoWatchControlPayload {
  /// Sanitizes arbitrary JS/Swift dictionaries into WCSession-safe property lists,
  /// stripping NSNull, non-finite Doubles, and unsupported reference types so
  /// WatchConnectivity never throws an Obj-C exception.
  public static func propertyList(_ input: [String: Any]) -> [String: Any] {
    var out: [String: Any] = [:]
    out.reserveCapacity(input.count)
    for (key, value) in input {
      if let sanitized = sanitizeValue(value) {
        out[key] = sanitized
      }
    }
    return out
  }

  private static func sanitizeValue(_ value: Any) -> Any? {
    if value is NSNull { return nil }
    if let str = value as? String { return str }
    if let boolVal = value as? Bool { return boolVal }
    if let intVal = value as? Int { return intVal }
    if let doubleVal = value as? Double { return doubleVal.isFinite ? doubleVal : nil }
    if let floatVal = value as? Float { return floatVal.isFinite ? Double(floatVal) : nil }
    if let dataVal = value as? Data { return dataVal }
    if let dict = value as? [String: Any] {
      return propertyList(dict)
    }
    if let arr = value as? [Any] {
      return arr.compactMap(sanitizeValue)
    }
    return nil
  }
}
