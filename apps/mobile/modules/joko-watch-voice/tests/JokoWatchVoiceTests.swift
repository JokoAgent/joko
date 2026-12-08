import Foundation
import XCTest
@testable import JokoWatchVoiceCore

final class JokoWatchVoiceTests: XCTestCase {
  func testAudioFrameRoundTripAndBoundsRejection() throws {
    let payload = Data([1, 2, 3, 4, 5, 6])
    let frame = JokoWatchAudioFrame(
      direction: .uplink,
      codec: .imaAdpcm,
      flags: [.speechActive],
      sampleRate: 16_000,
      seq: 42,
      generation: 3,
      timestampMs: 99_001,
      itemId: "turn-1",
      payload: payload
    )
    let wire = try frame.encode()
    let decoded = JokoWatchAudioFrame.decode(wire)
    XCTAssertEqual(decoded, frame)

    // Corrupt magic fails closed
    var badMagic = wire
    badMagic[0] = 0x00
    XCTAssertNil(JokoWatchAudioFrame.decode(badMagic))

    // Unaligned PCM16 fails closed
    let oddPcm = JokoWatchAudioFrame(
      direction: .downlink,
      codec: .pcm16,
      sampleRate: 24_000,
      seq: 1,
      generation: 1,
      timestampMs: 0,
      payload: Data([0x01, 0x02, 0x03])
    )
    XCTAssertThrowsError(try oddPcm.encode())
  }

  func testImaAdpcmRoundTripPreservesWaveform() {
    let sampleCount = 320
    var pcm = Data(capacity: sampleCount * 2)
    for i in 0..<sampleCount {
      let s = Int16(sin(Double(i) * 2.0 * .pi * 440.0 / 16_000.0) * 14_000.0)
      let bits = UInt16(bitPattern: s)
      pcm.append(UInt8(bits & 0xff))
      pcm.append(UInt8((bits >> 8) & 0xff))
    }
    let encoded = JokoWatchImaAdpcm.encode(pcm16: pcm)
    XCTAssertEqual(encoded.count, 4 + (sampleCount - 1 + 1) / 2)
    guard let decoded = JokoWatchImaAdpcm.decode(packet: encoded) else {
      XCTFail("Expected IMA-ADPCM packet to decode")
      return
    }
    XCTAssertEqual(decoded.count, pcm.count)
    let originalEnergy = JokoWatchPcmEnergy.measure(pcm16: pcm)
    let decodedEnergy = JokoWatchPcmEnergy.measure(pcm16: decoded)
    XCTAssertGreaterThan(decodedEnergy.rms, originalEnergy.rms * 0.85)
  }

  func testResamplerAndPropertyListSanitization() {
    let pcm24k = Data(repeating: 0, count: 480 * 2)
    let pcm16k = JokoWatchPcmResampler.resampleLinear(pcm16: pcm24k, from: 24_000, to: 16_000)
    XCTAssertEqual(pcm16k.count, 320 * 2)

    let raw: [String: Any] = [
      "type": "call_state",
      "nullVal": NSNull(),
      "nanVal": Double.nan,
      "ok": true,
      "nested": ["name": "Architect", "drop": NSNull()],
    ]
    let clean = JokoWatchControlPayload.propertyList(raw)
    XCTAssertEqual(clean["type"] as? String, "call_state")
    XCTAssertEqual(clean["ok"] as? Bool, true)
    XCTAssertNil(clean["nullVal"])
    XCTAssertNil(clean["nanVal"])
    let nested = clean["nested"] as? [String: Any]
    XCTAssertEqual(nested?["name"] as? String, "Architect")
    XCTAssertNil(nested?["drop"])
  }

  func testStateMachineLifecycleBargeInAndGraceExpiry() {
    let sm = JokoWatchVoiceStateMachine()
    sm.handle(.reachabilityChanged(paired: true, reachable: true))
    XCTAssertEqual(sm.snapshot.phoneProximity, .nearbyReachable)

    let startEffects = sm.handle(.userStartCall(requestId: "req-1", audioMode: .watchAudio))
    XCTAssertEqual(sm.snapshot.phase, .connecting)
    XCTAssertEqual(startEffects, [.sendCommand(type: "start_call", requestId: "req-1")])

    let cancelEffects = sm.handle(.userCancelStart)
    XCTAssertEqual(sm.snapshot.phase, .idle)
    XCTAssertEqual(cancelEffects, [.sendCommand(type: "cancel_start", requestId: "req-1"), .stopAudioCapture])

    sm.handle(.userStartCall(requestId: "req-2", audioMode: .watchAudio))
    let liveEffects = sm.handle(.phoneStateSynced(callId: "call-1", phase: .speaking, muted: false, generation: 1, errorMessage: nil))
    XCTAssertEqual(liveEffects, [.startAudioCapture])

    let genBefore = sm.snapshot.generation
    let bargeEffects = sm.handle(.userInterrupt)
    XCTAssertEqual(sm.snapshot.generation, genBefore + 1)
    XCTAssertEqual(sm.snapshot.phase, .listening)
    XCTAssertEqual(bargeEffects, [.flushPlayback(generation: genBefore + 1), .sendCommand(type: "interrupt", requestId: nil)])

    // Subsequent call after phone restart adopts phone generation (e.g. 1) and flushes audio engine generation.
    _ = sm.handle(.userEndCall)
    let secondCallEffects = sm.handle(.phoneStateSynced(callId: "call-2", phase: .listening, muted: false, generation: 1, errorMessage: nil))
    XCTAssertEqual(sm.snapshot.generation, 1)
    XCTAssertEqual(secondCallEffects, [.flushPlayback(generation: 1), .startAudioCapture])

    sm.handle(.wristChanged(sceneActive: false, luminanceReduced: true))
    XCTAssertTrue(sm.snapshot.lowPowerUi)

    sm.handle(.reachabilityChanged(paired: true, reachable: false))
    XCTAssertEqual(sm.snapshot.phase, .reconnecting)
    let expiredEffects = sm.handle(.disconnectGraceExpired)
    XCTAssertEqual(sm.snapshot.phase, .ended)
    XCTAssertEqual(expiredEffects, [.stopAudioCapture])
  }
}
