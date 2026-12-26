import ActivityKit
import SwiftUI
import WidgetKit

struct AgentActivityLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: LiveActivityAttributes.self) { context in
      AgentActivityBannerContainer(context: context)
    } dynamicIsland: { context in
      let model = AgentActivityLiveModel(context: context)
      return DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          HStack(spacing: 5) {
            T3MarkLogo(height: 15, color: model.tint(for: .dark, monochrome: false))
            Text(model.attentionRow == nil ? model.activeLabel : "\(model.attentionRows.count)")
              .font(.system(size: 13, weight: .bold))
              .foregroundStyle(model.tint(for: .dark, monochrome: false))
          }
          .padding(.leading, 4)
          .padding(.vertical, 4)
        }
        DynamicIslandExpandedRegion(.bottom) {
          VStack(alignment: .leading, spacing: 5) {
            AgentActivityRows(
              model: model,
              colorScheme: .dark,
              monochrome: false,
              isLuminanceReduced: false
            )
          }
          .padding(.vertical, 2)
          .padding(.horizontal, 8)
          .widgetURL(model.deepLinkURL)
        }
      } compactLeading: {
        T3MarkLogo(height: 14, color: model.tint(for: .dark, monochrome: false))
          .widgetURL(model.deepLinkURL)
      } compactTrailing: {
        if model.showCompactGlyph {
          Image(systemName: AgentPhaseStyle.symbol(model.heroRow?.phase ?? "running"))
            .resizable()
            .aspectRatio(contentMode: .fit)
            .frame(width: 14, height: 14)
            .foregroundStyle(model.tint(for: .dark, monochrome: false))
            .accessibilityLabel(model.agentsLabel)
            .widgetURL(model.deepLinkURL)
        } else {
          Text(model.compactTrailingLabel)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(model.tint(for: .dark, monochrome: false))
            .lineLimit(1)
            .minimumScaleFactor(0.5)
            .widgetURL(model.deepLinkURL)
        }
      } minimal: {
        if let hero = model.heroRow {
          Image(systemName: AgentPhaseStyle.symbol(hero.phase))
            .resizable()
            .aspectRatio(contentMode: .fit)
            .frame(width: 13, height: 13)
            .foregroundStyle(
              AgentPhaseStyle.color(hero.phase, colorScheme: .dark, monochrome: false)
            )
            .widgetURL(model.deepLinkURL)
        } else {
          T3MarkLogo(height: 11, color: model.tint(for: .dark, monochrome: false))
            .widgetURL(model.deepLinkURL)
        }
      }
      .widgetURL(model.deepLinkURL)
    }
    .supplementalFamiliesIfAvailable()
  }
}

private extension WidgetConfiguration {
  func supplementalFamiliesIfAvailable() -> some WidgetConfiguration {
    if #available(iOS 18.0, iOSApplicationExtension 18.0, *) {
      return self.supplementalActivityFamilies([.small, .medium])
    } else {
      return self
    }
  }
}

private struct AgentActivityLiveModel {
  let payload: AgentActivityPayload
  /// Only waits get a line. A relay that still sends working agents gets a bare count.
  let shownRows: [AgentActivityRow]
  let hiddenCount: Int
  let attentionRows: [AgentActivityRow]
  let attentionRow: AgentActivityRow?
  let failedRow: AgentActivityRow?
  let heroRow: AgentActivityRow?
  let activeCount: Int
  let allDone: Bool
  let isStale: Bool
  let deepLinkURL: URL?

  init(context: ActivityViewContext<LiveActivityAttributes>) {
    let decoded = WidgetAppGroup.decodeJSON(AgentActivityPayload.self, from: context.state.props)
      ?? AgentActivityPayload()
    self.payload = decoded
    self.isStale = context.isStale

    let rawActivities = decoded.activities ?? []
    let activities = context.isStale
      ? AgentPhaseStyle.staleRows(rawActivities, outOfDateLabel: decoded.text?.outOfDate ?? "Out of date")
      : rawActivities
    self.attentionRows = activities.filter {
      $0.phase == "waiting_for_approval" || $0.phase == "waiting_for_input"
    }
    self.attentionRow = attentionRows.first
    self.failedRow = activities.first { $0.phase == "failed" }
    self.heroRow = attentionRow ?? failedRow ?? activities.first
    self.shownRows = context.isStale
      ? (heroRow.map { [$0] } ?? [])
      : Array(attentionRows.prefix(2))
    self.hiddenCount = max(0, attentionRows.count - 2)
    self.activeCount = decoded.activeCount ?? 0
    self.allDone = activeCount == 0

    self.deepLinkURL = WidgetAppGroup.deepLinkURL(from: heroRow?.deepLink)
      ?? context.attributes.url.flatMap(URL.init(string:))
  }

  var text: AgentActivityText? { payload.text }

  var doneLabel: String {
    failedRow != nil ? (text?.failed ?? "Failed") : (text?.done ?? "Done")
  }

  var outcomeLabel: String {
    failedRow != nil
      ? (text?.workFailed ?? "Agent work failed")
      : (text?.workCompleted ?? "Agent work completed")
  }

  var agentsLabel: String {
    if allDone { return outcomeLabel }
    if isStale { return text?.statusOutOfDate ?? "Agent status out of date" }
    return text?.activeAgents?[String(activeCount)]
      ?? "\(activeCount) active \(activeCount == 1 ? "agent" : "agents")"
  }

  func label(for row: AgentActivityRow) -> String {
    // The decision inbox row's status is its urgent count.
    if row.threadId == "decision-inbox" { return row.status }
    switch row.phase {
    case "waiting_for_approval": return text?.approval ?? "Approval"
    case "waiting_for_input": return text?.input ?? "Input"
    default: return row.status
    }
  }

  var activeLabel: String {
    if allDone { return doneLabel }
    if isStale { return text?.outOfDate ?? "Out of date" }
    return text?.active?[String(activeCount)] ?? "\(activeCount) active"
  }

  var showCompactGlyph: Bool {
    attentionRow == nil && failedRow == nil && !allDone && !isStale
  }

  var compactTrailingLabel: String {
    if let attentionRow {
      return label(for: attentionRow)
    }
    if failedRow != nil {
      return text?.failed ?? "Failed"
    }
    return activeLabel
  }

  func tint(for colorScheme: ColorScheme, monochrome: Bool, isLuminanceReduced: Bool = false) -> Color {
    AgentPhaseStyle.color(
      heroRow?.phase,
      colorScheme: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
  }
}

private struct AgentActivityBannerContainer: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.widgetRenderingMode) private var renderingMode
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  let context: ActivityViewContext<LiveActivityAttributes>

  var body: some View {
    let model = AgentActivityLiveModel(context: context)
    let monochrome = renderingMode == .accented || renderingMode == .vibrant
    if #available(iOS 18.0, iOSApplicationExtension 18.0, *) {
      AgentActivityAdaptiveBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    } else {
      AgentActivityMediumBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    }
  }
}

@available(iOS 18.0, iOSApplicationExtension 18.0, *)
private struct AgentActivityAdaptiveBanner: View {
  @Environment(\.activityFamily) private var activityFamily
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  var body: some View {
    if activityFamily == .small {
      AgentActivitySmallBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    } else {
      AgentActivityMediumBanner(
        model: model,
        colorScheme: colorScheme,
        monochrome: monochrome,
        isLuminanceReduced: isLuminanceReduced
      )
    }
  }
}

private struct AgentActivityMediumBanner: View {
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  private var backgroundTint: Color? {
    if #available(iOS 26.0, iOSApplicationExtension 26.0, *) {
      return .clear
    }
    return nil
  }

  var body: some View {
    let headerColor = model.tint(
      for: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
    HStack(spacing: 10) {
      T3MarkLogo(height: 13, color: .primary)
      VStack(alignment: .leading, spacing: 6) {
        if model.shownRows.isEmpty {
          Text(model.agentsLabel)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(model.allDone ? headerColor : .primary)
            .lineLimit(1)
        } else {
          AgentActivityRows(
            model: model,
            colorScheme: colorScheme,
            monochrome: monochrome,
            isLuminanceReduced: isLuminanceReduced
          )
        }
      }
      Spacer(minLength: 0)
    }
    .padding(14)
    .activityBackgroundTint(backgroundTint)
    .widgetURL(model.deepLinkURL)
  }
}

private struct AgentActivitySmallBanner: View {
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  var body: some View {
    let headerColor = model.tint(
      for: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 7) {
        T3MarkLogo(height: 14, color: .primary)
        Text(model.shownRows.first.map(model.label(for:)) ?? model.activeLabel)
          .font(.system(size: 13, weight: .bold))
          .foregroundStyle(headerColor)
          .lineLimit(1)
        Spacer(minLength: 6)
      }
      if let row = model.shownRows.first {
        Text(row.threadTitle)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(.primary)
          .lineLimit(1)
      }
    }
    .padding(10)
    .widgetURL(model.deepLinkURL)
  }
}

/// widgetURL covers the whole card, so each row links to its own thread.
struct AgentActivityRowLink<Content: View>: View {
  let row: AgentActivityRow
  @ViewBuilder let content: Content

  var body: some View {
    if let url = WidgetAppGroup.deepLinkURL(from: row.deepLink) {
      Link(destination: url) { content }
        .buttonStyle(.plain)
    } else {
      content
    }
  }
}

private struct AgentActivityRows: View {
  let model: AgentActivityLiveModel
  let colorScheme: ColorScheme
  let monochrome: Bool
  let isLuminanceReduced: Bool

  var body: some View {
    ForEach(Array(model.shownRows.enumerated()), id: \.offset) { index, row in
      if let url = WidgetAppGroup.deepLinkURL(from: row.deepLink) {
        Link(destination: url) { content(row, hidden: index == 1 ? model.hiddenCount : 0) }
      } else {
        content(row, hidden: index == 1 ? model.hiddenCount : 0)
      }
    }
  }

  private func content(_ row: AgentActivityRow, hidden: Int) -> some View {
    let tint = AgentPhaseStyle.color(
      row.phase,
      colorScheme: colorScheme,
      monochrome: monochrome,
      isLuminanceReduced: isLuminanceReduced
    )
    // Color.primary, not .primary: a Link makes the hierarchical style resolve to its accent color.
    return HStack(spacing: 5) {
      Text(model.label(for: row))
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(tint)
        .lineLimit(1)
        .layoutPriority(1)
      Text(verbatim: "·")
        .font(.system(size: 13))
        .foregroundStyle(tint)
      Text(row.threadTitle)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(Color.primary)
        .lineLimit(1)
      Spacer(minLength: 0)
      if hidden > 0 {
        Text(verbatim: "+\(hidden)")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(Color.primary)
          .layoutPriority(1)
      }
    }
  }
}
