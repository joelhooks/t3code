import UniformTypeIdentifiers
import UIKit

func check(_ passed: Bool, _ message: String) {
  if !passed {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
  }
}

extension T3ComposerEditorView {
  var editor: UITextView { textView }
  var text: String { textView.serializedText() }
  func chip(at location: Int) -> NSTextAttachment? {
    textView.textStorage.attribute(.attachment, at: location, effectiveRange: nil) as? NSTextAttachment
  }
}

func document(_ value: String, revision: Int, resetGeneration: Int = 0, isNativeEcho: Bool = false, tokensJson: String = "[]", dictationId: Int? = nil) -> String {
  var payload: [String: Any] = [
    "value": value,
    "selection": NSNull(),
    "tokensJson": tokensJson,
    "mostRecentEventCount": revision,
    "isNativeEcho": isNativeEcho,
    "resetGeneration": resetGeneration,
  ]
  payload["dictationId"] = dictationId
  return String(data: try! JSONSerialization.data(withJSONObject: payload), encoding: .utf8)!
}

func replace(_ view: T3ComposerEditorView, _ target: String, with replacement: String) {
  let editor = view.editor
  let location = (editor.text as NSString).range(of: target).location
  let start = editor.position(from: editor.beginningOfDocument, offset: location)!
  let end = editor.position(from: start, offset: (target as NSString).length)!
  editor.replace(editor.textRange(from: start, to: end)!, withText: replacement)
}

func mention(_ label: String, at start: Int, source: String = "@README.md") -> String {
  #"[{"type":"mention","source":"\#(source)","label":"\#(label)","start":\#(start),"end":\#(start + source.utf16.count)}]"#
}

func makeEditor(_ value: String, tokensJson: String = "[]") -> T3ComposerEditorView {
  let view = T3ComposerEditorView()
  view.frame = CGRect(x: 0, y: 0, width: 320, height: 200)
  view.setControlledDocumentJson(document(value, revision: 0, tokensJson: tokensJson))
  check(view.text == value, "Initial controlled value was not applied")
  return view
}

// The stack's back gesture waits on drags in the composer, and only while it has focus.
do {
  let view = makeEditor("hello")
  let screen = UIViewController()
  let navigation = UINavigationController(rootViewController: screen)
  screen.view.addSubview(view)
  navigation.view.addSubview(screen.view)
  let blocker = view.editor.gestureRecognizers?.first { $0 is ComposerBackGestureBlocker }
  check(blocker != nil, "The composer must install its back-gesture blocker")
  check(blocker!.shouldBeRequiredToFail(by: navigation.interactivePopGestureRecognizer!),
        "The edge back gesture must wait for drags in the composer")
  check(blocker!.delegate?.gestureRecognizerShouldBegin?(blocker!) == false,
        "An unfocused composer must not hold back the back gesture")
}

// The grey inline prediction shows in the editor but is not part of the draft until it is accepted.
do {
  let view = makeEditor("In the grand sch")
  view.editor.selectedRange = NSRange(location: 16, length: 0)
  let prediction = NSAttributedString(string: "eme of", attributes: [.foregroundColor: UIColor.systemGray])
  view.editor.setAttributedMarkedText(prediction, selectedRange: NSRange(location: 0, length: 0))
  check(view.editor.text == "In the grand scheme of", "The prediction must stay visible: \(view.editor.text!)")
  let state = view.readState()
  check(state["value"] as? String == "In the grand sch", "The draft included an unaccepted prediction: \(state["value"]!)")
  check(state["selection"] as? [String: Int] == ["start": 16, "end": 16], "The caret must stay after the typed text")
  let revision = state["eventCount"] as! Int
  view.setControlledDocumentJson(document("In the grand sch", revision: revision, isNativeEcho: true))
  check(view.editor.text == "In the grand scheme of", "An echo of the draft removed the prediction")
  view.editor.unmarkText()
  view.textViewDidChange(view.editor)
  check(view.readState()["value"] as? String == "In the grand scheme of", "An accepted prediction must join the draft")

  view.editor.setAttributedMarkedText(prediction, selectedRange: NSRange(location: 0, length: 0))
  view.setControlledDocumentJson(document("", revision: view.readState()["eventCount"] as! Int, resetGeneration: 1))
  check(view.editor.text == "", "Send clear left the prediction behind: \(view.editor.text!)")
}

// A composition is typed text, so it stays in the draft even with the caret at its start.
do {
  let view = makeEditor("hello ")
  view.editor.selectedRange = NSRange(location: 6, length: 0)
  let composition = NSAttributedString(string: "にほ", attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue])
  view.editor.setAttributedMarkedText(composition, selectedRange: NSRange(location: 0, length: 0))
  check(view.readState()["value"] as? String == "hello にほ", "The draft lost a composition")
}
print("Inline predictions stay out of the draft: passed")

// A send clears the draft after an autocorrection the parent had not received yet.
do {
  let view = makeEditor("hello wrold")
  replace(view, "wrold", with: "world")
  let corrected = view.onComposerChange.payloads.last
  check(corrected?["value"] as? String == "hello world", "Autocorrection did not emit a change")
  check(corrected?["eventCount"] as? Int == 1, "Autocorrection did not advance the native revision")
  view.setControlledDocumentJson(document("", revision: 0, resetGeneration: 1))
  check(view.text == "", "Send clear lost to an autocorrection the parent had not seen: \(view.text)")
  check(corrected?["resetGeneration"] as? Int == 0, "Pre-clear native event must carry the old reset generation")
  view.editor.insertText("n")
  let typed = view.onComposerChange.payloads.last
  check(typed?["value"] as? String == "n", "Typing after the clear did not start from empty")
  check(typed?["resetGeneration"] as? Int == 1, "Typing after the clear must carry the new reset generation")
  check(typed?["eventCount"] as? Int == 1, "Typing after the clear must follow the parent's revision")
}

// An attachment-only send can reset an empty JS draft before a native keystroke is delivered.
do {
  let view = makeEditor("")
  view.editor.insertText("x")
  view.setControlledDocumentJson(document("", revision: 0, resetGeneration: 1, isNativeEcho: true))
  check(view.text == "", "An echo-marked reset retained an undelivered keystroke: \(view.text)")
  view.editor.insertText("n")
  check(view.text == "n", "Typing after an echo-marked reset restored the previous keystroke")
  view.setControlledDocumentJson(document("", revision: 1, resetGeneration: 1, isNativeEcho: true))
  check(view.text == "n", "An ordinary mismatched echo overwrote newer native typing")
}

// Moving the editor to another draft can lower the parent's reset generation; that payload stays ordinary.
do {
  let view = makeEditor("draft a")
  view.setControlledDocumentJson(document("", revision: 0, resetGeneration: 2))
  view.setControlledDocumentJson(document("draft b", revision: 0, resetGeneration: 1))
  check(view.text == "draft b", "A lower reset generation was rejected")
  view.editor.insertText("!")
  check(
    view.onComposerChange.payloads.last?["resetGeneration"] as? Int == 2,
    "A lower reset generation rewound the editor's"
  )
}

// Without a reset, a payload behind the native revision still loses to newer typing.
do {
  let view = makeEditor("ab")
  view.editor.selectedRange = NSRange(location: 2, length: 0)
  view.editor.insertText("c")
  view.setControlledDocumentJson(document("ab", revision: 0))
  check(view.text == "abc", "A stale controlled value overwrote newer native typing")
}

// A send clear during an IME composition must not come back when the composition commits.
do {
  let view = makeEditor("hello ")
  view.editor.selectedRange = NSRange(location: 6, length: 0)
  view.editor.setMarkedText("wor", selectedRange: NSRange(location: 3, length: 0))
  check(view.editor.markedTextRange != nil, "Harness could not start a composition")
  let revision = view.onComposerChange.payloads.last?["eventCount"] as? Int ?? 0
  view.setControlledDocumentJson(document("", revision: revision, resetGeneration: 1))
  view.editor.unmarkText()
  check(view.text == "", "Send clear lost to a committed composition: \(view.text)")
  check(
    !view.onComposerChange.payloads.contains { ($0["value"] as? String)?.contains("hello") == true && ($0["resetGeneration"] as? Int) == 1 },
    "Committed composition republished the sent draft"
  )
}

// Only the transcript based on the latest marked text can commit the composition.
do {
  let view = makeEditor("hello ")
  view.editor.selectedRange = NSRange(location: 6, length: 0)
  view.editor.setMarkedText("wor", selectedRange: NSRange(location: 3, length: 0))
  let revision = view.readState()["eventCount"] as! Int
  view.setControlledDocumentJson(document("hello spoken", revision: revision - 1, dictationId: 1))
  check(view.editor.markedTextRange != nil, "Stale dictation ended composition")
  view.setControlledDocumentJson(document("hello wor spoken", revision: revision, dictationId: 1))
  check(view.editor.markedTextRange == nil, "Dictation did not finish the composition")
  view.editor.insertText("!")
  check(view.text.contains("wor") && view.text.contains("spoken"), "Typing lost the composed text or transcript")
  check(view.onComposerChange.payloads.last?["dictationId"] as? Int == 1, "Typing did not acknowledge dictation")
}

// An echo that only shifts a chip keeps the rendered text; moving or relabeling the chip redraws it.
do {
  let draft = "hi! @README.md @README.md"
  let view = makeEditor("hi @README.md @README.md", tokensJson: mention("README.md", at: 3))
  let rendered = view.chip(at: 3)
  check(rendered != nil, "Harness could not render the chip")
  view.editor.selectedRange = NSRange(location: 2, length: 0)
  view.editor.insertText("!")
  let revision = view.onComposerChange.payloads.last?["eventCount"] as? Int ?? 0
  view.setControlledDocumentJson(document(draft, revision: revision, isNativeEcho: true, tokensJson: mention("README.md", at: 4)))
  check(view.chip(at: 4) === rendered, "An echo that only moved a chip replaced the text")
  view.setControlledDocumentJson(document(draft, revision: revision, tokensJson: mention("Readme", at: 4)))
  check((view.chip(at: 4) as? ComposerTextAttachment)?.label == "Readme", "A relabeled chip was not redrawn")
  view.setControlledDocumentJson(document(draft, revision: revision, tokensJson: mention("Readme", at: 15)))
  check(view.chip(at: 4) == nil && view.chip(at: 15) != nil, "A chip moved to another copy of its source stayed on the old one")
}

// A chip source that changes only in Unicode normalization is rebuilt from the new text.
do {
  let view = makeEditor("@\u{00E9}", tokensJson: mention("e", at: 0, source: "@\u{00E9}"))
  view.setControlledDocumentJson(document("@e\u{0301}", revision: 0, tokensJson: mention("e", at: 0, source: "@e\u{0301}")))
  check(view.text.utf16.elementsEqual("@e\u{0301}".utf16), "A renormalized chip source kept the old text")
}

// The placeholder label is hidden from VoiceOver, so the text view must carry it.
do {
  let view = makeEditor("")
  view.setPlaceholder("Ask anything")
  check(view.editor.accessibilityLabel == "Ask anything", "VoiceOver label: \(String(describing: view.editor.accessibilityLabel))")
}

// Cutting a chip is undoable: Undo restores the chip and tells the parent, Redo removes it again.
// The parent echoes each edit with its re-derived chips; those echoes must not rebuild the text.
do {
  let view = makeEditor("hi @README.md ok", tokensJson: mention("README.md", at: 3))
  func echo() {
    let revision = view.onComposerChange.payloads.last?["eventCount"] as? Int ?? 0
    let chips = view.text.contains("@README.md") ? mention("README.md", at: 3) : "[]"
    view.setControlledDocumentJson(document(view.text, revision: revision, isNativeEcho: true, tokensJson: chips))
  }
  view.editor.selectedRange = NSRange(location: 3, length: 2)
  view.editor.cut(nil)
  check(view.text == "hi ok", "Cut left the selection behind: \(view.text)")
  check(view.onComposerChange.payloads.last?["value"] as? String == "hi ok", "Cut did not emit the new value")
  echo()
  view.editor.undoManager?.undo()
  check(view.text == "hi @README.md ok", "Undo did not restore the cut text: \(view.text)")
  let restored = view.chip(at: 3)
  check(restored is ComposerTextAttachment, "Undo did not restore the cut chip")
  check(view.onComposerChange.payloads.last?["value"] as? String == "hi @README.md ok", "Undo did not emit the restored value")
  echo()
  check(view.chip(at: 3) === restored, "The parent's echo of the restored chip rebuilt the text and dropped Redo")
  view.editor.undoManager?.redo()
  check(view.text == "hi ok", "Redo did not cut again: \(view.text)")
}

// The app sends, moves, switches or replaces a draft by handing the editor a new document. Undo must
// not bring the old text back: the app would take it for typing. Every case reports before any of
// them fails, and on stderr, so the log survives an undo that traps.
do {
  let cards = [
    "Approved, ship it",
    "Approved ✅,\nship 👩‍💻 @README.md it",
    "Approved\r\nship cafe\u{0301}",
  ]
  let deletions: [(name: String, run: ((UITextView) -> Void)?)] = [
    ("untouched", nil),
    ("partly cut", { $0.cut(nil) }),
    ("partly backspaced", { $0.deleteBackward() }),
  ]
  let writes: [(name: String, next: String, resetGeneration: Int)] = [
    ("sent", "", 1),
    ("moved away", "", 0),
    ("replaced", "Something else", 0),
    ("switched to another draft", "Approved by me", 1),
  ]
  var failures: [String] = []

  func report(_ line: String) {
    FileHandle.standardError.write(Data(("undo: " + line + "\n").utf8))
  }
  func expect(_ passed: Bool, _ line: String) {
    report((passed ? "ok      " : "FAILED  ") + line)
    if !passed { failures.append(line) }
  }
  // Swift's == calls two spellings of an accent equal; the app compares code units.
  func same(_ left: String, _ right: String) -> Bool { left.utf16.elementsEqual(right.utf16) }
  // UIKit closes an undo group when the run loop turns, as it does between a person's actions.
  func settle() { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05)) }
  func revision(_ view: T3ComposerEditorView) -> Int { view.readState()["eventCount"] as! Int }
  func chips(in text: String) -> String {
    let range = (text as NSString).range(of: "@README.md")
    return range.location == NSNotFound ? "[]" : mention("README.md", at: range.location)
  }
  func filled(_ card: String) -> T3ComposerEditorView {
    let view = makeEditor("")
    view.setControlledDocumentJson(document(card, revision: revision(view), tokensJson: chips(in: card)))
    settle()
    return view
  }
  // Leaves "Approved", and the parent's echo of it, as after a person's own edit.
  func deleteTail(_ view: T3ComposerEditorView, _ delete: (UITextView) -> Void) {
    let shown = view.editor.attributedText.length
    view.editor.selectedRange = NSRange(location: 8, length: shown - 8)
    delete(view.editor)
    check(view.text == "Approved", "Harness could not delete the tail: \(view.text)")
    view.setControlledDocumentJson(document("Approved", revision: revision(view), isNativeEcho: true))
    settle()
  }

  for card in cards {
    let view = filled(card)
    expect(same(view.text, card), "the editor reports \(String(reflecting: view.text)) for \(String(reflecting: card))")
    expect(view.editor.undoManager != nil, "the editor has an undo manager")

    // A person's own deletion stays undoable, which also shows that undo works in this harness.
    for (name, delete) in deletions {
      guard let delete else { continue }
      let view = filled(card)
      deleteTail(view, delete)
      let canUndo = view.editor.undoManager?.canUndo == true
      view.editor.undoManager?.undo()
      settle()
      let line = "\(name): the person's own undo (possible: \(canUndo)) gives \(String(reflecting: view.text))"
      // Backspace may register nothing without a keyboard. Cut always does.
      if canUndo || name == "partly cut" {
        expect(same(view.text, card), line)
        expect(
          same(view.onComposerChange.payloads.last?["value"] as? String ?? "", card),
          "\(name): the app is told exactly that text"
        )
      } else {
        report("skipped \(line)")
      }
    }

    for (deletion, delete) in deletions {
      for write in writes {
        let view = filled(card)
        if let delete { deleteTail(view, delete) }
        view.setControlledDocumentJson(document(write.next, revision: revision(view), resetGeneration: write.resetGeneration))
        check(view.text == write.next, "The app's write was not applied: \(view.text)")
        settle()
        let canUndo = view.editor.undoManager?.canUndo == true
        let told = view.onComposerChange.payloads.count
        view.editor.undoManager?.undo()
        settle()
        let later = view.onComposerChange.payloads.dropFirst(told).compactMap { $0["value"] as? String }
        expect(
          same(view.text, write.next) && later.allSatisfy { same($0, write.next) },
          "\(deletion), \(write.name), undo (possible: \(canUndo)): box \(String(reflecting: view.text)), app told \(later)"
        )
      }
    }
  }

  // A swap for text that starts or ends alike, and dictation, keep the undo history. Undo may then
  // change the box, but the app must hear exactly what the box shows, and a card that is back must be
  // back whole, because that is what the draft store recognises.
  let alike: [(name: String, next: (String) -> String)] = [
    ("starts alike", { _ in "Approved by someone else" }),
    ("ends alike", { "Not yet" + String($0.last!) }),
  ]
  // The store ignores the same two differences in spelling.
  func asCompared(_ text: String) -> String {
    text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
      .precomposedStringWithCanonicalMapping
  }
  // The store's rule: the whole card, between a start and an end of what the box held.
  func bringsBack(_ card: String, from held: String, to text: String) -> Bool {
    let whole = asCompared(text) as NSString
    let found = whole.range(of: asCompared(card), options: .literal)
    guard found.location != NSNotFound else { return false }
    let units = Array(asCompared(held).utf16)
    let head = Array(whole.substring(to: found.location).utf16)
    let tail = Array(whole.substring(from: NSMaxRange(found)).utf16)
    return units.starts(with: head) && units.reversed().starts(with: tail.reversed())
  }
  func undoAndReport(_ view: T3ComposerEditorView, _ next: String, _ card: String, _ name: String, mustBeWhole: Bool) {
    check(view.text == next, "The app's write was not applied: \(view.text)")
    settle()
    var heard = next
    for step in 1...2 {
      let held = heard
      let canUndo = view.editor.undoManager?.canUndo == true
      let told = view.onComposerChange.payloads.count
      view.editor.undoManager?.undo()
      settle()
      let later = view.onComposerChange.payloads.dropFirst(told).compactMap { $0["value"] as? String }
      let line = "\(name), undo \(step) (possible: \(canUndo)): box \(String(reflecting: view.text)), app told \(later)"
      heard = later.last ?? heard
      expect(same(heard, view.text), line)
      if mustBeWhole {
        expect(later.allSatisfy { same($0, held) || bringsBack(card, from: held, to: $0) }, "\(name), undo \(step): the card is back whole or not at all")
      }
    }
  }
  for card in cards {
    for (deletion, delete) in deletions {
      for write in alike {
        let view = filled(card)
        if let delete { deleteTail(view, delete) }
        let next = write.next(view.text)
        view.setControlledDocumentJson(document(next, revision: revision(view)))
        // After a deletion a piece may come back. The app wrote this box, so nothing in it is vouched for.
        undoAndReport(view, next, card, "\(deletion), swapped for text that \(write.name)", mustBeWhole: delete == nil)
      }
    }
    // Here the box is the person's own once they emptied it, so the store has only the card to go by.
    for write in alike {
      let view = filled(card)
      view.editor.selectedRange = NSRange(location: 0, length: view.editor.attributedText.length)
      view.editor.cut(nil)
      check(view.text == "", "Harness could not empty the box: \(view.text)")
      view.setControlledDocumentJson(document("", revision: revision(view), isNativeEcho: true))
      settle()
      let next = write.next(card)
      view.setControlledDocumentJson(document(next, revision: revision(view), dictationId: 1))
      undoAndReport(view, next, card, "emptied, then dictated text that \(write.name)", mustBeWhole: true)
    }
  }

  // Not a requirement: whether typing stays undoable once the app adds a dictated word to it.
  let view = makeEditor("")
  view.editor.insertText("hello")
  settle()
  let before = view.editor.undoManager?.canUndo == true
  view.setControlledDocumentJson(document("hello spoken", revision: revision(view), dictationId: 1))
  settle()
  report("note    typing can be undone: \(before); after dictation: \(view.editor.undoManager?.canUndo == true)")

  check(failures.isEmpty, "Undo after an app write failed in \(failures.count) cases")
}

print("composer editor tests passed")

private let dropEditor = ComposerTextView()
private let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
  UIColor.red.setFill()
  context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
}
private let imageProvider = NSItemProvider(object: image)
private let pngProvider = NSItemProvider(item: image.pngData()! as NSData, typeIdentifier: UTType.png.identifier)
private let textProvider = NSItemProvider(object: "plain text" as NSString)
private let fileProvider = NSItemProvider(item: Data("file".utf8) as NSData, typeIdentifier: UTType.data.identifier)

check(dropEditor.canPaste([imageProvider]), "An image drag must reach the composer's UITextDropDelegate")
check(dropEditor.canPaste([pngProvider]), "A PNG representation must reach the image drop handler")
check(dropEditor.canPaste([imageProvider, pngProvider]), "A multi-image drag must be accepted")

private let defaultEditor = UITextView()
for providers in [[textProvider], [], [fileProvider], [imageProvider, textProvider], [imageProvider, fileProvider]] {
  check(dropEditor.canPaste(providers) == defaultEditor.canPaste(providers), "Non-image-only sessions must retain UIKit behavior")
}

dropEditor.isReadOnly = true
check(!dropEditor.canPaste([imageProvider]), "A read-only composer must reject image drops")
dropEditor.isReadOnly = false
dropEditor.isEditable = false
check(!dropEditor.canPaste([imageProvider]), "A noneditable composer must reject image drops")
dropEditor.isEditable = true
check(dropEditor.canPaste([imageProvider]), "An unlocked composer must accept image drops again")
print("Composer image-drop eligibility checks passed")

private final class ImmediateImageProvider: NSItemProvider {
  let image: UIImage
  private(set) var loadCount = 0

  init(image: UIImage) {
    self.image = image
    super.init()
    registerObject(image, visibility: .all)
  }

  override func loadObject(
    ofClass aClass: NSItemProviderReading.Type,
    completionHandler: @escaping @Sendable (NSItemProviderReading?, Error?) -> Void
  ) -> Progress {
    loadCount += 1
    completionHandler(image, nil)
    return Progress(totalUnitCount: 1)
  }
}

private let pasteEditor = ComposerTextView()
private let pasteProvider = ImmediateImageProvider(image: image)
private var pastedImages: [[String]] = []
pasteEditor.text = "Keep this draft"
pasteEditor.onPasteImages = { pastedImages.append($0) }
pasteEditor.paste(itemProviders: [pasteProvider])

for readOnly in [true, false] {
  let lockedEditor = ComposerTextView()
  let provider = ImmediateImageProvider(image: image)
  lockedEditor.isReadOnly = readOnly
  lockedEditor.isEditable = readOnly
  lockedEditor.paste(itemProviders: [provider])
  check(provider.loadCount == 0, "Locked inputs must not load pasted image providers")
}

func interceptedPaste(_ items: [String]) -> String? {
  let savedItems = UIPasteboard.general.items
  defer { UIPasteboard.general.items = savedItems }
  let editor = ComposerTextView()
  editor.textPasteThresholdBytes = 32 * 1024
  var intercepted: String?
  editor.onPasteText = { text, _ in intercepted = text }
  UIPasteboard.general.items = items.map { [UTType.utf8PlainText.identifier: $0] }
  editor.paste(nil)
  return intercepted
}
let halfA = String(repeating: "A", count: 20_000)
let halfB = String(repeating: "B", count: 20_000)
check(interceptedPaste([halfA, halfB]) == halfA + halfB, "Text items that together reach the threshold must fold")

// Two-frame animated GIF: a mixed paste keeps the GIF's original bytes and the still image's PNG, in order.
private let gifBytes = Data(base64Encoded: "R0lGODlhAQABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAAIBAABBAQAIfkEAAoAAAAsAAAAAAEAAQCBAP8AAAAAAAAAAAAACAQAAQQEADs=")!
private let gifProvider = NSItemProvider()
gifProvider.registerDataRepresentation(forTypeIdentifier: UTType.gif.identifier, visibility: .all) { completion in
  completion(gifBytes, nil)
  return nil
}
private let gifEditor = ComposerTextView()
gifEditor.onPasteImages = { urls in
  let files = urls.compactMap(URL.init(string:))
  let contents = files.compactMap { try? Data(contentsOf: $0) }
  files.forEach { try? FileManager.default.removeItem(at: $0) }
  check(files.map(\.pathExtension) == ["gif", "png"], "A mixed paste must keep each image's format, in order: \(urls)")
  check(contents.first == gifBytes, "A pasted animated GIF must keep its original bytes")
  check(contents.count == 2 && contents[1] == image.pngData(), "The still image beside a GIF must still attach as PNG")
  print("Composer GIF-paste checks passed")
  exit(0)
}

// A provider that finishes on a later main-queue turn, like a full-size photo still loading.
private let deferredPNG = image.pngData()!
private let deferredProvider = NSItemProvider()
deferredProvider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
  DispatchQueue.main.async { completion(deferredPNG, nil) }
  return nil
}
private var pendingDeltas: [Int] = []
private let deferredEditor = ComposerTextView()
deferredEditor.onPasteImagesPending = { pendingDeltas.append($0) }

// Inline provider completion places the attachment callback before this main-queue check.
DispatchQueue.main.async {
  check(pastedImages.count == 1, "An accepted provider-based paste must emit exactly one attachment batch")
  check(pastedImages[0].count == 1, "One pasted image must produce one attachment")
  guard let url = URL(string: pastedImages[0][0]),
        let data = try? Data(contentsOf: url),
        let decoded = UIImage(data: data) else {
    check(false, "Provider-based paste must create a readable image file")
    return
  }
  try? FileManager.default.removeItem(at: url)
  check(decoded.cgImage?.width == image.cgImage?.width &&
        decoded.cgImage?.height == image.cgImage?.height && data == image.pngData(),
        "The attachment must contain the pasted image's pixels")
  check(pasteEditor.text == "Keep this draft", "Image paste must preserve the draft text")
  print("Composer provider-paste checks passed")
  deferredEditor.onPasteImages = { urls in
    urls.compactMap(URL.init(string:)).forEach { try? FileManager.default.removeItem(at: $0) }
    DispatchQueue.main.async {
      check(pendingDeltas == [1, -1], "A finished paste must settle its preparation: \(pendingDeltas)")
      print("Composer paste-preparation checks passed")
      check(gifProvider.canLoadObject(ofClass: UIImage.self), "A GIF provider must take the image paste path")
      gifEditor.paste(itemProviders: [gifProvider, ImmediateImageProvider(image: image)])
    }
  }
  deferredEditor.paste(itemProviders: [deferredProvider])
  check(pendingDeltas == [1], "Preparation must be reported before the provider finishes: \(pendingDeltas)")
}
dispatchMain()
