//
//  TonightWidgetView.swift
//  WhatsOnWidget
//
// How the pick is drawn: the app icon's warm black, lamp gold and cream.
//

import AppIntents
import SwiftUI
import UIKit
import WidgetKit

private extension Color {
    static let lampGold = Color(red: 1.0, green: 0.761, blue: 0.302)     // #FFC24D
    static let cream = Color(red: 1.0, green: 0.953, blue: 0.839)        // #FFF3D6
    static let creamDim = Color.cream.opacity(0.72)
    static let plate = Color(red: 0.122, green: 0.086, blue: 0.031)      // #1F1608
    static let plateDark = Color(red: 0.055, green: 0.035, blue: 0.016)  // #0E0904
}

private extension Font {
    static func rounded(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .rounded)
    }
}

private extension TonightTitle {
    var kind: String { mediaType == "tv" ? "Series" : "Film" }

    var length: String? {
        guard let runtime, runtime > 0 else { return nil }
        let hours = runtime / 60, minutes = runtime % 60
        return hours > 0 ? "\(hours)h \(minutes)m" : "\(minutes)m"
    }

    var meta: String {
        [kind, year.map { String($0) }, length].compactMap { $0 }.joined(separator: " · ")
    }

    var service: String? { availableOn.first.map { "On \($0)" } }

    /// "Tonight's movie, 2019" — the line under the pick's name.
    var tonightLine: String {
        let noun = mediaType == "tv" ? "show" : "movie"
        return year.map { "Tonight's \(noun), \($0)" } ?? "Tonight's \(noun)"
    }
}

struct TonightWidgetView: View {
    let entry: TonightEntry
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        content
            .foregroundStyle(Color.cream)
            .containerBackground(for: .widget) { colorScheme == .dark ? Color.plateDark : Color.plate }
    }

    @ViewBuilder private var content: some View {
        switch entry.content {
        case let .pick(title, next):
            Group {
                switch family {
                case .systemLarge: LargePick(entry: entry, title: title, next: next)
                case .systemMedium: WidePick(title: title, source: entry.source)
                default: SmallPick(title: title, source: entry.source)
                }
            }
            .widgetURL(title.deepLink)
        case .signedOut:
            Notice(headline: "Sign in", detail: "Open WhatsOn to see your list.")
        case .noPicks:
            switch entry.source {
            case .watchlist: Notice(headline: "Nothing streaming", detail: "No saved title is on your services now.")
            case .forYou: Notice(headline: "No picks yet", detail: "Open WhatsOn to check your services.")
            }
        case .offline:
            Notice(headline: "No connection", detail: "Your list will be back soon.")
        }
    }
}

// MARK: - Sizes

/// The pick's name in large type, "Tonight's movie, 2019" under it, and where
/// it streams — the same block at every size, scaled to fit.
private struct PickHeading: View {
    let title: TonightTitle
    var titleSize: CGFloat = 26
    var showsService = true

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title.title)
                .font(.rounded(titleSize, .bold))
                .lineLimit(2)
                .minimumScaleFactor(0.6)
                .invalidatableContent()
            Text(title.tonightLine)
                .font(.rounded(titleSize * 0.58))
                .foregroundStyle(Color.creamDim)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .invalidatableContent()
            if showsService, let service = title.service {
                Text(service)
                    .font(.rounded(titleSize * 0.5, .semibold))
                    .foregroundStyle(Color.lampGold)
                    .lineLimit(1)
                    .invalidatableContent()
            }
        }
    }
}

private struct SmallPick: View {
    let title: TonightTitle
    let source: TonightSource

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            SparkPlay().frame(width: 26, height: 26)
            PickHeading(title: title, titleSize: 19, showsService: false)
                .padding(.top, 6)
            Spacer(minLength: 4)
            PickButtons(title: title, source: source, label: "Another")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

private struct WidePick: View {
    let title: TonightTitle
    let source: TonightSource

    var body: some View {
        HStack(spacing: 16) {
            SparkPlay()
                .aspectRatio(616 / 628, contentMode: .fit)
                .frame(maxWidth: 86)
            VStack(alignment: .leading, spacing: 0) {
                PickHeading(title: title, titleSize: 22)
                Spacer(minLength: 6)
                PickButtons(title: title, source: source, label: "Pick another")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }
}

private struct LargePick: View {
    let entry: TonightEntry
    let title: TonightTitle
    let next: [TonightTitle]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 18) {
                SparkPlay()
                    .aspectRatio(616 / 628, contentMode: .fit)
                    .frame(width: 96)
                VStack(alignment: .leading, spacing: 10) {
                    PickHeading(title: title, titleSize: 28)
                    PickButtons(title: title, source: entry.source, label: "Pick another")
                }
            }
            .frame(height: 132)

            if entry.remaining > 1 {
                HStack {
                    Text("\(entry.remaining) titles left")
                        .font(.rounded(17, .semibold))
                        .invalidatableContent()
                    Spacer(minLength: 8)
                    if entry.pageCount > 1 {
                        PageArrow(systemName: "chevron.left", source: entry.source, delta: -1,
                                  enabled: entry.page > 0, label: "Previous titles")
                        PageArrow(systemName: "chevron.right", source: entry.source, delta: 1,
                                  enabled: entry.page < entry.pageCount - 1, label: "More titles")
                    }
                }
                .padding(.top, 14)
                ForEach(next) { row($0).padding(.top, 9) }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder private func row(_ item: TonightTitle) -> some View {
        HStack(spacing: 12) {
            Group {
                if let link = item.deepLink {
                    Link(destination: link) { rowText(item) }
                } else {
                    rowText(item)
                }
            }
            WatchedCircle(title: item, source: entry.source, size: 24)
        }
        .frame(height: 30)
    }

    private func rowText(_ item: TonightTitle) -> some View {
        HStack {
            Text(item.title)
                .font(.rounded(16, .semibold))
                .lineLimit(1)
            Spacer(minLength: 8)
            if let year = item.year {
                Text(String(year))
                    .font(.rounded(15))
                    .foregroundStyle(Color.creamDim)
            }
        }
        .contentShape(Rectangle())
        .invalidatableContent()
    }
}

private struct Notice: View {
    let headline: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            SparkPlay().frame(width: 34, height: 34)
            Spacer(minLength: 6)
            Text(headline).font(.rounded(17, .bold)).lineLimit(1).minimumScaleFactor(0.8)
            Text(detail).font(.rounded(13)).foregroundStyle(Color.creamDim).lineLimit(3)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

// MARK: - Parts

private struct PickButtons: View {
    let title: TonightTitle
    let source: TonightSource
    let label: String

    var body: some View {
        HStack(spacing: 10) {
            Button(intent: AnotherPickIntent(source: source)) {
                Text(label)
                    .font(.rounded(15, .semibold))
                    .foregroundStyle(Color.plateDark)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .frame(maxWidth: .infinity)
                    .frame(height: 34)
                    .background(Color.lampGold, in: Capsule())
            }
            .buttonStyle(.plain)
            WatchedCircle(title: title, source: source, size: 28)
        }
    }
}

/// An empty circle that marks a title watched; the title then leaves the list.
private struct WatchedCircle: View {
    let title: TonightTitle
    let source: TonightSource
    let size: CGFloat

    var body: some View {
        Button(intent: MarkWatchedIntent(itemId: title.itemId, source: source)) {
            Circle()
                .strokeBorder(Color.cream, lineWidth: 2)
                .frame(width: size, height: size)
                .frame(width: max(size, 34), height: max(size, 34))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Mark \(title.title) as watched")
    }
}

/// ‹ or › over the list. At either end it stays visible but dim, and a tap
/// there changes nothing.
private struct PageArrow: View {
    let systemName: String
    let source: TonightSource
    let delta: Int
    let enabled: Bool
    let label: String

    var body: some View {
        Button(intent: TurnListPageIntent(source: source, delta: delta)) {
            Image(systemName: systemName)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(enabled ? Color.cream : Color.creamDim.opacity(0.4))
                .frame(width: 34, height: 30)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }
}

/// "Spark Play", from design/whatson-icon.svg.
private struct SparkPlay: View {
    var body: some View {
        ZStack {
            PlayShape().fill(Color.lampGold).widgetAccentable()
            SparkShape().fill(Color.cream)
        }
        .accessibilityHidden(true)
    }
}

/// Icon coordinates, cropped to the mark, into the view's own box.
private func iconPoint(_ x: CGFloat, _ y: CGFloat, in rect: CGRect) -> CGPoint {
    CGPoint(x: rect.minX + (x - 224) / 616 * rect.width, y: rect.minY + (y - 194) / 628 * rect.height)
}

private struct PlayShape: Shape {
    func path(in rect: CGRect) -> Path {
        func at(_ x: CGFloat, _ y: CGFloat) -> CGPoint { iconPoint(x, y, in: rect) }
        var path = Path()
        path.move(to: at(224, 350))
        path.addQuadCurve(to: at(272, 302), control: at(224, 302))
        path.addQuadCurve(to: at(297, 309), control: at(286, 302))
        path.addLine(to: at(664, 520))
        path.addQuadCurve(to: at(688, 562), control: at(688, 536))
        path.addQuadCurve(to: at(664, 604), control: at(688, 588))
        path.addLine(to: at(297, 815))
        path.addQuadCurve(to: at(272, 822), control: at(286, 822))
        path.addQuadCurve(to: at(224, 774), control: at(224, 822))
        path.closeSubpath()
        return path
    }
}

private struct SparkShape: Shape {
    func path(in rect: CGRect) -> Path {
        func at(_ x: CGFloat, _ y: CGFloat) -> CGPoint { iconPoint(x, y, in: rect) }
        var path = Path()
        path.move(to: at(712, 194))
        path.addQuadCurve(to: at(830, 312), control: at(737, 287))
        path.addQuadCurve(to: at(712, 430), control: at(737, 337))
        path.addQuadCurve(to: at(594, 312), control: at(687, 337))
        path.addQuadCurve(to: at(712, 194), control: at(687, 287))
        path.closeSubpath()
        return path
    }
}
