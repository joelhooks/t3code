// Runs apps/mobile/modules/t3-touch-sudo/ios/SudoRequest.swift on a computer.
// In, on stdin: JSON `[base64]`. Out: one JSON line per request. The first one's machine is taken
// as the confirmed one.
import Foundation

struct Fields: Encodable {
  let machineId, machine, nonce: String
  let created, expires, uid: Int
  let user, runAs, cwd, program: String
  let arg, env: [String]
  let stdin, thread, reason: String

  init(_ request: SudoRequest) {
    (machineId, machine, nonce) = (request.machineID, request.machine, request.nonce)
    (created, expires, uid) = (request.created, request.expires, request.uid)
    (user, runAs, cwd, program) = (request.user, request.runAs, request.cwd, request.program)
    (arg, env) = (request.args, request.env)
    (stdin, thread, reason) = (request.stdin, request.thread, request.reason)
  }

  enum CodingKeys: String, CodingKey {
    case machineId = "machine-id"
    case runAs = "run-as"
    case machine, nonce, created, expires, uid, user, cwd, program, arg, env, stdin, thread, reason
  }
}

struct Output: Encodable {
  var refusal: String?
  var fields: Fields?
  /// As drawn, with the codes for hidden characters in square brackets.
  var drawnReason: String?
  var drawnArgs: [String]?
  /// How many seconds after `expires` the phone starts to call the request expired.
  var slack: Int?
  var isForFirstMachine: Bool?
}

@main
enum Parse {
  static func main() throws {
    let inputs = try JSONDecoder().decode([Data].self, from: FileHandle.standardInput.readDataToEndOfFile())
    guard let first = inputs.first else { return }
    let confirmed = try SudoRequest(bytes: first)
    for bytes in inputs {
      var output = Output()
      do {
        let request = try SudoRequest(bytes: bytes)
        let drawn = { (text: String) in visiblePieces(text).map { $0.isCode ? "[\($0.text)]" : $0.text }.joined() }
        output.fields = Fields(request)
        output.drawnReason = drawn(request.reason)
        output.drawnArgs = request.args.map(drawn)
        output.isForFirstMachine = request.isFor(machineID: confirmed.machineID, machine: confirmed.machine)
        output.slack = (0...3600).first {
          request.isLongExpired(at: Date(timeIntervalSince1970: Double(request.expires + $0)))
        }
      } catch {
        output.refusal = (error as? Refusal)?.rawValue ?? "\(error)"
      }
      print(String(decoding: try JSONEncoder().encode(output), as: UTF8.self))
    }
  }
}
