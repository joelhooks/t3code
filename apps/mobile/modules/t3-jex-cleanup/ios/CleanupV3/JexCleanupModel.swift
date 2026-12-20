import Foundation
import UIKit

actor JexCleanupModel {
    static let shared = JexCleanupModel()

    enum State: String {
        case notInstalled = "not_installed"
        case downloading, compiling, ready, error
    }

    struct Result: Sendable {
        let text: String?
        let durationMs: Double
        let path: String
        let reason: String?
    }

    private typealias Store = CleanupV3ModelStore
    private let engine = CleanupV3Engine.shared
    private var state = State.notInstalled
    private var preparation: Task<Void, Never>?
    private var unloading = false

    private init() {
        _ = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
        ) { _ in
            Task { try? await JexCleanupModel.shared.unload() }
        }
    }

    func status() -> (State, Bool) {
        (state, state == .ready || Store.pinMatches(in: Store.defaultDirectory))
    }

    func prepare(manual: Bool) {
        guard preparation == nil, !unloading, state != .ready else { return }
        state = Store.isInstalled() ? .compiling : .downloading
        preparation = Task {
            defer { preparation = nil }
            do {
                if state == .downloading {
                    if !manual {
                        guard await Store.defaultMayDownload() else {
                            state = .notInstalled
                            return
                        }
                    }
                    try Task.checkCancellation()
                    _ = try await Store.installFolder { partial in
                        try await Store.fetchArchive(to: partial)
                    }
                    state = .compiling
                }
                try Task.checkCancellation()
                try await engine.warm()
                state = .ready
            } catch {
                state = .error
            }
        }
    }

    func unload(clear: Bool = false) async throws {
        guard !unloading else { throw Store.StoreError.notInstalled }
        unloading = true
        defer { unloading = false }
        preparation?.cancel()
        await preparation?.value
        state = .notInstalled
        await engine.unload()
        if clear {
            let partial = Store.taggerV3MacOS.partialURL(in: Store.modelsDirectory)
            for url in [Store.defaultDirectory, partial] where FileManager.default.fileExists(atPath: url.path) {
                try FileManager.default.removeItem(at: url)
            }
        }
    }

    func clean(_ text: String, style: String, asr: String, protectedTerms: [String]) async -> Result {
        guard !unloading, state == .ready else {
            return Result(text: nil, durationMs: 0, path: state == .error ? "fallback-error" : "fallback-not-ready",
                          reason: state.rawValue)
        }
        let source: DictationEngine = switch asr {
        case "apple-speech", "apple": .appleSpeech
        case "jex-parakeet", "parakeet": .parakeetV2
        default: .undecided
        }
        let start = ContinuousClock.now
        let cleaned = await engine.clean(text, engine: source, style: style == "casual" ? .casual : .polished,
                                         protectedTerms: protectedTerms)
        let elapsed = start.duration(to: .now)
        let ms = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
        let expired = ms >= CleanupV3Engine.warmBudget * 1000
        if expired || cleaned == nil {
            return Result(text: nil, durationMs: ms, path: expired ? "fallback-budget" : "fallback-error",
                          reason: expired ? "deadline" : "inference")
        }
        return Result(text: cleaned, durationMs: ms, path: "jex-cleanup-v3", reason: nil)
    }
}
