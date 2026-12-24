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
  private var started = false
  private var onHeat: ((Int) -> Void)?

  /// A restarted JS calls this again with a new module, which takes over.
  func start(onHeat: @escaping (Int) -> Void) {
    self.onHeat = onHeat
    guard !started else { return }
    started = true
    UIDevice.current.isBatteryMonitoringEnabled = true
    NotificationCenter.default.addObserver(
      self, selector: #selector(thermalStateChanged), name: ProcessInfo.thermalStateDidChangeNotification, object: nil)
    PowerReports.shared.start()
  }

  // Posted on any queue.
  @objc nonisolated private func thermalStateChanged() {
    Task { @MainActor in
      self.thermalChanges += 1
      self.onHeat?(ProcessInfo.processInfo.thermalState.rawValue)
    }
  }

  /// `battery` is 0 to 1, and below 0 when unknown, as in a simulator.
  func snapshot() -> [String: Double] {
    let state = UIDevice.current.batteryState
    return [
      "battery": Double(UIDevice.current.batteryLevel),
      "pluggedIn": state == .charging || state == .full ? 1 : 0,
      "lowPower": ProcessInfo.processInfo.isLowPowerModeEnabled ? 1 : 0,
      "thermal": Double(ProcessInfo.processInfo.thermalState.rawValue),
      "thermalChanges": Double(thermalChanges),
      "processStartedAt": processStartedAt,
    ]
  }
}
