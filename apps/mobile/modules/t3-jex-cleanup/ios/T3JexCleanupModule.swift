import ExpoModulesCore

public final class T3JexCleanupModule: Module {
    public func definition() -> ModuleDefinition {
        Name("T3JexCleanup")

        AsyncFunction("prepare") { () async in
            await JexCleanupModel.shared.prepare(manual: false)
        }
        AsyncFunction("download") { () async in
            await JexCleanupModel.shared.prepare(manual: true)
        }
        AsyncFunction("getStatus") { () async -> [String: Any] in
            let (state, installed) = await JexCleanupModel.shared.status()
            var status: [String: Any] = ["state": state.rawValue, "installed": installed]
            if state == .error { status["error"] = "prepare-failed" }
            return status
        }
        AsyncFunction("clean") { (text: String, style: String, asr: String, protectedTerms: [String]) async -> [String: Any] in
            let result = await JexCleanupModel.shared.clean(text, style: style, asr: asr, protectedTerms: protectedTerms)
            var response: [String: Any] = ["durationMs": result.durationMs, "path": result.path]
            response["text"] = result.text
            response["reason"] = result.reason
            return response
        }
        AsyncFunction("unload") { () async throws in
            try await JexCleanupModel.shared.unload()
        }
        AsyncFunction("clearModel") { () async throws in
            try await JexCleanupModel.shared.unload(clear: true)
        }
    }
}
