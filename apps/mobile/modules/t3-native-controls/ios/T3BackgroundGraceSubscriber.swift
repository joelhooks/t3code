import ExpoModulesCore
import UIKit
import os

/// Keeps the app running after it leaves the screen, so a short switch keeps its connection. JS ends
/// it once nothing is in flight (`createBackgroundGrace`); iOS's own limit is the backstop.
public final class T3BackgroundGraceSubscriber: ExpoAppDelegateSubscriber {
  private static let log = os.Logger(subsystem: "T3", category: "background-grace")
  private static var task = UIBackgroundTaskIdentifier.invalid
  private static var began = Date()

  // Control Center and notification banners only make the app inactive, so they never get here.
  public func applicationDidEnterBackground(_ application: UIApplication) {
    guard Self.task == .invalid else { return }
    Self.began = Date()
    Self.task = application.beginBackgroundTask(withName: "T3 connection grace") {
      Self.end("iOS limit")
    }
    Self.log.notice("began")
  }

  public func applicationWillEnterForeground(_ application: UIApplication) {
    Self.end("return")
  }

  static func end(_ reason: String) {
    guard task != .invalid else { return }
    log.notice("ended by \(reason, privacy: .public) after \(Date().timeIntervalSince(began), format: .fixed(precision: 1), privacy: .public) s")
    UIApplication.shared.endBackgroundTask(task)
    task = .invalid
  }
}
