import ExpoModulesCore

/// Everything JavaScript can ask for. Only `approve` signs, only bytes that parse as a request,
/// and only after the sheet and a touch. The others answer nil, or the refusal.
public final class T3TouchSudoModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3TouchSudo")

    AsyncFunction("isAvailable") { () -> Bool in ActiveKey.currentFingers() != nil }
    AsyncFunction("getKey") { () -> [String: Any]? in ActiveKey.describe() }
    AsyncFunction("makeKey") { () -> String? in refusal { try ActiveKey.make() } }
    AsyncFunction("confirmMachine") { (id: String, name: String) -> String? in
      refusal { try ActiveKey.confirm(machineID: id, machine: name) }
    }
    AsyncFunction("forgetKey") { () -> String? in refusal { try ActiveKey.forget() } }

    /// Resolves to `{ signature }` in base64 or `{ refusal }`.
    AsyncFunction("approve") { (bytes: Data, promise: Promise) in
      MainActor.assumeIsolated {
        SudoApproval.start(bytes) { result in
          switch result {
          case .success(let signature): promise.resolve(["signature": signature.base64EncodedString()])
          case .failure(let refusal): promise.resolve(["refusal": refusal.rawValue])
          }
        }
      }
    }.runOnQueue(.main)
  }
}

private func refusal(_ work: () throws -> Void) -> String? {
  do {
    try work()
    return nil
  } catch {
    return (error as? Refusal ?? .failed).rawValue
  }
}
