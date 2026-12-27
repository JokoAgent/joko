import AVKit
import ExpoModulesCore
import JokoPartnerAudio

private final class PluginScreenSurface: UIView {
  override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
  var display: AVSampleBufferDisplayLayer { layer as! AVSampleBufferDisplayLayer }
}

/// One view per read-only plugin lease. This view cannot receive desktop
/// configuration, control requests, credentials or input events.
final class PluginScreenPresentationView: ExpoView, AVPictureInPictureControllerDelegate,
  AVPictureInPictureSampleBufferPlaybackDelegate {
  let onPresentation = EventDispatcher()
  private let surface = PluginScreenSurface()
  private let images = PluginScreenImage()
  private let decodeQueue = DispatchQueue(label: "app.joko.plugin-screen", qos: .userInitiated)
  private var controller: AVPictureInPictureController?
  private var observation: NSKeyValueObservation?
  private var background: NSObjectProtocol?
  private var playback: JokoAudioSession.Lease?
  private var leaseId: String?
  private var ended = false
  private var decoding = false
  private var pending: String?
  private var hasFrame = false
  private var ready = false
  private var manualStart = false
  private var started = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    surface.display.videoGravity = .resizeAspect
    addSubview(surface)
    background = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification,
      object: nil, queue: .main) { [weak self] _ in
      guard let self, !self.ended else { return }
      guard self.ready else { self.finish("stopped"); return }
      // Automatic inline handoff can finish after the application's background
      // notification. Bound it here even if the JS thread is already suspended.
      DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
        guard let self, UIApplication.shared.applicationState == .background,
              self.controller?.isPictureInPictureActive != true else { return }
        self.finish("stopped")
      }
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    surface.frame = bounds
    prepare()
  }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { finish("stopped") } else { prepare() }
  }
  deinit {
    if let background { NotificationCenter.default.removeObserver(background) }
    observation?.invalidate()
    controller?.delegate = nil
    controller?.stopPictureInPicture()
    JokoAudioSession.release(playback)
  }

  func receive(_ frame: [String: Any]) {
    guard !ended else { return }
    guard let id = frame["leaseId"] as? String, id.count == 49,
          id.hasPrefix("extension_screen_"), id.suffix(32).allSatisfy({ "0123456789abcdef".contains($0) }),
          leaseId == nil || leaseId == id, let uri = frame["uri"] as? String else {
      finish("failed")
      return
    }
    if leaseId == nil {
      leaseId = id
      DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
        guard let self, !self.ready else { return }
        self.finish("failed")
      }
    }
    manualStart = frame["start"] as? Bool == true
    // Drop intervening images instead of accumulating a second playback queue.
    pending = uri
    prepare()
  }

  private func prepare() {
    guard !ended, window != nil, !bounds.isEmpty, leaseId != nil else { return }
    if controller == nil {
      guard AVPictureInPictureController.isPictureInPictureSupported(),
            window?.windowScene?.activationState == .foregroundActive else { finish("failed"); return }
      do {
        playback = try JokoAudioSession.acquire(replacing: nil) { session, _ in
          try session.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
          try session.setActive(true)
        }
      } catch { finish("failed"); return }
      let pip = AVPictureInPictureController(contentSource: .init(sampleBufferDisplayLayer: surface.display,
                                                                  playbackDelegate: self))
      controller = pip
      pip.delegate = self
      pip.requiresLinearPlayback = true
      observation = pip.observe(\.isPictureInPicturePossible, options: [.new]) { [weak self] _, _ in
        DispatchQueue.main.async { self?.checkReadiness() }
      }
    }
    checkReadiness()
    guard !ended, !decoding, let uri = pending else { return }
    pending = nil
    decoding = true
    let decoder = images
    decodeQueue.async { [weak self] in
      let sample = autoreleasepool { decoder.decode(uri) }
      DispatchQueue.main.async { [weak self] in
        guard let self, !self.ended else { return }
        self.decoding = false
        guard let sample else { self.finish("failed"); return }
        let display = self.surface.display
        if display.status == .failed { display.flush() }
        if display.isReadyForMoreMediaData {
          display.enqueue(sample)
          if !self.hasFrame { self.hasFrame = true; self.controller?.invalidatePlaybackState() }
        }
        self.prepare()
      }
    }
  }

  private func checkReadiness() {
    guard !ended, hasFrame, let controller, controller.isPictureInPicturePossible,
          window?.windowScene?.activationState == .foregroundActive else { return }
    if !ready {
      ready = true
      controller.canStartPictureInPictureAutomaticallyFromInline = true
      report("ready")
    }
    if manualStart && !started && !controller.isPictureInPictureActive {
      started = true
      controller.startPictureInPicture()
    }
  }
  private func report(_ status: String) {
    guard let leaseId else { return }
    onPresentation(["leaseId": leaseId, "status": status])
  }
  private func finish(_ status: String) {
    guard !ended else { return }
    ended = true
    pending = nil
    observation?.invalidate()
    observation = nil
    controller?.delegate = nil
    controller?.canStartPictureInPictureAutomaticallyFromInline = false
    controller?.stopPictureInPicture()
    controller = nil
    surface.display.flushAndRemoveImage()
    JokoAudioSession.release(playback)
    playback = nil
    report(status)
  }

  func pictureInPictureControllerDidStartPictureInPicture(_ controller: AVPictureInPictureController) {
    guard !ended, ready, self.controller === controller else { controller.stopPictureInPicture(); return }
    started = true
    report("active")
  }
  func pictureInPictureControllerDidStopPictureInPicture(_ controller: AVPictureInPictureController) {
    if self.controller === controller { finish("stopped") }
  }
  func pictureInPictureController(_ controller: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
    if self.controller === controller { finish("failed") }
  }
  func pictureInPictureController(_ controller: AVPictureInPictureController,
                                 restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completion: @escaping (Bool) -> Void) {
    completion(!ended && self.controller === controller && window != nil)
  }
  func pictureInPictureController(_ controller: AVPictureInPictureController, setPlaying playing: Bool) {
    if !playing { finish("stopped") }
  }
  func pictureInPictureControllerTimeRangeForPlayback(_ controller: AVPictureInPictureController) -> CMTimeRange {
    hasFrame && !ended ? CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity) : .invalid
  }
  func pictureInPictureControllerIsPlaybackPaused(_ controller: AVPictureInPictureController) -> Bool { !hasFrame || ended }
  func pictureInPictureController(_ controller: AVPictureInPictureController, didTransitionToRenderSize newRenderSize: CMVideoDimensions) {}
  func pictureInPictureController(_ controller: AVPictureInPictureController, skipByInterval interval: CMTime,
                                 completion: @escaping () -> Void) { completion() }
}
