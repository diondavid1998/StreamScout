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
                case .systemLarge: LargePick(title: title, source: entry.source, next: next, posters: entry.posters)
                case .systemMedium: WidePick(title: title, source: entry.source, poster: entry.posters[title.itemId])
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

private struct SmallPick: View {
    let title: TonightTitle
    let source: TonightSource

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                SparkPlay().frame(width: 18, height: 18)
                Text(source == .watchlist ? "Watchlist" : "Tonight").font(.rounded(15)).foregroundStyle(Color.creamDim)
            }
            Text(title.title)
                .font(.rounded(18, .bold))
                .lineLimit(2)
                .minimumScaleFactor(0.75)
                .padding(.top, 6)
                .invalidatableContent()
            Text(title.service ?? title.meta)
                .font(.rounded(13))
                .foregroundStyle(Color.creamDim)
                .lineLimit(1)
                .padding(.top, 3)
                .invalidatableContent()
            Spacer(minLength: 4)
            PickButtons(title: title, source: source, label: "Another")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}

private struct WidePick: View {
    let title: TonightTitle
    let source: TonightSource
    let poster: UIImage?

    var body: some View {
        HStack(spacing: 14) {
            Poster(image: poster, title: title.title, radius: 10)
            VStack(alignment: .leading, spacing: 0) {
                Text(title.title)
                    .font(.rounded(20, .bold))
                    .lineLimit(2)
                    .minimumScaleFactor(0.75)
                    .invalidatableContent()
                Text(title.meta)
                    .font(.rounded(13))
                    .foregroundStyle(Color.creamDim)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                    .padding(.top, 3)
                    .invalidatableContent()
                if let service = title.service {
                    Text(service)
                        .font(.rounded(13, .semibold))
                        .foregroundStyle(Color.lampGold)
                        .lineLimit(1)
                        .padding(.top, 2)
                        .invalidatableContent()
                }
                Spacer(minLength: 4)
                PickButtons(title: title, source: source, label: "Pick another")
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }
}

private struct LargePick: View {
    let title: TonightTitle
    let source: TonightSource
    let next: [TonightTitle]
    let posters: [String: UIImage]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            WidePick(title: title, source: source, poster: posters[title.itemId])
                .frame(height: 124)
            if let why = title.why.first {
                Text(why)
                    .font(.rounded(13))
                    .foregroundStyle(Color.creamDim)
                    .lineLimit(1)
                    .padding(.top, 8)
                    .invalidatableContent()
            }
            Spacer(minLength: 8)
            if !next.isEmpty {
                Text(source == .watchlist ? "Also on your watchlist" : "Up next").font(.rounded(15, .semibold))
                ForEach(next) { row($0).padding(.top, 7) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder private func row(_ item: TonightTitle) -> some View {
        let label = HStack(spacing: 12) {
            Poster(image: posters[item.itemId], title: item.title, radius: 5)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title).font(.rounded(15, .semibold)).lineLimit(1)
                Text(item.meta).font(.rounded(13)).foregroundStyle(Color.creamDim).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .frame(height: 36)
        .contentShape(Rectangle())

        if let link = item.deepLink { Link(destination: link) { label } } else { label }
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
        HStack(spacing: 8) {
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
            Button(intent: MarkWatchedIntent(itemId: title.itemId, source: source)) {
                Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(Color.cream)
                    .frame(width: 34, height: 34)
                    .background(Color.cream.opacity(0.16), in: Circle())
            }
            .accessibilityLabel("Mark \(title.title) as watched")
        }
        .buttonStyle(.plain)
    }
}

/// The poster, or the app's mark where there is none.
private struct Poster: View {
    let image: UIImage?
    let title: String
    let radius: CGFloat

    var body: some View {
        Color.cream.opacity(0.1)
            .aspectRatio(2 / 3, contentMode: .fit)
            .overlay {
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        // Keeps its own colors on a tinted Home Screen.
                        .widgetAccentedRenderingMode(.fullColor)
                        .scaledToFill()
                } else {
                    GeometryReader { box in
                        SparkPlay()
                            .frame(width: box.size.width * 0.5, height: box.size.width * 0.5)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .accessibilityLabel("Poster for \(title)")
            .accessibilityHidden(image == nil)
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
