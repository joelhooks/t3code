// Adapted from anomalyco/hex and joelhooks/hex-joel. MIT © 2026 Christopher Langton. See LICENSE.
import Foundation

/// Vocabulary protection shared with the schema-3 safety kernel (`src/dictation/cleanup/guard.rs`).
nonisolated struct CleanupV3ProtectedTerms: Equatable, Sendable {
    private let terms: Set<String>

    init(_ rawTerms: [String] = []) {
        var collected: Set<String> = []
        for phrase in rawTerms {
            for piece in phrase.split(whereSeparator: { $0.unicodeScalars.allSatisfy(\.properties.isWhitespace) }) {
                let normalized = Self.bare(String(piece))
                if normalized.unicodeScalars.count >= 2 {
                    collected.insert(normalized)
                }
            }
        }
        self.terms = collected
    }

    func contains(_ word: String) -> Bool {
        terms.contains(Self.bare(word))
    }

    static func bare(_ word: String) -> String {
        let lowered = word.lowercased().precomposedStringWithCanonicalMapping
        let scalars = Array(lowered.unicodeScalars)
        var start = 0
        while start < scalars.count {
            let ch = scalars[start]
            if isWordScalar(ch) || ch == "$" || ch == "#" { break }
            start += 1
        }
        var end = scalars.count
        while end > start {
            let ch = scalars[end - 1]
            if isWordScalar(ch) || ch == "%" { break }
            end -= 1
        }
        var view = String.UnicodeScalarView()
        view.append(contentsOf: scalars[start..<end])
        return String(view)
    }

    fileprivate static func isNumericScalar(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .decimalNumber, .letterNumber, .otherNumber:
            true
        default:
            false
        }
    }

    fileprivate static func isWordScalar(_ scalar: Unicode.Scalar) -> Bool {
        scalar.properties.isAlphabetic || isNumericScalar(scalar) || scalar == "_"
    }
}

/// Permanent pure safety invariants (`src/dictation/cleanup/v2/safety.rs`).
nonisolated enum CleanupV3Safety {
    private static let fullwidthPunct: Set<Unicode.Scalar> = [
        "。", "、", "，", "！", "？", "：", "；",
    ]
    private static let codeSurfaceMarks: Set<Unicode.Scalar> = [
        "@", "/", "\\", "_", "`", "-",
    ]
    private static let negations: Set<String> = [
        "no", "not", "never", "none", "nothing", "nobody", "cannot", "neither", "nor", "without",
    ]
    private static let quotativeLeft: Set<String> = [
        "am", "is", "are", "was", "were", "be", "been",
        "i'm", "he's", "she's", "it's", "we're", "they're", "you're",
        "say", "says", "said", "go", "goes", "went",
    ]
    private static let quotativeRight: Set<String> = [
        "i", "we", "you", "he", "she", "they", "it",
        "let's", "wait", "stop", "hey", "wow", "oh", "what", "why", "how",
    ]

    static func surfaceLocked(_ word: String) -> Bool {
        let scalars = Array(word.unicodeScalars)
        if scalars.contains(where: CleanupV3Atoms.cjk)
            || scalars.contains(where: { fullwidthPunct.contains($0) })
            || scalars.contains(where: { codeSurfaceMarks.contains($0) })
            || word.hasPrefix("--") {
            return true
        }
        let hasNumeric = scalars.contains(where: CleanupV3ProtectedTerms.isNumericScalar)
        if hasNumeric {
            let normalized = CleanupV3ITN.norm(word)
            let allAsciiDigits = normalized.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
            if !allAsciiDigits {
                return true
            }
        }
        if zip(scalars, scalars.dropFirst()).contains(where: { $0.properties.isLowercase && $1.properties.isUppercase }) {
            return true
        }
        if word.contains(".") {
            let alnumParts = word.split(separator: ".", omittingEmptySubsequences: false).filter { part in
                part.unicodeScalars.contains {
                    $0.properties.isAlphabetic || CleanupV3ProtectedTerms.isNumericScalar($0)
                }
            }
            if alnumParts.count > 1 {
                return true
            }
        }
        return false
    }

    static func caseLocked(_ word: String) -> Bool {
        surfaceLocked(word) || word.unicodeScalars.contains(where: CleanupV3ProtectedTerms.isNumericScalar)
    }

    private static func isProtected(_ word: String, terms: CleanupV3ProtectedTerms) -> Bool {
        let bare = CleanupV3ITN.norm(word).replacingOccurrences(of: "\u{2019}", with: "'")
        return terms.contains(word)
            || caseLocked(word)
            || word.unicodeScalars.contains(where: CleanupV3Atoms.cjk)
            || word.contains("-")
            || negations.contains(bare)
            || bare.hasSuffix("n't")
    }

    private static func isQuotative(_ words: [String], at index: Int) -> Bool {
        guard index > 0, index + 1 < words.count, CleanupV3ITN.norm(words[index]) == "like" else {
            return false
        }
        let left = CleanupV3ITN.norm(words[index - 1]).replacingOccurrences(of: "\u{2019}", with: "'")
        let right = CleanupV3ITN.norm(words[index + 1]).replacingOccurrences(of: "\u{2019}", with: "'")
        guard quotativeLeft.contains(left) else { return false }
        let nextWord = words[index + 1]
        if let first = nextWord.unicodeScalars.first, first == "\"" || first == "\u{201c}" || first == "\u{2018}" {
            return true
        }
        return quotativeRight.contains(right)
    }

    // MARK: Near a "no"

    /// "Don't merge it, sorry, close it" must never become "Don't close it", nor lose its "don't".
    /// Telling a safe correction from one that flips takes endless exceptions, so near a no none is
    /// applied: what was said stays, which is never wrong. Only hesitation and stutter still go.
    private static let noWords: Set<String> = [
        "no", "nope", "nah", "not", "never", "none", "nothing", "nobody", "nowhere", "neither", "nor", "cannot", "without",
        "unless", "except", "instead", "rather", "hardly", "barely", "rarely", "against", "quit", "quits", "quitting",
        "dont", "doesnt", "didnt", "cant", "wont", "isnt", "arent", "wasnt", "werent", "shouldnt", "couldnt", "wouldnt",
        "mustnt", "neednt", "hasnt", "havent", "hadnt",
    ]
    /// Verbs that say no, in any form: "stop", "stopping", "refused".
    private static let noVerbs = ["stop", "avoid", "refus", "skip", "forbid", "prevent", "refrain", "prohibit", "disallow"]
    /// "No" and "no, wait" also announce a correction, right before its new words.
    private static let noCues: Set<String> = ["no", "nope", "nah"]
    private static let cueWords: Set<String> = ["wait", "sorry", "actually", "scratch", "that", "i", "mean", "hold", "on", "no", "rather", "make"]
    private static let titles: Set<String> = [
        "mr", "mrs", "ms", "dr", "st", "vs", "etc", "prof", "jr", "sr", "inc", "ltd", "approx", "dept", "capt", "gen", "sgt", "lt", "col",
        "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "mon", "tue", "tues", "wed", "thu", "thur",
        "thurs", "fri", "sat", "sun",
    ]
    private static let hesitations: Set<String> = ["um", "umm", "uh", "uhh", "uhm", "er", "erm", "hm", "hmm", "mm", "mhm", "ah"]
    private static let openers: Set<String> = ["so", "okay", "ok", "well", "alright", "yeah"]
    /// A phrase never ends in one of these, so saying it again is a stutter ("open the, open the file").
    private static let unfinished: Set<String> = [
        "a", "an", "the", "my", "your", "our", "their", "his", "its", "and", "or", "but", "if", "because", "i", "we", "they", "he", "she",
        "to", "of", "is", "are", "was", "were",
    ]

    /// Whole words another word can begin with, so not a broken-off start: "don't add, address it".
    private static let shortWords = Set("""
        act add aim app art ask bad ban bar bed bet bid big bit box bug bus buy by bye can cap car cat cut dad day dig do doc dog dry eat \
        end eye far fax fit fix fly for fry fun gap gas get go hit hot how hub in ice it job jog key kid kit lab law lay leg let lie log lot \
        low man map may me men mix mod mom mop nap net new now off old on one or out own pad pal pan par pat pay pen per pet pin pop pot pro pub put \
        ran raw red rip rob row rub run saw say sea see set sit six sky so sub sum sun tag tap tax tea ten tie tip toe ton too top toy \
        try two up use van vet war wax way web wet who why win yes zip
        """.split(separator: " ").map(String.init))

    /// The word in lower case without any mark around it: "Don't\u{2026}" is "don't".
    private static func plain(_ word: String) -> String {
        let isMark: (Character) -> Bool = { !$0.isLetter && !$0.isNumber }
        let lower = String(word.lowercased().map { "\u{2019}\u{2018}\u{02BC}\u{2032}\u{00B4}`".contains($0) ? "'" : $0 })
        return String(lower.drop(while: isMark).reversed().drop(while: isMark).reversed())
    }

    private static func saysNo(_ words: [String], at index: Int) -> Bool {
        // Words can hang together, as in "don't\u{2026}merge it".
        let parts = plain(words[index]).split { !$0.isLetter && !$0.isNumber && $0 != "'" }.map(String.init)
        return parts.contains { noWords.contains($0) || $0.hasSuffix("n't") || noVerbs.contains(where: $0.hasPrefix) }
            || (parts.last == "hold" && index + 1 < words.count && plain(words[index + 1]) == "off")
    }

    private static func endsInMark(_ word: String) -> Bool {
        word.last.map { ",.;:!?\u{2026}\u{2014}\u{2013}".contains($0) } ?? false
    }

    /// The end of a sentence, never "Dr.", "p.m.", an initial or "Don't...".
    private static func endsSentence(_ word: String) -> Bool {
        let bare = String(word.reversed().drop { "\"')]}\u{201d}\u{2019}".contains($0) }.reversed())
        guard let last = bare.last, ".?!".contains(last) else { return false }
        if last != "." { return true }
        let stem = bare.dropLast().lowercased()
        return !stem.hasSuffix(".") && !stem.contains(".") && stem.count >= 2 && !titles.contains(stem)
    }

    /// Which words stand in a sentence with a no in it, or in the one after.
    private static func nearNo(_ words: [String], actions: [CleanupV3Action]) -> [Bool] {
        var sentence = [Int](repeating: 0, count: words.count), count = 0, first = 0
        for i in words.indices {
            sentence[i] = count
            // A lone "Sorry." is no sentence to hide behind.
            if endsSentence(words[i]), i > first { (count, first) = (count + 1, i + 1) }
        }
        var hasNo = [Bool](repeating: false, count: count + 2)
        for i in words.indices where saysNo(words, at: i) {
            // Not the no of "three, no, four" and "three, no wait, four", which stands alone after a
            // pause at the end of the words cut. "Under no circumstances" does count.
            if noCues.contains(plain(words[i])), actions[i].isDelete, i > 0, endsInMark(words[i]) || endsInMark(words[i - 1]) {
                let rest = words[(i + 1)...].enumerated().prefix { actions[i + 1 + $0.offset].isDelete }
                if i + 1 + rest.count < words.count, rest.allSatisfy({ $0.element.isEmpty || cueWords.contains(plain($0.element)) }) { continue }
            }
            hasNo[sentence[i]] = true
        }
        return sentence.map { hasNo[$0] || ($0 > 0 && hasNo[$0 - 1]) }
    }

    /// Whether the words cut at `cut` are said again right after: "the, the", "open the, open the
    /// file", "I didn't, I didn't", "ren, rename". Never "merge it, merge it now", which may take
    /// a "don't" back.
    private static func isStutter(_ words: [String], cut: [Int], end: Int) -> Bool {
        guard let last = cut.last, end + cut.count <= words.count, !cut.contains(where: { endsSentence(words[$0]) }) else { return false }
        let said = cut.map { plain(words[$0]) }, again = (end..<end + cut.count).map { plain(words[$0]) }
        guard said.dropLast().elementsEqual(again.dropLast()), let a = said.last, let b = again.last, !a.isEmpty else { return false }
        if a != b { return a.count <= 3 && b.hasPrefix(a) && !shortWords.contains(a) }
        return unfinished.contains(a) || plain(words[last]).hasSuffix("n't") || said.contains { $0 == "not" || $0.hasSuffix("n't") }
    }

    /// Takes back every deletion near a no that isn't hesitation or stutter. Returns how many words.
    private static func keepNearNo(_ words: [String], actions: inout [CleanupV3Action]) -> Int {
        guard actions.contains(where: \.isDelete) else { return 0 }
        let guarded = nearNo(words, actions: actions)
        var restored = 0, start = 0
        while start < words.count {
            guard actions[start].isDelete else { start += 1; continue }
            let end = actions[start...].firstIndex { !$0.isDelete } ?? words.count
            defer { start = end }
            let rest = (start..<end).filter { i in
                let word = plain(words[i])
                if hesitations.contains(word) || (actions[i] == .deleteOpener && openers.contains(word)) { return false }
                // "It's not, like, ready", never "I don't like it".
                return !(actions[i] == .deleteFiller && word == "like" && endsInMark(words[i]) && i > 0 && endsInMark(words[i - 1]))
            }
            guard rest.contains(where: { guarded[$0] }), !isStutter(words, cut: rest, end: end) else { continue }
            for i in rest { actions[i] = .keep }
            restored += rest.count
        }
        return restored
    }

    @discardableResult
    static func enforce(
        words: [String],
        actions: inout [CleanupV3Action],
        paired: [Bool],
        terms: CleanupV3ProtectedTerms
    ) -> Int {
        var restored = keepNearNo(words, actions: &actions)
        var start = 0
        while start < actions.count {
            guard actions[start].isDelete else {
                start += 1
                continue
            }
            var end = start
            while end < actions.count && actions[end].isDelete {
                end += 1
            }
            let len = end - start

            var repeatEnd: Int?
            for split in stride(from: end, through: start + 1, by: -1) {
                let n = split - start
                guard end + n <= words.count,
                      actions[split..<end].allSatisfy({ $0 == .deleteFiller }),
                      actions[end..<(end + n)].allSatisfy({ !$0.isDelete }) else {
                    continue
                }
                let exactMatch = zip(words[start..<split], words[end..<(end + n)]).allSatisfy { left, right in
                    let nl = CleanupV3ITN.norm(left)
                    return !nl.isEmpty && nl == CleanupV3ITN.norm(right)
                }
                guard exactMatch else { continue }
                let firstNorm = CleanupV3ITN.norm(words[start])
                if n == 1 && (firstNorm == "no" || firstNorm == "not" || firstNorm == "never") {
                    continue
                }
                repeatEnd = split
                break
            }

            let veto = (start..<end).contains { i in
                if isQuotative(words, at: i) && actions[i] == .deleteFiller {
                    return true
                }
                let inRepeat = repeatEnd.map { i < $0 } ?? false
                return !paired[i] && !inRepeat && isProtected(words[i], terms: terms)
            }
            if veto {
                for index in start..<end {
                    actions[index] = .keep
                }
                restored += len
            }
            start = end
        }

        if !actions.isEmpty && actions.allSatisfy(\.isDelete) {
            restored += actions.count
            for index in actions.indices {
                actions[index] = .keep
            }
        }
        return restored
    }
}
