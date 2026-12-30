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

    // MARK: A "don't" and the words after it

    /// Negations that need a verb after them, so losing the next words hands them another.
    private static let verbNegations: Set<String> = ["never", "cannot", "dont", "doesnt", "didnt", "cant", "wont", "shouldnt", "couldnt", "wouldnt"]
    private static let beNegations: Set<String> = ["isn't", "aren't", "wasn't", "weren't", "ain't"]
    /// These say no to the noun after them and have no other verb to lose: "without Sam".
    private static let nounNegations: Set<String> = ["without", "stop", "avoid", "quit"]
    /// Marks a new sentence or thought may follow. A comma isn't one.
    private static let sentenceEnds: Set<Character> = [".", "?", "!", ";", ":", "\u{2026}", "\u{2014}", "\u{2013}"]
    private static let auxiliaries: Set<String> = [
        "do", "does", "did", "can", "could", "will", "would", "should", "shall", "may", "might", "must",
    ]
    /// What may stand between a "don't" and its verb: "want to", "think we should".
    private static let leadsToVerb: Set<String> = [
        "able", "afford", "allowed", "be", "been", "believe", "can", "could", "do", "get", "going", "gonna", "got", "gotta", "guess",
        "had", "has", "have", "he", "i", "if", "intend", "it", "like", "mean", "meant", "need", "needed", "needs", "plan",
        "planning", "ready", "reason", "she", "should", "suppose", "supposed", "sure", "that", "they", "think", "to", "tried", "try",
        "trying", "wanna", "want", "wanted", "wants", "we", "will", "would", "you",
    ]
    private static let functionWords: Set<String> = [
        "a", "about", "after", "all", "an", "and", "any", "as", "at", "before", "behind", "between", "by", "during", "every",
        "for", "from", "he", "her", "hers", "him", "his", "i", "in", "inside", "into", "it", "its", "me", "mine", "my", "of",
        "off", "on", "onto", "or", "our", "out", "outside", "over", "she", "some", "that", "the", "their", "them", "these",
        "they", "this", "those", "through", "to", "under", "until", "up", "us", "via", "we", "with", "without", "you", "your",
    ]
    private static let adverbs: Set<String> = [
        "also", "always", "even", "ever", "just", "maybe", "now", "only", "please", "really", "still", "then", "actually",
    ]
    private static let numbersAndTimes: Set<String> = [
        "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "fifteen", "twenty",
        "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "half",
        "today", "tomorrow", "tonight", "yesterday", "morning", "afternoon", "evening", "noon", "midnight",
    ]

    private static func plain(_ word: String) -> String {
        CleanupV3ITN.norm(word).replacingOccurrences(of: "\u{2019}", with: "'")
    }

    /// "Quickly", but never the verbs that end alike ("don't reply to him").
    private static func isAdverb(_ plain: String) -> Bool {
        adverbs.contains(plain) || (plain.hasSuffix("ly") && !plain.hasSuffix("ply") && !["fly", "rely", "rally", "tally", "bully"].contains(plain))
    }

    private static func isNegation(_ plain: String) -> Bool {
        negations.contains(plain) || plain.hasSuffix("n't") || verbNegations.contains(plain) || nounNegations.contains(plain)
    }

    private static func ends(_ word: String, with marks: Set<Character>) -> Bool {
        word.reversed().first { !"\"')]}\u{201d}\u{2019}".contains($0) }.map(marks.contains) ?? false
    }

    /// Whether the two words are of one kind a correction swaps: names, numbers and times, or the
    /// small words in front of a noun. Never two plain words, as either may be a verb.
    private static func isSwap(_ old: String, _ new: String) -> Bool {
        func isNamed(_ word: String) -> Bool {
            let bare = CleanupV3ProtectedTerms.bare(word)
            return bare.unicodeScalars.contains(where: CleanupV3ProtectedTerms.isNumericScalar)
                || numbersAndTimes.contains(plain(word))
                || (word.first { $0.isLetter }?.isUppercase == true && !functionWords.contains(plain(word)))
        }
        if functionWords.contains(plain(old)) { return functionWords.contains(plain(new)) }
        return isNamed(old) && isNamed(new)
    }

    /// Whether a correction would take a whole "don't" away: "Don't send the email, sorry. Save it as a
    /// draft" says two things. It may go only when what follows takes it back or says it anew in the
    /// same sentence ("Don't merge it, sorry, merge it", "I didn't, I didn't see it").
    private static func losesNegation(_ words: [String], actions: [CleanupV3Action], start: Int, end: Int) -> Bool {
        let cut = (start..<end).filter { actions[$0] == .deleteRestart || actions[$0] == .deleteCorrection }
        let said = cut.map { plain(words[$0]) }
        func isDont(_ word: String) -> Bool { word == "not" || word.hasSuffix("n't") || verbNegations.contains(word) }
        guard let dont = said.lastIndex(where: isDont) else { return false }
        /// What was not to be done, which has to come again without the "don't".
        let verb = said[(dont + 1)...].first { !functionWords.contains($0) && !leadsToVerb.contains($0) && !isAdverb($0) }
        if cut.contains(where: { ends(words[$0], with: sentenceEnds) }) { return true }
        for i in (end..<words.count).prefix(12) where !actions[i].isDelete {
            let word = plain(words[i])
            if isDont(word) || word == verb { return false }
            if ends(words[i], with: sentenceEnds) { break }
        }
        return true
    }

    /// Whether deleting `start..<end` would hand a "don't" to another instruction: "Don't merge it,
    /// sorry, close it" must never become "Don't close it". After a negation in the same clause a
    /// correction goes through only when it plainly swaps like for like and leaves the verb alone
    /// ("Don't call Sam, sorry, Priya"). In doubt the words stay as said, which is never wrong.
    private static func movesNegation(_ words: [String], actions: [CleanupV3Action], start: Int, end: Int) -> Bool {
        let cut = (start..<end).filter { actions[$0] == .deleteRestart || actions[$0] == .deleteCorrection }
        guard !cut.isEmpty else { return false }
        // Said again, or broken off and said again: "open the, open the file", "ren, rename".
        let crossesSentence = cut.contains { ends(words[$0], with: sentenceEnds) }
        let isStutter = !crossesSentence && cut.enumerated().allSatisfy { offset, old in
            let at = end + offset, word = plain(words[old])
            return at < words.count && !word.isEmpty && plain(words[at]).hasPrefix(word)
        }
        if isStutter { return false }

        // Back to the last negation in this clause. The bound keeps a long line linear.
        var after: [String] = [], negation: Int?, crossedComma = false, needsVerb = false
        for i in stride(from: start - 1, through: max(0, start - 24), by: -1) where !actions[i].isDelete {
            if ends(words[i], with: sentenceEnds) { break }
            let word = plain(words[i]), hasComma = ends(words[i], with: [","])
            // "No, merge it" answers, it negates nothing.
            if word == "no", hasComma { break }
            if isNegation(word) {
                let helper = (0..<i).last { !actions[$0].isDelete }.map { plain(words[$0]) }
                needsVerb = verbNegations.contains(word) || (word.hasSuffix("n't") && !beNegations.contains(word))
                    || (word == "not" && helper.map(auxiliaries.contains) == true)
                // A comma ends its reach, as in "that's not it, open the log", unless it still waits
                // for its verb: "don't, under any circumstances, merge it", "don't think, you know, we".
                if !crossedComma || hasComma || (needsVerb && after.allSatisfy(leadsToVerb.contains)) { negation = i }
                break
            }
            crossedComma = crossedComma || hasComma
            if word == "you", after.first == "know" {
                after.removeFirst()
            } else if !isAdverb(word) {
                after.insert(word, at: 0)
            }
        }
        guard let negation else { return false }
        // "Why don't we call Sam" asks for it.
        if (0..<negation).last(where: { !actions[$0].isDelete }).map({ plain(words[$0]) }) == "why" { return false }

        // "Don't call Sam, sorry. Close the ticket": what follows is a sentence of its own, and its
        // capital says nothing about a name.
        guard !crossesSentence,
              let next = (end..<words.count).first(where: { !actions[$0].isDelete && !isAdverb(plain(words[$0])) }),
              !words[end..<next].contains(where: { ends($0, with: sentenceEnds) }) else { return true }
        // "Don't deploy today, sorry, deploy tomorrow" and "use Python, sorry, use Rust" say the verb again.
        let again = [plain(words[next])] + cut.dropFirst().map { plain(words[$0]) }
        if again.contains(where: { !functionWords.contains($0) && !leadsToVerb.contains($0) && after.contains($0) }) { return true }

        // With no verb of its own left before the cut, the "not" would land on what follows. "Not
        // Monday, sorry, Tuesday" may well mean Tuesday.
        if !nounNegations.contains(plain(words[negation])), after.allSatisfy(leadsToVerb.contains) { return true }
        return !isSwap(words[cut[0]], words[next])
    }

    @discardableResult
    static func enforce(
        words: [String],
        actions: inout [CleanupV3Action],
        paired: [Bool],
        terms: CleanupV3ProtectedTerms
    ) -> Int {
        var restored = 0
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

            let veto = movesNegation(words, actions: actions, start: start, end: end)
                || losesNegation(words, actions: actions, start: start, end: end)
                || (start..<end).contains { i in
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
