import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// The one key this module signs with. It lives in the Secure Enclave and can't be read out.
enum SudoKey {
  /// What was true when the key was made, and the machine Joel confirmed. None of it is secret,
  /// and none of it can sign: losing it only means setting up again.
  private struct Setup: Codable {
    var fingers: Data
    var machineID: String?
    var machine: String?
  }

  private static let tag = Data("codes.t3.touch-sudo.v1".utf8)
  private static let setupKey = "codes.t3.touch-sudo.v1"

  private static var setup: Setup? {
    get {
      UserDefaults.standard.data(forKey: setupKey).flatMap { try? JSONDecoder().decode(Setup.self, from: $0) }
    }
    set { UserDefaults.standard.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: setupKey) }
  }

  /// A mark of the enrolled fingerprints, or nil while Touch ID can't be used. Touch ID only:
  /// a face is recognised without the person doing anything.
  static func currentFingers() -> Data? {
    let context = LAContext()
    guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
      context.biometryType == .touchID
    else { return nil }
    return context.domainState.biometry.stateHash
  }

  /// Makes a new key and drops the old one, with the machine it was confirmed for.
  static func make() throws {
    guard let fingers = currentFingers() else { throw Refusal.touchUnavailable }
    try forget()
    // Only for signing, only on this phone, only with the fingers enrolled now, never a passcode.
    guard
      let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], nil)
    else { throw Refusal.failed }
    let attributes: [CFString: Any] = [
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits: 256,
      kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
      kSecPrivateKeyAttrs: [
        kSecAttrIsPermanent: true,
        kSecAttrApplicationTag: tag,
        kSecAttrAccessControl: access
      ] as [CFString: Any]
    ]
    guard SecKeyCreateRandomKey(attributes as CFDictionary, nil) != nil else { throw Refusal.failed }
    setup = Setup(fingers: fingers)
  }

  /// Joel compared the id on both screens. The sheet refuses every other machine from here on.
  static func confirm(machineID: String, machine: String) throws {
    guard publicKey() != nil, var setup else { throw Refusal.notSetUp }
    guard SudoRequest.isID(machineID), !machine.isEmpty, SudoRequest.isPrintableASCII(machine)
    else { throw Refusal.malformed }
    setup.machineID = machineID
    setup.machine = machine
    self.setup = setup
  }

  static func forget() throws {
    let status = SecItemDelete([kSecClass: kSecClassKey, kSecAttrApplicationTag: tag] as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { throw Refusal.failed }
    setup = nil
  }

  /// What the settings page shows. Nil before setup; without `publicKey` the key is gone and has
  /// to be made again.
  static func describe() -> [String: Any]? {
    guard let setup else { return nil }
    let fingers = currentFingers()
    let publicKey = publicKey()
    // While Touch ID is locked nobody can tell whether fingers changed, so don't claim it.
    var key: [String: Any] = ["fingersChanged": fingers != nil && fingers != setup.fingers]
    key["publicKey"] = publicKey?.base64EncodedString()
    key["fingerprint"] = publicKey.map(fingerprint)
    key["machineId"] = setup.machineID
    key["machine"] = setup.machine
    return key
  }

  /// The 65-byte uncompressed point.
  private static func publicKey() -> Data? {
    privateKey(LAContext()).flatMap(SecKeyCopyPublicKey).flatMap { SecKeyCopyExternalRepresentation($0, nil) as Data? }
  }

  /// SHA-256 of the public key, in hex.
  private static func fingerprint(_ publicKey: Data) -> String {
    SHA256.hash(data: publicKey).map { String(format: "%02x", $0) }.joined()
  }

  /// Every refusal that doesn't need the sheet, asked again right before signing. Returns the
  /// machine's name as Joel confirmed it, which is the one the sheet shows.
  static func check(_ request: SudoRequest) throws -> String {
    guard let setup, let machineID = setup.machineID, let machine = setup.machine else { throw Refusal.notSetUp }
    guard request.isFor(machineID: machineID, machine: machine) else { throw Refusal.unknownMachine }
    guard !request.isLongExpired(at: Date()) else { throw Refusal.expired }
    guard let fingers = currentFingers() else { throw Refusal.touchUnavailable }
    guard fingers == setup.fingers else { throw Refusal.fingersChanged }
    guard privateKey(LAContext()) != nil else { throw Refusal.notSetUp }
    return machine
  }

  /// Asks for the touch and signs. Waits for the finger, so never call it on the main thread.
  static func sign(_ bytes: Data, reason: String, context: LAContext) throws -> Data {
    context.localizedReason = reason
    context.localizedFallbackTitle = ""
    context.touchIDAuthenticationAllowableReuseDuration = 0
    guard let key = privateKey(context) else { throw Refusal.notSetUp }
    var failure: Unmanaged<CFError>?
    if let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, bytes as CFData, &failure) {
      return signature as Data
    }
    throw refusal(for: failure?.takeRetainedValue() as Error?)
  }

  /// iOS reports the same event as its own Touch ID error or as one of the keychain's.
  private static func refusal(for error: Error?) -> Refusal {
    if let error = error as? LAError {
      switch error.code {
      case .userCancel, .appCancel, .systemCancel, .invalidContext: return .cancelled
      case .biometryLockout, .biometryNotAvailable: return .touchUnavailable
      default: return .failed
      }
    }
    let error = error as NSError?
    let isCancel = error?.domain == NSOSStatusErrorDomain && error?.code == Int(errSecUserCanceled)
    return isCancel ? .cancelled : .failed
  }

  /// Finding the key asks for nothing; using it asks for the touch.
  private static func privateKey(_ context: LAContext) -> SecKey? {
    let query: [CFString: Any] = [
      kSecClass: kSecClassKey,
      kSecAttrApplicationTag: tag,
      kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
      kSecReturnRef: true,
      kSecUseAuthenticationContext: context
    ]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let item else { return nil }
    return (item as! SecKey)  // swiftlint:disable:this force_cast
  }
}
