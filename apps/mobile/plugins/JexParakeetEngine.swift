#if canImport(FluidAudio)
internal import ExpoModulesCore
internal import FluidAudio
internal import Foundation
internal import T3VoiceTranscription
internal import UIKit

@objc(T3JexParakeet)
final class JexParakeetEngine: NSObject, JexParakeetProvider {
  static var isSupported: Bool { ProcessInfo.processInfo.physicalMemory >= 5 << 30 }
  static let model: any JexParakeetModel = ParakeetModel()
}

private func failure(_ code: String) -> Exception {
  Exception(name: "ParakeetError", description: code, code: code)
}

private actor ParakeetModel: JexParakeetModel {
  private let root = URL.applicationSupportDirectory.appending(path: "SpeechModels", directoryHint: .isDirectory)
  private var directory: URL { root.appending(path: Repo.parakeetV2.folderName, directoryHint: .isDirectory) }
  private var cached: Bool { AsrModels.modelsExist(at: directory, version: .v2) }
  private var manager: AsrManager?
  private var preparing = false
  private var downloading: Int?
  private var lastProgress = 0.0
  private var unloadRequested = false
  private var lowMemory = false
  private var loadFailed = false
  private var compileDone = 0
  private var lastError = ""
  private var warnings: NSObjectProtocol?
  private let defaults = UserDefaults.standard
  private let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
  private let loadMemory: UInt64 = 1_400 << 20
  private let downloadStallLimit: Duration = .seconds(90)

  init() {
    // Two interrupted Core ML loads on this build suspend automatic retries for a day.
    if defaults.string(forKey: "jex.loadBuild") == build,
       defaults.double(forKey: "jex.lastLoad") > Date.now.timeIntervalSince1970 - 86_400 {
      lowMemory = defaults.integer(forKey: "jex.loadAttempts") >= 2
    } else {
      defaults.removeObject(forKey: "jex.loadAttempts")
    }
  }

  func status() -> [String: any Sendable] {
    let state: String
    if downloading != nil { state = "downloading" }
    else if preparing { state = "loading" }
    else if lowMemory { state = "low_memory" }
    else if loadFailed { state = "not_prepared" }
    else if manager != nil { state = "ready" }
    else { state = cached ? "cached" : "missing" }
    return ["state": state, "percent": downloading ?? 0,
            "compileDone": compileDone,
            "error": lastError,
            "hasFiles": FileManager.default.fileExists(atPath: directory.path)]
  }

  func unload() {
    unloadRequested = true
    manager = nil
  }

  private func memoryWarning() {
    guard preparing || manager != nil else { return }
    lowMemory = true
    unload()
  }

  func clear() throws {
    guard !preparing else { throw failure("not_prepared") }
    unload()
    if FileManager.default.fileExists(atPath: directory.path) {
      try FileManager.default.removeItem(at: directory)
    }
    lowMemory = false
    loadFailed = false
    compileDone = 0
    lastError = ""
    defaults.removeObject(forKey: "jex.loadAttempts")
  }

  func prepare(downloadAllowed: Bool) async throws {
    guard manager == nil else { return }
    guard !preparing else { throw failure("not_prepared") }
    guard JexParakeetEngine.isSupported else { throw failure("low_memory") }
    guard downloadAllowed || !lowMemory else { throw failure("low_memory") }
    if warnings == nil {
      warnings = NotificationCenter.default.addObserver(
        forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
      ) { [weak self] _ in Task { await self?.memoryWarning() } }
    }
    preparing = true
    lowMemory = false
    loadFailed = false
    compileDone = 0
    lastError = ""
    unloadRequested = false
    defer { preparing = false }

    if !cached {
      guard downloadAllowed else { throw failure("not_prepared") }
      do {
        try await download()
      } catch {
        lastError = error.localizedDescription
        throw failure("download_failed")
      }
    }
    if unloadRequested && !lowMemory { return }
    let available = UInt64(max(0, os_proc_available_memory()))
    defaults.set(build, forKey: "jex.loadBuild")
    defaults.set(Date.now.timeIntervalSince1970, forKey: "jex.lastLoad")
    guard !lowMemory, available == 0 || available >= loadMemory else {
      lowMemory = true
      defaults.set(2, forKey: "jex.loadAttempts")
      throw failure("low_memory")
    }

    defaults.set(defaults.integer(forKey: "jex.loadAttempts") + 1, forKey: "jex.loadAttempts")
    defer { defaults.removeObject(forKey: "jex.loadAttempts") }
    do {
      let models = try await AsrModels.load(
        from: directory,
        version: .v2,
        progressHandler: { event in
          guard case .compiling(let name) = event.phase, name.isEmpty else { return }
          Task { await self.bumpCompileDone() }
        }
      )
      guard !lowMemory else { throw failure("low_memory") }
      guard !unloadRequested else { return }
      let loaded = AsrManager(config: .default)
      try await loaded.loadModels(models)
      guard !lowMemory else { throw failure("low_memory") }
      if !unloadRequested { manager = loaded }
    } catch {
      loadFailed = true
      lastError = error.localizedDescription
      throw failure(lowMemory ? "low_memory" : "not_prepared")
    }
  }

  private func bumpCompileDone() {
    compileDone += 1
  }

  private func download() async throws {
    downloading = 0
    lastProgress = 0
    defer { downloading = nil }
    var folder = root
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)

    // Finish even when the network task ignores cancellation. Compilation reports no
    // progress, so the watchdog only covers the download, including its first byte.
    let (updates, continuation) = AsyncThrowingStream<Double, Error>.makeStream(
      bufferingPolicy: .bufferingNewest(1))
    let worker = Task { [root, directory] in
      do {
        try await ModelHub.download(.parakeetV2, to: root) { event in
          continuation.yield(event.fractionCompleted)
        }
        let name = ModelNames.ASR.vocabularyFile
        let vocabulary = directory.appending(path: name)
        if !FileManager.default.fileExists(atPath: vocabulary.path) {
          let remote = try ModelRegistry.resolveModel(Repo.parakeetV2.remotePath, name)
          let data = try await ModelHub.fetchFile(from: remote, description: name)
          try Task.checkCancellation()
          try data.write(to: vocabulary, options: .atomic)
        }
        continuation.finish()
      } catch {
        continuation.finish(throwing: error)
      }
    }
    defer { worker.cancel() }
    let watchdog = Task {
      var since = ContinuousClock.now
      var tick = since
      var last = lastProgress
      while !Task.isCancelled {
        try await Task.sleep(for: .seconds(1))
        let now = ContinuousClock.now
        if last != lastProgress || now - tick > .seconds(6) {
          since = now
          last = lastProgress
        } else if now - since >= downloadStallLimit {
          continuation.finish(throwing: failure("download_failed"))
          return
        }
        tick = now
      }
    }
    defer { watchdog.cancel() }
    for try await fraction in updates {
      guard fraction.isFinite, fraction > lastProgress else { continue }
      lastProgress = fraction
      // FluidAudio reserves the second half of progress for compilation.
      downloading = Int(min(100, fraction * 200))
    }
  }

  func transcribe(_ file: URL) async throws -> [String: any Sendable] {
    guard file.isFileURL, let manager else {
      throw failure(lowMemory ? "low_memory" : "not_prepared")
    }
    let start = ProcessInfo.processInfo.systemUptime
    var decoder = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
    let result = try await manager.transcribe(file, decoderState: &decoder)
    let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { throw failure("empty_transcript") }
    return ["text": text, "segments": phrases(buildWordTimings(from: result.tokenTimings ?? [])),
            "asrFinalizeMs": (ProcessInfo.processInfo.systemUptime - start) * 1000]
  }

  // Match AppleSpeechEngine's phrase boundaries so Markup can associate narration with ink.
  private func phrases(_ words: [WordTiming]) -> [[String: any Sendable]] {
    var segments: [[String: any Sendable]] = []
    var start = 0
    for (index, word) in words.enumerated() {
      let first = words[start]
      if index + 1 < words.count {
        let next = words[index + 1]
        if next.startTime - first.startTime < 4 && next.startTime - word.endTime < 0.8 { continue }
      }
      segments.append([
        "text": words[start...index].map(\.word).joined(separator: " "),
        "startMs": (first.startTime * 1000).rounded(),
        "endMs": (word.endTime * 1000).rounded()
      ])
      start = index + 1
    }
    return segments
  }
}
#endif
