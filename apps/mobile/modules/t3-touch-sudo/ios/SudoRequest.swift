import Foundation

/// Why a request is refused. The raw value is all JavaScript gets.
enum Refusal: String, Error {
  /// Not `rat-sudo-request-v1` exactly as the checker writes it.
  case malformed
  /// The phone has no key, or no machine was confirmed for it.
  case notSetUp = "not-set-up"
  /// Another machine's id or name than the confirmed one.
  case unknownMachine = "unknown-machine"
  case expired
  /// Touch ID isn't usable now: locked out, switched off or not on this phone.
  case touchUnavailable = "touch-unavailable"
  /// The phone's fingerprints changed, so the key is gone for good.
  case fingersChanged = "fingers-changed"
  /// A sheet is already open, or the app isn't in front.
  case busy
  /// Closed or left without a touch. That is neither approved nor declined.
  case cancelled
  case failed
}

/// Swift's `==` takes two spellings of one letter as equal, so nothing here is compared that way.
func sameBytes(_ one: String, _ other: String) -> Bool { one.utf8.elementsEqual(other.utf8) }

/// One command to run as root, read from the bytes the checker wrote.
struct SudoRequest {
  static let header = "rat-sudo-request-v1\n"
  /// The phone's clock can be off, and only the checker decides, so be generous.
  static let clockSlack = 600

  let machineID, machine, nonce: String
  let created, expires, uid: Int
  let user, runAs, cwd, program: String
  let args, env: [String]
  let stdin, thread, reason: String

  /// Reads the fields in the one allowed order. Anything unexpected is refused, never repaired.
  init(bytes: Data) throws {
    guard bytes.count <= 4096 else { throw Refusal.malformed }
    var reader = Reader(rest: [UInt8](bytes)[...])
    guard reader.skip(Self.header) else { throw Refusal.malformed }
    machineID = try reader.ascii("machine-id")
    machine = try reader.ascii("machine")
    nonce = try reader.ascii("nonce")
    created = try reader.number("created")
    expires = try reader.number("expires")
    uid = try reader.number("uid")
    user = try reader.ascii("user")
    runAs = try reader.ascii("run-as")
    cwd = try reader.ascii("cwd")
    program = try reader.ascii("program")
    args = try reader.list("arg")
    env = try reader.list("env")
    stdin = try reader.ascii("stdin")
    thread = try reader.text("thread", limit: 120)
    reason = try reader.text("reason", limit: 200)

    let names = env.map { $0.utf8.prefix { $0 != UInt8(ascii: "=") } }
    let programParts = Self.parts(program.utf8[...])
    guard reader.rest.isEmpty,
      Self.isID(machineID), Self.isID(nonce), !machine.isEmpty, !user.isEmpty, uid <= UInt32.max,
      expires == created + 600, sameBytes(runAs, "root"), sameBytes(cwd, "/"), sameBytes(stdin, "empty"),
      programParts.count > 1, programParts[0].isEmpty,
      programParts.dropFirst().allSatisfy({ !$0.isEmpty && !Self.isDots($0) }),
      args.count <= 32, !args.contains(where: Self.isRelativePath),
      env.count <= 32, zip(names, env).allSatisfy({ Self.isName($0) && $0.count < $1.utf8.count }),
      zip(names, names.dropFirst()).allSatisfy({ $0.lexicographicallyPrecedes($1) }),
      written == bytes
    else { throw Refusal.malformed }
  }

  /// The request written again. It must equal the bytes it was read from.
  var written: Data {
    var out = Self.header
    func put(_ name: String, _ value: String) { out += "\(name) \(value.utf8.count)\n\(value)\n" }
    put("machine-id", machineID)
    put("machine", machine)
    put("nonce", nonce)
    put("created", String(created))
    put("expires", String(expires))
    put("uid", String(uid))
    put("user", user)
    put("run-as", runAs)
    put("cwd", cwd)
    put("program", program)
    args.forEach { put("arg", $0) }
    env.forEach { put("env", $0) }
    put("stdin", stdin)
    put("thread", thread)
    put("reason", reason)
    return Data(out.utf8)
  }

  /// Whether it comes from the machine Joel confirmed: its id and its name.
  func isFor(machineID: String, machine: String) -> Bool {
    sameBytes(self.machineID, machineID) && sameBytes(self.machine, machine)
  }

  func isLongExpired(at now: Date) -> Bool {
    Int(now.timeIntervalSince1970) > expires + Self.clockSlack
  }

  static func isID(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
  }

  static func isPrintableASCII(_ value: String) -> Bool {
    value.utf8.allSatisfy { (0x20...0x7E).contains($0) }
  }

  private typealias Bytes = Substring.UTF8View

  private static func parts(_ path: Bytes) -> [Bytes] {
    path.split(separator: UInt8(ascii: "/"), omittingEmptySubsequences: false)
  }

  private static func isDots(_ part: Bytes) -> Bool {
    part.elementsEqual(".".utf8) || part.elementsEqual("..".utf8)
  }

  /// `a/b`, `..` or `--file=./x`: what it means would depend on a folder.
  private static func isRelativePath(_ arg: String) -> Bool {
    var path = arg.utf8[...]
    if path.first == UInt8(ascii: "-"), let equals = path.firstIndex(of: UInt8(ascii: "=")) {
      path = path[path.index(after: equals)...]
    }
    let parts = parts(path)
    return (parts.count > 1 && !parts[0].isEmpty) || parts.contains(where: isDots)
  }

  /// A variable's name: letters, digits and `_`, not starting with a digit.
  private static func isName(_ name: Bytes) -> Bool {
    guard let first = name.first, !(48...57).contains(first) else { return false }
    return name.allSatisfy {
      (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == UInt8(ascii: "_")
    }
  }

  private struct Reader {
    var rest: ArraySlice<UInt8>

    mutating func skip(_ literal: String) -> Bool {
      guard rest.starts(with: literal.utf8) else { return false }
      rest = rest.dropFirst(literal.utf8.count)
      return true
    }

    /// `<name> <length>\n<value>\n`
    mutating func value(_ name: String) throws -> String {
      guard skip(name + " ") else { throw Refusal.malformed }
      let digits = rest.prefix { (48...57).contains($0) }
      guard (1...4).contains(digits.count), digits.count == 1 || digits.first != 48,
        let length = Int(String(decoding: digits, as: UTF8.self))
      else { throw Refusal.malformed }
      rest = rest.dropFirst(digits.count)
      guard skip("\n"), rest.count > length,
        let value = String(validating: rest.prefix(length), as: UTF8.self)
      else { throw Refusal.malformed }
      rest = rest.dropFirst(length)
      guard skip("\n") else { throw Refusal.malformed }
      return value
    }

    mutating func ascii(_ name: String) throws -> String {
      let value = try value(name)
      guard isPrintableASCII(value) else { throw Refusal.malformed }
      return value
    }

    mutating func number(_ name: String) throws -> Int {
      let value = try value(name)
      // Fifteen digits can't overflow.
      guard value.utf8.count <= 15, let number = Int(value), sameBytes(String(number), value), number >= 0
      else { throw Refusal.malformed }
      return number
    }

    mutating func list(_ name: String) throws -> [String] {
      var values: [String] = []
      while rest.starts(with: (name + " ").utf8) { values.append(try ascii(name)) }
      return values
    }

    mutating func text(_ name: String, limit: Int) throws -> String {
      let value = try value(name)
      guard value.utf8.count <= limit,
        !value.unicodeScalars.contains(where: { $0.properties.generalCategory == .control })
      else { throw Refusal.malformed }
      return value
    }
  }
}

/// A stretch of text as it is drawn. `isCode` stretches stand for a character that can't be seen.
struct VisiblePiece: Equatable {
  var text: String
  let isCode: Bool
}

/// Spells out what a reader would miss: invisible characters, direction changes, odd spaces, and
/// spaces at an end or in a row.
func visiblePieces(_ value: String) -> [VisiblePiece] {
  var pieces: [VisiblePiece] = []
  let scalars = Array(value.unicodeScalars)
  for (index, scalar) in scalars.enumerated() {
    let hidden =
      switch scalar.properties.generalCategory {
      case .control, .format, .surrogate, .privateUse, .unassigned, .lineSeparator,
        .paragraphSeparator:
        true
      case .spaceSeparator:
        scalar != " " || index == 0 || index == scalars.count - 1 || scalars[index - 1] == " "
      default: scalar.properties.isDefaultIgnorableCodePoint
      }
    let text = hidden ? "<U+\(String(format: "%04X", scalar.value))>" : String(scalar)
    if let last = pieces.last, last.isCode == hidden, !hidden {
      pieces[pieces.count - 1].text += text
    } else {
      pieces.append(VisiblePiece(text: text, isCode: hidden))
    }
  }
  return pieces
}
