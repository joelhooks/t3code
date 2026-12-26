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

  static func imageSource(filled: Bool, tint: UIColor, dot: UIColor, scale: Double) -> [String: Any]? {
    T3TabIcon.imageSource(symbol: filled ? "tray.fill" : "tray", tint: tint, scale: scale) { box, context in
      drawDot(dot, on: box, in: context)
    }
  }
}
