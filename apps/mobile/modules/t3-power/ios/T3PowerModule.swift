import ExpoModulesCore
import UIKit

public final class T3PowerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3Power")
    Events("heat")

    /// Nothing is watched or kept before this, so a build without telemetry never collects.
    AsyncFunction("start") { [weak self] () async in
      await PowerState.shared.start { state in self?.sendEvent("heat", ["state": state]) }
    }
    AsyncFunction("snapshot") { () async -> [String: Double] in await PowerState.shared.snapshot() }
    AsyncFunction("reports") { () -> [[String: Any]] in PowerReports.shared.waiting() }
    AsyncFunction("removeReports") { (ids: [String]) in PowerReports.shared.remove(ids) }
  }
}

@MainActor
private final class PowerState {
  static let shared = PowerState()

  /// Outlives a restart of JS, which is how the two kinds of start are told apart.
  private let processStartedAt = Date().timeIntervalSince1970 * 1000
  private var thermalChanges = 0
  /// Since the last snapshot. Only a change or a snapshot moves the clock, so nothing runs in between.
  private var secondsInState = [0.0, 0.0, 0.0, 0.0]
  private var worstState = 0
  private var state = 0
  private var stateSince = ProcessInfo.processInfo.systemUptime
  private var started = false
  private var onHeat: ((Int) -> Void)?

  /// A restarted JS calls this again with a new module, which takes over.
  func start(onHeat: @escaping (Int) -> Void) {
    self.onHeat = onHeat
    guard !started else { return }
    started = true
    note(ProcessInfo.processInfo.thermalState)
    UIDevice.current.isBatteryMonitoringEnabled = true
    NotificationCenter.default.addObserver(
      self, selector: #selector(thermalStateChanged), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    PowerReports.shared.start()
  }

  // Posted on any queue.
  @objc nonisolated private func thermalStateChanged() {
    Task { @MainActor in
      self.thermalChanges += 1
      self.note(ProcessInfo.processInfo.thermalState)
      self.onHeat?(self.state)
    }
  }

  private func note(_ next: ProcessInfo.ThermalState) {
    let now = ProcessInfo.processInfo.systemUptime
    secondsInState[state] += now - stateSince
    stateSince = now
    state = min(max(next.rawValue, 0), 3)
    worstState = max(worstState, state)
  }

  /// `battery` is 0 to 1, and below 0 when unknown, as in a simulator.
  func snapshot() -> [String: Double] {
    let charge = UIDevice.current.batteryState
    note(ProcessInfo.processInfo.thermalState)
    defer {
      secondsInState = [0, 0, 0, 0]
      worstState = state
    }
    return [
      "battery": Double(UIDevice.current.batteryLevel),
      "pluggedIn": charge == .charging || charge == .full ? 1 : 0,
      "lowPower": ProcessInfo.processInfo.isLowPowerModeEnabled ? 1 : 0,
      "thermal": Double(state),
      "worstThermal": Double(worstState),
      "nominalSeconds": secondsInState[0],
      "fairSeconds": secondsInState[1],
      "seriousSeconds": secondsInState[2],
      "criticalSeconds": secondsInState[3],
      "thermalChanges": Double(thermalChanges),
      "processStartedAt": processStartedAt,
    ]
  }
}
