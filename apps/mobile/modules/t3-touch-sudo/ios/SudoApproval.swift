import LocalAuthentication
import UIKit

/// One request from its bytes to its signature. There is never more than one open, it ends once,
/// and its late results can only end itself.
@MainActor
final class SudoApproval {
  typealias Done = @MainActor (Result<Data, Refusal>) -> Void

  private static var current: SudoApproval?

  private let window: UIWindow
  /// For this request's touch alone. Made anew each time, so no earlier touch counts.
  private let context = LAContext()
  private var done: Done?
  private var leaving: NSObjectProtocol?

  static func start(_ bytes: Data, done: @escaping Done) {
    do {
      let request = try SudoRequest(bytes: bytes)
      let machine = try ActiveKey.check(request)
      let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      guard current == nil, let scene = scenes.first(where: { $0.activationState == .foregroundActive })
      else { throw Refusal.busy }
      let approval = SudoApproval(in: scene, done: done)
      current = approval
      approval.show(request, bytes, machine)
    } catch {
      done(.failure(error as? Refusal ?? .failed))
    }
  }

  /// A window of its own, above alerts (2,000) and the keyboard (10,000,001), so nothing the app
  /// draws can cover the sheet. It never becomes the key window: JavaScript can add views to that.
  private init(in scene: UIWindowScene, done: @escaping Done) {
    self.done = done
    scene.windows.forEach { $0.endEditing(true) }
    window = UIWindow(windowScene: scene)
    window.windowLevel = UIWindow.Level(rawValue: 20_000_000)
    window.rootViewController = UIViewController()
    window.isHidden = false
  }

  private func show(_ request: SudoRequest, _ bytes: Data, _ machine: String) {
    // Leaving the app decides nothing. The touch itself only makes the app inactive, which is
    // why this waits for the background.
    leaving = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
    ) { [weak self] _ in MainActor.assumeIsolated { self?.end(.failure(.cancelled), animated: false) } }

    let context = context
    let sheet = SudoSheet(request, machine: machine) { approved in
      guard approved else { return self.end(.failure(.cancelled)) }
      Task { self.end(await Task.detached { Self.sign(bytes, request, context) }.value) }
    }
    window.rootViewController?.present(sheet, animated: true)
  }

  nonisolated private static func sign(
    _ bytes: Data, _ request: SudoRequest, _ context: LAContext
  ) -> Result<Data, Refusal> {
    do {
      // The sheet may have been open for a while.
      let machine = try ActiveKey.check(request)
      return .success(
        try ActiveKey.sign(bytes, reason: "Run this command as root on \(machine)", context: context))
    } catch {
      return .failure(error as? Refusal ?? .failed)
    }
  }

  /// The first end counts. A touch still waiting is called off, and what it answers is dropped.
  private func end(_ result: Result<Data, Refusal>, animated: Bool = true) {
    guard let done else { return }
    self.done = nil
    context.invalidate()
    leaving.map { NotificationCenter.default.removeObserver($0) }
    let close = {
      self.window.isHidden = true
      Self.current = nil
      done(result)
    }
    guard animated, let root = window.rootViewController, root.presentedViewController != nil
    else { return close() }
    root.dismiss(animated: true, completion: close)
  }
}
