// Licensed under the Apache License, Version 2.0; see apps/mobile/third-party/partner-voice/NOTICE.
import ExpoModulesCore
import AVFoundation
import UIKit

private struct CarPlayTranscriptItemRecord: Record {
  @Field var id: String = ""
  @Field var kind: String = "user"
  @Field var text: String = ""
  @Field var handoffState: String?
  @Field var failed: String?
  @Field var time: String?
}

private struct CarPlayTranscriptPayloadRecord: Record {
  @Field var liveDraft: String = ""
  @Field var items: [CarPlayTranscriptItemRecord] = []
}

public class JokoCarPlayModule: Module {
  private var ownedScope: String?
  private var protectedDataObserver: NSObjectProtocol?
  private var phoneStateObserver: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("JokoCarPlay")
    Constants {
      let manifest = Bundle.main.object(forInfoDictionaryKey: "UIApplicationSceneManifest") as? [String: Any]
      let scenes = manifest?["UISceneConfigurations"] as? [String: Any]
      return ["enabled": scenes?["CPTemplateApplicationSceneSessionRoleApplication"] != nil]
    }
    Events("command", "connection", "protectedData", "phoneAppState")
    OnDestroy { [weak self] in
      if let observer = self?.protectedDataObserver { NotificationCenter.default.removeObserver(observer) }
      if let observer = self?.phoneStateObserver { NotificationCenter.default.removeObserver(observer) }
      let scope = self?.ownedScope
      Task { @MainActor in
        if #available(iOS 26.4, *), let scope, CarPlayVoiceController.shared.owner == scope {
          CarPlayVoiceController.shared.owner = nil
          CarPlayVoiceController.shared.command = nil
          CarPlayVoiceController.shared.connectionChanged = nil
          CarPlayVoiceController.shared.update("unavailable")
        }
      }
    }
    OnCreate { [weak self] in
      self?.protectedDataObserver = NotificationCenter.default.addObserver(
        forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main
      ) { [weak self] _ in self?.sendEvent("protectedData", [:]) }
      self?.phoneStateObserver = NotificationCenter.default.addObserver(
        forName: JokoCarPlayPhoneState.didChange, object: JokoCarPlayPhoneState.shared, queue: .main
      ) { [weak self] notification in
        guard let state = notification.userInfo?["state"] as? String else { return }
        self?.sendEvent("phoneAppState", ["state": state])
      }
      Task { @MainActor [weak self] in
        JokoCarPlayBootstrap.markReloading()
        if #available(iOS 26.4, *) {
          CarPlayVoiceController.shared.connectionChanged = { [weak self] snapshot in
            self?.sendEvent("connection", snapshot)
          }
        }
      }
    }
    Function("getPhoneAppState") { JokoCarPlayPhoneState.shared.current.rawValue }
    AsyncFunction("prepareConnectionCredentials") { () -> Bool in
      let manifest = Bundle.main.object(forInfoDictionaryKey: "UIApplicationSceneManifest") as? [String: Any]
      let scenes = manifest?["UISceneConfigurations"] as? [String: Any]
      guard scenes?["CPTemplateApplicationSceneSessionRoleApplication"] != nil else { return false }
      let unlocked = await MainActor.run { UIApplication.shared.isProtectedDataAvailable }
      return try JokoCarPlayCredentialAccess.prepare(unlocked: unlocked)
    }
    AsyncFunction("bootStatus") { (reason: String) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == nil {
          CarPlayVoiceController.shared.configure([], selected: "", reason: reason)
        }
      }
    }
    AsyncFunction("markReady") {
      await MainActor.run { JokoCarPlayBootstrap.markReady() }
    }
    AsyncFunction("getConnection") { () -> [String: Bool] in
      await MainActor.run {
        if #available(iOS 26.4, *) { return CarPlayVoiceController.shared.connectionSnapshot() }
        return ["connected": false, "active": false]
      }
    }
    AsyncFunction("attach") { (scope: String) in
      await MainActor.run {
        if #available(iOS 26.4, *) {
          self.ownedScope = scope
          if CarPlayVoiceController.shared.owner != scope {
            CarPlayVoiceController.shared.setTranscript(liveDraft: "", items: [])
            CarPlayVoiceController.shared.configure([], selected: "", reason: "connecting")
            CarPlayVoiceController.shared.setMuted(false)
          }
          CarPlayVoiceController.shared.owner = scope
          CarPlayVoiceController.shared.command = { [weak self] action in
            self?.sendEvent("command", ["action": action, "scope": scope])
          }
        }
      }
    }
    AsyncFunction("update") { (scope: String, state: String) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope { CarPlayVoiceController.shared.update(state) }
      }
    }
    AsyncFunction("setMuted") { (scope: String, muted: Bool) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope { CarPlayVoiceController.shared.setMuted(muted) }
      }
    }
    AsyncFunction("setTranscript") { (scope: String, payload: CarPlayTranscriptPayloadRecord) in
      let liveDraft = payload.liveDraft
      let items: [[String: String]] = payload.items.map { entry in
        var clean: [String: String] = [
          "id": entry.id,
          "kind": entry.kind,
          "text": entry.text,
        ]
        if let handoffState = entry.handoffState, !handoffState.isEmpty {
          clean["handoffState"] = handoffState
        }
        if let failed = entry.failed, !failed.isEmpty {
          clean["failed"] = failed
        }
        if let time = entry.time, !time.isEmpty {
          clean["time"] = time
        }
        return clean
      }
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope {
          CarPlayVoiceController.shared.setTranscript(liveDraft: liveDraft, items: items)
        }
      }
    }
    AsyncFunction("configure") { (scope: String, rows: [[String: String]], selected: String, reason: String) in
      await MainActor.run {
        if #available(iOS 26.4, *), CarPlayVoiceController.shared.owner == scope {
          CarPlayVoiceController.shared.configure(rows, selected: selected, reason: reason)
        }
      }
    }
    AsyncFunction("microphoneGranted") { () -> Bool in
      AVAudioSession.sharedInstance().recordPermission == .granted
    }
    AsyncFunction("detach") { (scope: String) in
      await MainActor.run {
        if #available(iOS 26.4, *) {
          guard CarPlayVoiceController.shared.owner == scope else { return }
          CarPlayVoiceController.shared.setTranscript(liveDraft: "", items: [])
          CarPlayVoiceController.shared.configure([], selected: "", reason: "connecting")
          CarPlayVoiceController.shared.owner = nil
          CarPlayVoiceController.shared.update("unavailable")
          CarPlayVoiceController.shared.command = nil
        }
      }
    }
  }
}
