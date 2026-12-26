import CryptoKit
import Foundation
import LocalAuthentication

// A simulator has no key behind a touch, so this lets people look at the sheet there. A build for
// a real phone gets only the last line: `scripts/touch-sudo/check-build.ts` proves it.
#if targetEnvironment(simulator)
  typealias ActiveKey = SimulatorKey

  /// Stands in for `SudoKey` with a software key that is made on the spot and never saved. No
  /// machine may pin it: anybody could sign with it.
  enum SimulatorKey {
    /// Longer than 15 bytes on purpose: Swift hides shorter texts from a search of the program.
    private static let warning = "SIMULATOR, NO REAL KEY: "

    nonisolated(unsafe) private static var key: P256.Signing.PrivateKey?
    nonisolated(unsafe) private static var confirmed: (id: String, machine: String)?

    static func currentFingers() -> Data? { Data(warning.utf8) }

    static func make() throws { (key, confirmed) = (P256.Signing.PrivateKey(), nil) }

    static func forget() throws { (key, confirmed) = (nil, nil) }

    static func confirm(machineID: String, machine: String) throws { confirmed = (machineID, machine) }

    static func describe() -> [String: Any]? {
      guard let publicKey = key?.publicKey.x963Representation else { return nil }
      var fields: [String: Any] = [
        "fingersChanged": false,
        "publicKey": publicKey.base64EncodedString(),
        "fingerprint": SHA256.hash(data: publicKey).map { String(format: "%02x", $0) }.joined()
      ]
      fields["machineId"] = confirmed?.id
      fields["machine"] = confirmed?.machine
      return fields
    }

    /// The sheet's title starts with the warning, in its largest letters.
    static func check(_ request: SudoRequest) throws -> String {
      guard key != nil, let confirmed else { throw Refusal.notSetUp }
      guard request.isFor(machineID: confirmed.id, machine: confirmed.machine) else { throw Refusal.unknownMachine }
      guard !request.isLongExpired(at: Date()) else { throw Refusal.expired }
      return warning + confirmed.machine
    }

    static func sign(_ bytes: Data, reason _: String, context _: LAContext) throws -> Data {
      guard let key else { throw Refusal.notSetUp }
      return try key.signature(for: bytes).derRepresentation
    }
  }
#else
  typealias ActiveKey = SudoKey
#endif
