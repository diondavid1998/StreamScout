//
//  ShelfWidget.swift
//  WhatsOnWidget
//
// The Poster Shelf: what is streaming on the reader's services, as posters,
// sorted and filtered the way they set it up. No buttons; a tap opens a title.
//

import AppIntents
import SwiftUI
import UIKit
import WidgetKit

// MARK: - Settings

enum ShelfSortOption: String, AppEnum {
    case dailyShuffle, highestRated, critics, recentlyAdded, shortest, newest, popular, alphabetical

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Sort by"
    static let caseDisplayRepresentations: [ShelfSortOption: DisplayRepresentation] = [
        .dailyShuffle: "Daily shuffle",
        .highestRated: "Highest rated",
        .critics: "Rotten Tomatoes",
        .recentlyAdded: "Recently added",
        .shortest: "Shortest first",
        .newest: "Newest release",
        .popular: "Most popular",
        .alphabetical: "A–Z",
    ]

    var value: ShelfSort { ShelfSort(rawValue: rawValue) ?? .dailyShuffle }
}

enum ShelfKindOption: String, AppEnum {
    case all, movies, series

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Type"
    static let caseDisplayRepresentations: [ShelfKindOption: DisplayRepresentation] = [
        .all: "Films & series",
        .movies: "Films only",
        .series: "Series only",
    ]

    var value: ShelfKind { ShelfKind(rawValue: rawValue) ?? .all }
}

enum ShelfLengthOption: String, AppEnum {
    case any, under90, under120, epic

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Length"
    static let caseDisplayRepresentations: [ShelfLengthOption: DisplayRepresentation] = [
        .any: "Any",
        .under90: "Under 90 min",
        .under120: "Under 2 hours",
        .epic: "Epic (2h 30m+)",
    ]

    var value: ShelfLength { ShelfLength(rawValue: rawValue) ?? .any }
}

struct ShelfConfiguration: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Poster Shelf"
    static let description = IntentDescription("Posters of what's streaming on your services.")

    @Parameter(title: "List", default: .watchlist)
    var source: TonightSource

    @Parameter(title: "Sort by", default: .dailyShuffle)
    var sort: ShelfSortOption

    @Parameter(title: "Type", default: .all)
    var kind: ShelfKindOption

    @Parameter(title: "Length", default: .any)
    var length: ShelfLengthOption

    /// A year, and everything released after it. Empty for any year.
    @Parameter(title: "Released from")
    var yearFrom: Int?

    @Parameter(title: "Show posters", default: true)
    var showPosters: Bool

    var options: ShelfOptions {
        ShelfOptions(forYou: source == .forYou, sort: sort.value, kind: kind.value, length: length.value,
                     yearFrom: yearFrom.flatMap { (1900...2100).contains($0) ? $0 : nil })
    }
}

// MARK: - Widget

struct ShelfWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: ShelfWidgetKind.shelf, intent: ShelfConfiguration.self, provider: ShelfProvider()) {
            ShelfWidgetView(entry: $0)
        }
        .configurationDisplayName("Poster Shelf")
        .description("Posters of what's streaming on your services. Long-press to change the sort.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

struct ShelfEntry: TimelineEntry {
    enum Content {
        case titles([TonightTitle], total: Int)
        case signedOut
        case empty
        case offline
    }

    let date: Date
    let options: ShelfOptions
    let content: Content
    /// When the list was last fetched, which an offline redraw can be well before `date`.
    var updated: Date
    var posters: [String: UIImage] = [:]
    /// Drawn from the saved list because the server could not be reached.
    var isStale = false

    static let sample = ShelfEntry(
        date: .now,
        options: ShelfOptions(sort: .highestRated),
        content: .titles([
            TonightTitle(itemId: "movie-496243", title: "Parasite", year: 2019, mediaType: "movie", runtime: 132,
                         availableOn: ["Hulu"], imdbScore: 8.5),
            TonightTitle(itemId: "tv-95396", title: "Severance", year: 2022, mediaType: "tv",
                         availableOn: ["Apple TV+"], imdbScore: 8.7),
            TonightTitle(itemId: "tv-136315", title: "The Bear", year: 2022, mediaType: "tv",
                         availableOn: ["Hulu"], imdbScore: 8.6),
            TonightTitle(itemId: "movie-120467", title: "The Grand Budapest Hotel", year: 2014, mediaType: "movie",
                         runtime: 100, availableOn: ["Max"], imdbScore: 8.1),
            TonightTitle(itemId: "movie-693134", title: "Dune: Part Two", year: 2024, mediaType: "movie",
                         runtime: 166, availableOn: ["Max"], imdbScore: 8.5),
            TonightTitle(itemId: "movie-666277", title: "Past Lives", year: 2023, mediaType: "movie",
                         runtime: 106, availableOn: ["Netflix"], imdbScore: 7.8),
        ], total: 22),
        updated: .now
    )
}

// MARK: - Timeline

/// The last list fetched for each combination of settings, for when the
/// server cannot be reached.
private enum ShelfMemory {
    private struct Saved: Codable {
        let titles: [TonightTitle]
        let at: Date
    }

    static func load(_ options: ShelfOptions) -> (titles: [TonightTitle], at: Date)? {
        guard let data = UserDefaults.standard.data(forKey: options.cacheKey),
              let saved = try? JSONDecoder().decode(Saved.self, from: data) else { return nil }
        return (saved.titles, saved.at)
    }

    static func save(_ titles: [TonightTitle], _ options: ShelfOptions) {
        UserDefaults.standard.set(try? JSONEncoder().encode(Saved(titles: titles, at: .now)), forKey: options.cacheKey)
    }

    static func clear() {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("shelf_") {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }
}

struct ShelfProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> ShelfEntry { .sample }

    func snapshot(for configuration: ShelfConfiguration, in context: Context) async -> ShelfEntry {
        if context.isPreview { return .sample }
        return await load(configuration, family: context.family)
    }

    func timeline(for configuration: ShelfConfiguration, in context: Context) async -> Timeline<ShelfEntry> {
        let entry = await load(configuration, family: context.family)
        let next: Date
        if case .offline = entry.content {
            next = entry.date.addingTimeInterval(10 * 60)
        } else if entry.isStale {
            // Often the server still finishing a lookup the last request
            // started, so the next try usually succeeds.
            next = entry.date.addingTimeInterval(10 * 60)
        } else {
            // The daily shuffle turns over at midnight; otherwise every few
            // hours, since the app also asks for a redraw when it is put away.
            let midnight = Calendar.current.nextDate(
                after: entry.date, matching: DateComponents(hour: 0, minute: 1), matchingPolicy: .nextTime
            ) ?? .distantFuture
            next = min(midnight, entry.date.addingTimeInterval(3 * 60 * 60))
        }
        return Timeline(entries: [entry], policy: .after(next))
    }

    private func load(_ configuration: ShelfConfiguration, family: WidgetFamily) async -> ShelfEntry {
        let now = Date.now
        let options = configuration.options

        var titles: [TonightTitle]
        var updated = now
        var isStale = false
        do {
            guard let token = try AppSession.token() else { throw TonightError.signedOut }
            titles = try await TonightAPI.shelf(options, token: token)
            ShelfMemory.save(titles, options)
        } catch TonightError.signedOut {
            // The list belongs to whoever was signed in.
            ShelfMemory.clear()
            return ShelfEntry(date: now, options: options, content: .signedOut, updated: now)
        } catch {
            guard let saved = ShelfMemory.load(options) else {
                return ShelfEntry(date: now, options: options, content: .offline, updated: now)
            }
            titles = saved.titles
            updated = saved.at
            isStale = true
        }

        let arranged = Shelf.arrange(titles, options, day: Tonight.dayNumber(now))
        guard !arranged.isEmpty else {
            return ShelfEntry(date: now, options: options, content: .empty, updated: updated, isStale: isStale)
        }
        let shown = Array(arranged.prefix(family.shelfCount))

        // Loaded before the draw, because a widget cannot load while drawing.
        // Small enough to decode in a widget's memory.
        var posters: [String: UIImage] = [:]
        if configuration.showPosters {
            let width = family == .systemSmall ? 342 : 185
            await withTaskGroup(of: (String, Data?).self) { group in
                for title in shown {
                    let id = title.itemId, address = title.posterUrl
                    group.addTask { (id, await TonightAPI.poster(address, width: width)) }
                }
                for await (id, data) in group { posters[id] = data.flatMap(UIImage.init(data:)) }
            }
        }
        return ShelfEntry(
            date: now, options: options, content: .titles(shown, total: arranged.count),
            updated: updated, posters: posters, isStale: isStale
        )
    }
}

private extension WidgetFamily {
    var shelfCount: Int {
        switch self {
        case .systemSmall: return 1
        case .systemMedium: return 4
        default: return 6
        }
    }
}

extension TonightAPI {
    /// The shelf's list, before it is put in order.
    static func shelf(_ options: ShelfOptions, token: String) async throws -> [TonightTitle] {
        if options.forYou {
            var slate: [String: Any] = ["mediaType": options.kind.mediaType ?? "all"]
            if let yearFrom = options.yearFrom { slate["yearMin"] = yearFrom }
            // Tonight's own bands, where one matches the setting exactly.
            switch options.length {
            case .under90: slate["runtime"] = "short"
            case .epic: slate["runtime"] = "epic"
            case .any, .under120: break
            }
            return try await picks(slate: slate, exclude: [], token: token)
        }
        var query = [
            "watchlistOnly": "true", "streamingOnly": "true", "hideWatched": "true",
            "sortBy": options.sort.serverSort, "limit": "100",
        ]
        if let mediaType = options.kind.mediaType { query["mediaType"] = mediaType }
        if let minimum = options.length.minimum { query["runtimeMin"] = String(minimum) }
        if let maximum = options.length.maximum { query["runtimeMax"] = String(maximum) }
        if let yearFrom = options.yearFrom { query["yearMin"] = String(yearFrom) }
        return try await catalog(query: query, token: token)
    }
}

// MARK: - Views

private extension Color {
    static let shelfBlack = Color(red: 0.051, green: 0.051, blue: 0.063)    // #0D0D10
    static let shelfPink = Color(red: 1.0, green: 0.302, blue: 0.427)       // #FF4D6D
    static let shelfDim = Color.white.opacity(0.72)
}

struct ShelfWidgetView: View {
    let entry: ShelfEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        content
            .foregroundStyle(.white)
            .containerBackground(for: .widget) { background }
    }

    /// The small size is one poster, edge to edge, so it is the background.
    private var smallTitle: TonightTitle? {
        guard family == .systemSmall, case let .titles(titles, _) = entry.content else { return nil }
        return titles.first
    }

    @ViewBuilder private var background: some View {
        if let title = smallTitle {
            ZStack {
                PosterBackdrop(title: title, image: entry.posters[title.itemId])
                LinearGradient(colors: [.clear, .black.opacity(0.9)], startPoint: .center, endPoint: .bottom)
            }
        } else {
            Color.shelfBlack
        }
    }

    private var heading: String { entry.options.forYou ? "Picks for you" : "On your services" }

    @ViewBuilder private var content: some View {
        switch entry.content {
        case let .titles(titles, total):
            switch family {
            case .systemSmall:
                if let title = titles.first {
                    SmallShelf(title: title, total: total, sort: entry.options.sort)
                        .widgetURL(title.deepLink)
                }
            case .systemMedium:
                VStack(alignment: .leading, spacing: 8) {
                    header(heading)
                    HStack(spacing: 8) {
                        ForEach(titles) { tile($0, caption: $0.availableOn.first) }
                    }
                }
            default:
                VStack(alignment: .leading, spacing: 10) {
                    header("\(heading) · \(total)")
                    Grid(horizontalSpacing: 8, verticalSpacing: 8) {
                        ForEach(Array(stride(from: 0, to: titles.count, by: 3)), id: \.self) { start in
                            GridRow {
                                ForEach(titles[start..<min(start + 3, titles.count)]) { title in
                                    tile(title, caption: [title.availableOn.first, title.lengthOrKind]
                                        .compactMap { $0 }.joined(separator: " · "))
                                }
                            }
                        }
                    }
                    HStack {
                        Text("Updated \(entry.updated, style: .relative) ago")
                        Spacer(minLength: 8)
                        Text("Tap a poster to open")
                    }
                    .font(.system(size: 11))
                    .foregroundStyle(Color.white.opacity(0.6))
                    .lineLimit(1)
                }
            }
        case .signedOut:
            ShelfNotice(headline: "Sign in", detail: "Open WhatsOn to see your shelf.")
        case .empty:
            if entry.options.forYou {
                ShelfNotice(headline: "No picks yet", detail: "Nothing matches these settings tonight.")
            } else {
                ShelfNotice(headline: "Nothing streaming",
                            detail: "No saved title matching these settings is on your services now.")
            }
        case .offline:
            ShelfNotice(headline: "No connection", detail: "Your shelf will be back soon.")
        }
    }

    private func header(_ text: String) -> some View {
        HStack {
            Text(text).font(.system(size: family == .systemLarge ? 14 : 12, weight: .bold)).lineLimit(1)
            Spacer(minLength: 6)
            Text(entry.options.label)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(Color.shelfPink)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Color.shelfPink.opacity(0.14), in: Capsule())
                .lineLimit(1)
        }
    }

    @ViewBuilder private func tile(_ title: TonightTitle, caption: String?) -> some View {
        let poster = PosterTile(title: title, image: entry.posters[title.itemId],
                                badge: title.badge(for: entry.options.sort), caption: caption)
        if let link = title.deepLink { Link(destination: link) { poster } } else { poster }
    }
}

private extension TonightTitle {
    var lengthOrKind: String? {
        if mediaType == "tv" { return "Series" }
        guard let runtime, runtime > 0 else { return nil }
        let hours = runtime / 60, minutes = runtime % 60
        return hours > 0 ? "\(hours)h \(minutes)m" : "\(minutes)m"
    }

    /// A tile's colour when there is no poster, the same for a title every time.
    var fallbackHue: Double {
        Double(itemId.unicodeScalars.reduce(0) { ($0 &* 31 &+ Int($1.value)) & 0xFFFF } % 360) / 360
    }
}

/// One poster, with its score in the corner and its name over a shade at the foot.
private struct PosterTile: View {
    let title: TonightTitle
    let image: UIImage?
    let badge: String?
    let caption: String?

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            backdrop
            LinearGradient(colors: [.clear, .black.opacity(0.85)], startPoint: .center, endPoint: .bottom)
            VStack(alignment: .leading, spacing: 1) {
                Text(title.title)
                    .font(.system(size: 11, weight: .bold))
                    .lineLimit(2)
                    .minimumScaleFactor(0.8)
                if let caption, !caption.isEmpty {
                    Text(caption).font(.system(size: 9)).foregroundStyle(Color.white.opacity(0.8)).lineLimit(1)
                }
            }
            .padding(7)
            .invalidatableContent()
        }
        .overlay(alignment: .topLeading) {
            if let badge {
                Text(badge)
                    .font(.system(size: 9, weight: .bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .padding(6)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([title.title, caption, badge.map { "rated \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }

    private var backdrop: some View { PosterBackdrop(title: title, image: image) }
}

/// The poster, or a colour of the title's own where there is none.
private struct PosterBackdrop: View {
    let title: TonightTitle
    let image: UIImage?

    var body: some View {
        if let image {
            Image(uiImage: image)
                .resizable()
                // Keeps its own colours on a tinted Home Screen.
                .widgetAccentedRenderingMode(.fullColor)
                .scaledToFill()
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
                .clipped()
        } else {
            LinearGradient(
                colors: [Color(hue: title.fallbackHue, saturation: 0.45, brightness: 0.45),
                         Color(hue: title.fallbackHue, saturation: 0.5, brightness: 0.14)],
                startPoint: .topLeading, endPoint: .bottomTrailing
            )
        }
    }
}

/// Words over the poster that `ShelfWidgetView` puts behind them.
private struct SmallShelf: View {
    let title: TonightTitle
    let total: Int
    let sort: ShelfSort

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let badge = title.badge(for: sort) {
                Text(badge)
                    .font(.system(size: 9, weight: .bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            }
            Spacer(minLength: 0)
            if let service = title.availableOn.first {
                Text("ON \(service.uppercased())")
                    .font(.system(size: 9, weight: .bold))
                    .kerning(0.7)
                    .foregroundStyle(Color.shelfPink)
                    .lineLimit(1)
            }
            Text(title.title)
                .font(.system(size: 17, weight: .heavy))
                .lineLimit(2)
                .minimumScaleFactor(0.75)
            if total > 1 {
                Text("+\(total - 1) more").font(.system(size: 10)).foregroundStyle(Color.shelfDim)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .invalidatableContent()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel([title.title, title.availableOn.first.map { "on \($0)" }].compactMap { $0 }.joined(separator: ", "))
    }
}

private struct ShelfNotice: View {
    let headline: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Image(systemName: "rectangle.stack.fill")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(Color.shelfPink)
            Spacer(minLength: 6)
            Text(headline).font(.system(size: 17, weight: .bold)).lineLimit(1).minimumScaleFactor(0.8)
            Text(detail).font(.system(size: 13)).foregroundStyle(Color.shelfDim).lineLimit(3)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }
}
