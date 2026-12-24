import Foundation
import MetricKit

/// iOS hands each report over once, about daily, and to whichever run of the app comes next. So the
/// numbers are kept here until JS has saved them. Call stacks are never read.
final class PowerReports: NSObject, MXMetricManagerSubscriber {
  static let shared = PowerReports()
  private static let key = "t3.power.reports"
  private static let mostKept = 30
  private let lock = NSLock()

  func start() {
    MXMetricManager.shared.add(self)
  }

  func waiting() -> [[String: Any]] {
    lock.withLock { saved() }
  }

  func remove(_ ids: [String]) {
    lock.withLock {
      UserDefaults.standard.set(saved().filter { !ids.contains($0["id"] as? String ?? "") }, forKey: Self.key)
    }
  }

  func didReceive(_ payloads: [MXMetricPayload]) {
    keep(payloads.map(Self.day))
  }

  func didReceive(_ payloads: [MXDiagnosticPayload]) {
    keep(payloads.map(Self.problems))
  }

  private func saved() -> [[String: Any]] {
    UserDefaults.standard.array(forKey: Self.key) as? [[String: Any]] ?? []
  }

  private func keep(_ reports: [[String: Any]]) {
    lock.withLock {
      UserDefaults.standard.set(Array((saved() + reports).suffix(Self.mostKept)), forKey: Self.key)
    }
  }

  private static func report(_ kind: String, _ from: Date, _ to: Date, _ values: [String: Any?]) -> [String: Any] {
    var report = values.compactMapValues { $0 }
    report["kind"] = kind
    report["id"] = UUID().uuidString
    report["from"] = from.timeIntervalSince1970 * 1000
    report["until"] = to.timeIntervalSince1970 * 1000
    return report
  }

  private static func seconds(_ time: Measurement<UnitDuration>?) -> Double? {
    time?.converted(to: .seconds).value
  }

  private static func megabytes(_ size: Measurement<UnitInformationStorage>?) -> Double? {
    size?.converted(to: .megabytes).value
  }

  private static func day(_ payload: MXMetricPayload) -> [String: Any] {
    let time = payload.applicationTimeMetrics
    let network = payload.networkTransferMetrics
    let foreground = payload.applicationExitMetrics?.foregroundExitData
    let background = payload.applicationExitMetrics?.backgroundExitData
    return report("day", payload.timeStampBegin, payload.timeStampEnd, [
      "build": payload.metaData?.applicationBuildVersion,
      "mixedBuilds": payload.includesMultipleApplicationVersions ? 1 : 0,
      "cpuSeconds": seconds(payload.cpuMetrics?.cumulativeCPUTime),
      "gpuSeconds": seconds(payload.gpuMetrics?.cumulativeGPUTime),
      "foregroundSeconds": seconds(time?.cumulativeForegroundTime),
      "backgroundSeconds": seconds(time?.cumulativeBackgroundTime),
      "backgroundAudioSeconds": seconds(time?.cumulativeBackgroundAudioTime),
      "cellularDownMB": megabytes(network?.cumulativeCellularDownload),
      "cellularUpMB": megabytes(network?.cumulativeCellularUpload),
      "wifiDownMB": megabytes(network?.cumulativeWifiDownload),
      "wifiUpMB": megabytes(network?.cumulativeWifiUpload),
      "luminance": payload.displayMetrics?.averagePixelLuminance?.averageMeasurement.value,
      "peakMemoryMB": megabytes(payload.memoryMetrics?.peakMemoryUsage),
      "suspendedMemoryMB": megabytes(payload.memoryMetrics?.averageSuspendedMemory.averageMeasurement),
      "diskWritesMB": megabytes(payload.diskIOMetrics?.cumulativeLogicalWrites),
      "exitsOnScreen": foreground.map {
        [
          "normal": $0.cumulativeNormalAppExitCount,
          "memoryLimit": $0.cumulativeMemoryResourceLimitExitCount,
          "watchdog": $0.cumulativeAppWatchdogExitCount,
          "abnormal": $0.cumulativeAbnormalExitCount,
          "badAccess": $0.cumulativeBadAccessExitCount,
          "illegalInstruction": $0.cumulativeIllegalInstructionExitCount,
        ]
      },
      "exitsInBackground": background.map {
        [
          "normal": $0.cumulativeNormalAppExitCount,
          "memoryLimit": $0.cumulativeMemoryResourceLimitExitCount,
          "memoryPressure": $0.cumulativeMemoryPressureExitCount,
          "cpuLimit": $0.cumulativeCPUResourceLimitExitCount,
          "watchdog": $0.cumulativeAppWatchdogExitCount,
          "backgroundTime": $0.cumulativeBackgroundTaskAssertionTimeoutExitCount,
          "lockedFile": $0.cumulativeSuspendedWithLockedFileExitCount,
          "abnormal": $0.cumulativeAbnormalExitCount,
          "badAccess": $0.cumulativeBadAccessExitCount,
          "illegalInstruction": $0.cumulativeIllegalInstructionExitCount,
        ]
      },
    ])
  }

  private static func problems(_ payload: MXDiagnosticPayload) -> [String: Any] {
    let hangs = payload.hangDiagnostics ?? []
    let all: [[MXDiagnostic]?] = [
      payload.crashDiagnostics, hangs, payload.cpuExceptionDiagnostics,
      payload.diskWriteExceptionDiagnostics, payload.appLaunchDiagnostics,
    ]
    // Each problem names its own build.
    let builds = all.compactMap { $0 }.joined().map(\.metaData.applicationBuildVersion)
    return report("problems", payload.timeStampBegin, payload.timeStampEnd, [
      "build": builds.max(),
      "mixedBuilds": Set(builds).count > 1 ? 1 : 0,
      "hangs": hangs.count,
      "longestHangSeconds": hangs.compactMap { seconds($0.hangDuration) }.max(),
      "cpuExceptions": payload.cpuExceptionDiagnostics?.count ?? 0,
      "diskWriteExceptions": payload.diskWriteExceptionDiagnostics?.count ?? 0,
      "slowLaunches": payload.appLaunchDiagnostics?.count ?? 0,
      "crashes": (payload.crashDiagnostics ?? []).map(kinds),
    ])
  }

  private static func kinds(_ crash: MXCrashDiagnostic) -> [String: Any] {
    let kinds: [String: Any?] = [
      "build": crash.metaData.applicationBuildVersion,
      "exceptionType": crash.exceptionType?.intValue,
      "signal": crash.signal?.intValue,
      "reason": crash.terminationReason,
    ]
    return kinds.compactMapValues { $0 }
  }
}
