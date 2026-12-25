import UIKit

/// Draws one request and reports Approve or Cancel. Every word that isn't in the request is
/// written here, so nothing outside this file can change what Joel reads.
final class SudoSheet: UIViewController, UIScrollViewDelegate, UIAdaptivePresentationControllerDelegate {
  private let request: SudoRequest
  private let machine: String
  private var finish: ((Bool) -> Void)?
  private let scroll = UIScrollView()
  private let command = UIStackView()
  private let hint = UILabel()
  private var approve = UIButton()
  /// How far down the command has been on screen without a gap, in the scroll view's content.
  private var seenTo: CGFloat = 0
  private var measured = CGSize.zero
  private var isShown = false
  private var isExpired = false

  init(_ request: SudoRequest, machine: String, finish: @escaping (Bool) -> Void) {
    self.request = request
    self.machine = machine
    self.finish = finish
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .pageSheet
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("SudoSheet is made in code") }

  // MARK: What is shown

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    presentationController?.delegate = self

    let title = label(machine, .largeTitle, bold: true)
    title.accessibilityTraits = .header
    fill(command, spacing: 10, [label(request.program, .title3, mono: true)] + request.args.map(argument))

    // iOS puts thin or fixed spaces into its own times. A code on every sheet teaches people to
    // overlook codes, so these two become plain spaces, here only.
    let asked = Date(timeIntervalSince1970: TimeInterval(request.created))
      .formatted(date: .abbreviated, time: .standard)
      .replacingOccurrences(of: "[\u{202F}\u{A0}]", with: " ", options: .regularExpression)
    let content = UIStackView()
    fill(content, spacing: 28, [
      group([title, label("as root", .title2, color: .secondaryLabel)]),
      command,
      label("Asked \(asked)", .body, color: .secondaryLabel),
      rule(),
      group([caption("Thread, as T3 names it"), label(request.thread, .body)]),
      group([caption("The agent's words"), label(request.reason, .body)]),
      rule(),
      group([caption("Also signed"), label("User \(request.user) (\(request.uid))", .footnote),
        label("Folder \(request.cwd)", .footnote), label("No input", .footnote)]
        + request.env.map { label($0, .footnote, mono: true) })
    ])

    scroll.delegate = self
    scroll.alwaysBounceVertical = true
    content.translatesAutoresizingMaskIntoConstraints = false
    scroll.addSubview(content)
    let page = UIStackView()
    fill(page, spacing: 0, [scroll, buttons()])
    page.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(page)
    let safe = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      page.topAnchor.constraint(equalTo: safe.topAnchor),
      page.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
      page.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
      page.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
      content.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 32),
      content.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -24),
      content.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 24),
      content.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -24),
      scroll.contentLayoutGuide.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor)
    ])

    // A phone whose clock is already past the end waits for nothing: `clockSlack` lets it sign.
    let left = TimeInterval(request.expires) - Date().timeIntervalSince1970
    if left > 0 {
      Task { [weak self] in
        try? await Task.sleep(for: .seconds(left))
        self?.expire()
      }
    }
  }

  /// One argument: its own block with a line down its whole height, so a long one that wraps
  /// can't be taken for two.
  private func argument(_ value: String) -> UIView {
    let line = UIView()
    line.backgroundColor = .separator
    line.widthAnchor.constraint(equalToConstant: 3).isActive = true
    let text = label(value, .title3, mono: true)
    text.accessibilityLabel = value.isEmpty ? "Argument, empty" : "Argument \(value)"
    let row = UIStackView(arrangedSubviews: [line, text])
    row.spacing = 12
    return row
  }

  /// Text is never cut: every label takes as many lines as it needs.
  private func label(
    _ value: String, _ style: UIFont.TextStyle, bold: Bool = false, mono: Bool = false, color: UIColor = .label
  ) -> UILabel {
    let base = UIFont.preferredFont(
      forTextStyle: style, compatibleWith: UITraitCollection(preferredContentSizeCategory: .large))
    let weight: UIFont.Weight = bold ? .bold : .regular
    let font = mono
      ? UIFont.monospacedSystemFont(ofSize: base.pointSize, weight: weight)
      : UIFont.systemFont(ofSize: base.pointSize, weight: weight)
    let paragraph = NSMutableParagraphStyle()
    paragraph.lineBreakMode = mono ? .byCharWrapping : .byWordWrapping
    var look: [NSAttributedString.Key: Any] = [
      .font: UIFontMetrics(forTextStyle: style).scaledFont(for: font), .paragraphStyle: paragraph
    ]
    let text = NSMutableAttributedString()
    for piece in value.isEmpty ? [VisiblePiece(text: "(empty)", isCode: true)] : visiblePieces(value) {
      // Codes are drawn inverted, so nobody can fake one by writing "<U+202E>".
      look[.foregroundColor] = piece.isCode ? UIColor.systemBackground : color
      look[.backgroundColor] = piece.isCode ? UIColor.label : nil
      text.append(NSAttributedString(string: piece.text, attributes: look))
    }
    let label = UILabel()
    label.numberOfLines = 0
    label.attributedText = text
    label.setContentCompressionResistancePriority(.required, for: .vertical)
    return label
  }

  private func caption(_ text: String) -> UILabel { label(text, .footnote, color: .secondaryLabel) }

  private func rule() -> UIView {
    let line = UIView()
    line.backgroundColor = .separator
    line.heightAnchor.constraint(equalToConstant: 1).isActive = true
    return line
  }

  private func group(_ views: [UIView]) -> UIStackView {
    let stack = UIStackView()
    fill(stack, spacing: 4, views)
    return stack
  }

  private func fill(_ stack: UIStackView, spacing: CGFloat, _ views: [UIView]) {
    stack.axis = .vertical
    stack.spacing = spacing
    views.forEach(stack.addArrangedSubview)
  }

  // MARK: Approve and Cancel

  private func buttons() -> UIView {
    approve = button("Approve with Touch ID", .gray()) { [weak self] in self?.end(approved: true) }
    let cancel = button("Cancel", .filled()) { [weak self] in self?.end(approved: false) }
    hint.text = "Scroll through the whole command to approve it."
    hint.font = .preferredFont(forTextStyle: .footnote)
    // So that the largest size set below counts for it too.
    hint.adjustsFontForContentSizeCategory = true
    hint.textColor = .secondaryLabel
    hint.textAlignment = .center
    hint.numberOfLines = 0
    let stack = UIStackView()
    fill(stack, spacing: 12, [hint, approve, cancel])
    stack.isLayoutMarginsRelativeArrangement = true
    stack.directionalLayoutMargins = .init(top: 12, leading: 24, bottom: 12, trailing: 24)
    // The command needs the room more than the buttons do.
    stack.maximumContentSizeCategory = .accessibilityMedium
    return stack
  }

  private func button(
    _ title: String, _ style: UIButton.Configuration, _ action: @escaping () -> Void
  ) -> UIButton {
    var configuration = style
    configuration.title = title
    configuration.buttonSize = .large
    return UIButton(configuration: configuration, primaryAction: UIAction { _ in action() })
  }

  private func end(approved: Bool) {
    guard let finish, !approved || approve.isEnabled else { return }
    self.finish = nil
    finish(approved)
  }

  /// The checker has probably dropped the request: a fast clock gets here early. Whether an earlier
  /// approval ran isn't known here. Once Approve was tapped, nothing changes under the finger.
  private func expire() {
    guard finish != nil else { return }
    isExpired = true
    hint.text = "This request has expired. It can't be approved any more."
    look()
  }

  func presentationControllerDidDismiss(_: UIPresentationController) { end(approved: false) }

  override func accessibilityPerformEscape() -> Bool {
    end(approved: false)
    return true
  }

  // MARK: The whole command has been on screen

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    isShown = true
    look()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    scroll.layoutIfNeeded()
    // Folding, turning or another text size wraps the command anew, so start over.
    if measured != command.bounds.size {
      measured = command.bounds.size
      seenTo = 0
    }
    look()
  }

  func scrollViewDidScroll(_: UIScrollView) { look() }

  private func look() {
    let frame = command.convert(command.bounds, to: scroll)
    let top = scroll.contentOffset.y + scroll.adjustedContentInset.top
    let bottom = scroll.contentOffset.y + scroll.bounds.height - scroll.adjustedContentInset.bottom
    if isShown, top <= max(seenTo, frame.minY) { seenTo = max(seenTo, bottom) }
    let isWhole = isShown && frame.height > 0 && seenTo >= frame.maxY
    approve.isEnabled = isWhole && !isExpired
    hint.alpha = approve.isEnabled ? 0 : 1
  }
}
