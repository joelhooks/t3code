import AVFoundation
import CoreHaptics
import UIKit

@MainActor
final class T3TactileInkHapticsEngine: NSObject {
  private let configureRecordingSession: Bool
  private var enabled = true
  private nonisolated(unsafe) var engine: CHHapticEngine?
  private var engineGeneration: UInt64 = 0
  private nonisolated(unsafe) var savedRecordingHapticsPreference: Bool?
  private var texture: (any CHHapticAdvancedPatternPlayer)?
  private var transient: (any CHHapticPatternPlayer)?
  private var silence: DispatchWorkItem?
  private var lastModulation: TimeInterval = 0
  private var lastGrain: TimeInterval = 0
  private var distance: Double = 0

  init(configureRecordingSession: Bool) {
    self.configureRecordingSession = configureRecordingSession
    super.init()
    for name in [UIApplication.didEnterBackgroundNotification, UIApplication.willResignActiveNotification] {
      NotificationCenter.default.addObserver(self, selector: #selector(suspendHaptics(_:)), name: name, object: nil)
    }
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    engine?.stop(completionHandler: nil)
    if let saved = savedRecordingHapticsPreference {
      try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(saved)
      savedRecordingHapticsPreference = nil
    }
  }

  func setEnabled(_ enabled: Bool) {
    self.enabled = enabled
    if !enabled { stop() }
  }

  func prewarm() {
    #if !targetEnvironment(simulator)
    guard enabled, CHHapticEngine.capabilitiesForHardware().supportsHaptics,
          UIApplication.shared.applicationState == .active else { return }
    if engine == nil {
      _ = createEngine()
    }
    engine?.start(completionHandler: { _ in })
    #endif
  }

  func beginStroke() {
    cancelStroke()
    guard let engine = startEngine() else { return }
    tap(intensity: 0.22, sharpness: 0.28)
    lastGrain = CACurrentMediaTime()
    distance = 0

    do {
      let event = CHHapticEvent(
        eventType: .hapticContinuous,
        parameters: [
          CHHapticEventParameter(parameterID: .hapticIntensity, value: 1),
          CHHapticEventParameter(parameterID: .hapticSharpness, value: 0),
        ],
        relativeTime: 0,
        duration: 30
      )
      let pattern = try CHHapticPattern(events: [event], parameters: [])
      let player = try engine.makeAdvancedPlayer(with: pattern)
      player.loopEnabled = true
      player.isMuted = true
      try player.start(atTime: CHHapticTimeImmediate)
      texture = player
      muteTexture()
    } catch {
      stop()
    }
  }

  func updateMotion(speedPointsPerSecond speed: Double, travelDistancePoints travel: Double, pressure: Double?) {
    guard texture != nil else { return }
    let now = CACurrentMediaTime()
    if speed < 12 {
      if now - lastModulation >= 0.016 { muteTexture() }
      return
    }

    distance += travel
    let amount = Float(0.8 * speed / (speed + 350) + 0.2 * (pressure ?? 0.5))
    if distance >= 11 && now - lastGrain >= 0.028 {
      distance.formTruncatingRemainder(dividingBy: 11)
      lastGrain = now
      tap(intensity: 0.14 + 0.08 * amount, sharpness: 0.26 + 0.10 * amount)
    }

    guard now - lastModulation >= 0.016 else { return }
    modulate(intensity: 0.16 + 0.18 * amount, sharpness: 0.22 + 0.16 * amount)
    // UIKit stops delivering moves when the finger rests on the glass.
    silence?.cancel()
    let silence = DispatchWorkItem { [weak self] in self?.muteTexture() }
    self.silence = silence
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(55), execute: silence)
  }

  func endStroke() {
    guard texture != nil else { return }
    cancelStroke()
    tap(intensity: 0.16, sharpness: 0.24)
  }

  func cancelStroke() {
    silence?.cancel()
    silence = nil
    try? texture?.stop(atTime: CHHapticTimeImmediate)
    texture = nil
    try? transient?.stop(atTime: CHHapticTimeImmediate)
    transient = nil
  }

  func playPreviewTap() {
    guard startEngine() != nil else { return }
    tap(intensity: 0.24, sharpness: 0.30)
  }

  @objc private func suspendHaptics(_ notification: Notification) {
    stop()
  }

  func stop() {
    cancelStroke()
    engineGeneration &+= 1
    engine?.stop(completionHandler: nil)
    engine = nil
    restoreRecordingSessionIfNeeded()
  }

  private func restoreRecordingSessionIfNeeded() {
    guard let saved = savedRecordingHapticsPreference else { return }
    savedRecordingHapticsPreference = nil
    try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(saved)
  }

  private func createEngine() -> CHHapticEngine? {
    #if targetEnvironment(simulator)
    return nil
    #else
    let session = AVAudioSession.sharedInstance()
    if configureRecordingSession {
      if savedRecordingHapticsPreference == nil {
        savedRecordingHapticsPreference = session.allowHapticsAndSystemSoundsDuringRecording
      }
      try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    }
    do {
      let engine = configureRecordingSession
        ? try CHHapticEngine(audioSession: session)
        : try CHHapticEngine()
      engine.playsHapticsOnly = true
      engine.isAutoShutdownEnabled = true
      engineGeneration &+= 1
      let generation = engineGeneration
      let invalidate: @Sendable () -> Void = { [weak self] in
        Task { @MainActor [weak self] in
          guard let self, self.engineGeneration == generation else { return }
          self.stop()
        }
      }
      engine.stoppedHandler = { @Sendable _ in invalidate() }
      engine.resetHandler = { @Sendable in invalidate() }
      self.engine = engine
      return engine
    } catch {
      restoreRecordingSessionIfNeeded()
      return nil
    }
    #endif
  }

  private func startEngine() -> CHHapticEngine? {
    #if targetEnvironment(simulator)
    return nil
    #else
    guard enabled, CHHapticEngine.capabilitiesForHardware().supportsHaptics,
          UIApplication.shared.applicationState == .active else { return nil }
    if let existing = engine {
      do {
        try existing.start()
        return existing
      } catch {
        stop()
      }
    }
    guard let created = createEngine() else { return nil }
    do {
      try created.start()
      return created
    } catch {
      stop()
      return nil
    }
    #endif
  }

  private func muteTexture() {
    silence?.cancel()
    modulate(intensity: 0, sharpness: 0)
    silence = nil
  }

  private func modulate(intensity: Float, sharpness: Float) {
    guard let texture else { return }
    lastModulation = CACurrentMediaTime()
    do {
      // Core Haptics multiplies the event intensity and adds the sharpness offset.
      try texture.sendParameters([
        CHHapticDynamicParameter(parameterID: .hapticIntensityControl, value: intensity, relativeTime: 0),
        CHHapticDynamicParameter(parameterID: .hapticSharpnessControl, value: sharpness, relativeTime: 0),
      ], atTime: CHHapticTimeImmediate)
      texture.isMuted = intensity == 0
    } catch {
      stop()
    }
  }

  private func tap(intensity: Float, sharpness: Float) {
    guard let engine else { return }
    let event = CHHapticEvent(
      eventType: .hapticTransient,
      parameters: [
        CHHapticEventParameter(parameterID: .hapticIntensity, value: intensity),
        CHHapticEventParameter(parameterID: .hapticSharpness, value: sharpness),
      ],
      relativeTime: 0
    )
    do {
      let pattern = try CHHapticPattern(events: [event], parameters: [])
      transient = try engine.makePlayer(with: pattern)
      try transient?.start(atTime: CHHapticTimeImmediate)
    } catch {
      transient = nil
    }
  }
}
