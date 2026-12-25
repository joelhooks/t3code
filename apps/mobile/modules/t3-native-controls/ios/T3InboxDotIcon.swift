import UIKit

/// The inbox's urgent dot, drawn into its tray icon for both tab bars. UIKit tints a tab's whole
/// icon one color and places its own badge by the bar's shape, so on the Duo's upright bar that
/// badge lands beside the tab above.
enum T3InboxDotIcon {
  /// Puts the dot on the tray's upper right corner, inside a gap cut from the tray. `box` is where
  /// the symbol was drawn; the measures are for the 33 pt wide box it has at tab bar size.
  static func drawDot(_ color: UIColor, on box: CGRect, in context: CGContext) {
    let unit = box.width / 33
    let dot = CGRect(x: box.minX + 24 * unit, y: box.minY + 4.3 * unit, width: 0, height: 0)
      .insetBy(dx: -4.25 * unit, dy: -4.25 * unit)
    context.setBlendMode(.clear)
    context.fillEllipse(in: dot.insetBy(dx: -1.5 * unit, dy: -1.5 * unit))
    context.setBlendMode(.normal)
    context.setFillColor(color.cgColor)
    context.fillEllipse(in: dot)
  }

  /// An image source for the upright bar, which takes its icons from JavaScript, at the size UIKit
  /// gives a tab's symbol.
  static func imageSource(filled: Bool, tint: UIColor, dot: UIColor, scale: Double) -> [String: Any]? {
    let configuration = UIImage.SymbolConfiguration(pointSize: 18, weight: .medium, scale: .large)
    guard let tray = UIImage(systemName: filled ? "tray.fill" : "tray", withConfiguration: configuration)?
      .withTintColor(tint, renderingMode: .alwaysOriginal)
    else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.preferredRange = .standard
    let box = CGRect(origin: .zero, size: tray.size)
    let png = UIGraphicsImageRenderer(size: tray.size, format: format).pngData { context in
      // UIKit rests a symbol a third of a point higher in a tab than an image of the same size.
      tray.draw(in: box.offsetBy(dx: 0, dy: -1.0 / 3))
      drawDot(dot, on: box, in: context.cgContext)
    }
    return [
      "uri": "data:image/png;base64,\(png.base64EncodedString())",
      "width": Double(tray.size.width),
      "height": Double(tray.size.height),
      "scale": scale,
    ]
  }
}
