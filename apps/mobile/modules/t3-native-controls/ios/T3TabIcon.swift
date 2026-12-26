import UIKit

/// A symbol in a fixed color, as an image source for the upright bar, which takes its icons from
/// JavaScript. It has the size UIKit gives a tab's symbol.
enum T3TabIcon {
  static func imageSource(
    symbol: String, tint: UIColor, scale: Double, overlay: (CGRect, CGContext) -> Void = { _, _ in }
  ) -> [String: Any]? {
    let configuration = UIImage.SymbolConfiguration(pointSize: 18, weight: .medium, scale: .large)
    guard let image = UIImage(systemName: symbol, withConfiguration: configuration)?
      .withTintColor(tint, renderingMode: .alwaysOriginal)
    else { return nil }
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.preferredRange = .standard
    let box = CGRect(origin: .zero, size: image.size)
    // UIKit centers a symbol in a tab by its alignment rect, and an image by its size.
    let insets = image.alignmentRectInsets
    let rise = ((insets.top - insets.bottom) / 2 * scale).rounded(.up) / scale
    let png = UIGraphicsImageRenderer(size: image.size, format: format).pngData { context in
      image.draw(in: box.offsetBy(dx: 0, dy: -rise))
      overlay(box, context.cgContext)
    }
    return [
      "uri": "data:image/png;base64,\(png.base64EncodedString())",
      "width": Double(image.size.width),
      "height": Double(image.size.height),
      "scale": scale,
    ]
  }
}
