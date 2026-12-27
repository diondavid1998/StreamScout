//
//  WhatsOnWidget.swift
//  WhatsOnWidget
//
// "On your services": watchlist titles you can stream right now, read from the
// snapshot the app keeps in the shared App Group.
//

import SwiftUI
import UIKit
import WidgetKit

// MARK: - Timeline

struct WatchlistEntry: TimelineEntry {
    let date: Date
    let snapshot: WatchlistWidgetSnapshot?
    /// Poster thumbnails by title id, fetched ahead of time: a widget view
    /// cannot load images itself.
    let posters: [String: Data]

    static let placeholder = WatchlistEntry(
        date: Date(),
        snapshot: WatchlistWidgetSnapshot(signedIn: true, updatedAt: Date(), titles: [
            WidgetTitle(id: "p1", title: "Dune: Part Two", year: 2024, mediaType: "movie", posterUrl: nil, services: ["Max"]),
            WidgetTitle(id: "p2", title: "Severance", year: 2022, mediaType: "tv", posterUrl: nil, services: ["Apple TV+"]),
            WidgetTitle(id: "p3", title: "Past Lives", year: 2023, mediaType: "movie", posterUrl: nil, services: ["Netflix"]),
        ]),
        posters: [:]
    )
}

struct WatchlistProvider: TimelineProvider {
    func placeholder(in context: Context) -> WatchlistEntry { .placeholder }

    func getSnapshot(in context: Context, completion: @escaping (WatchlistEntry) -> Void) {
        if context.isPreview && WidgetShared.load() == nil {
            completion(.placeholder)
            return
        }
        Task { completion(await makeEntry(posterLimit: 3)) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchlistEntry>) -> Void) {
        Task {
            let entry = await makeEntry(posterLimit: WidgetShared.maxTitles)
            // The app reloads the widget whenever the list changes; this is
            // only a fallback so a stale snapshot is re-read now and then.
            let next = Calendar.current.date(byAdding: .hour, value: 2, to: Date()) ?? Date().addingTimeInterval(7200)
            completion(Timeline(entries: [entry], policy: .after(next)))
        }
    }

    private func makeEntry(posterLimit: Int) async -> WatchlistEntry {
        let snapshot = WidgetShared.load()
        var posters: [String: Data] = [:]
        for title in (snapshot?.titles ?? []).prefix(posterLimit) {
            guard let url = title.thumbnailUrl else { continue }
            if let (data, _) = try? await URLSession.shared.data(from: url), UIImage(data: data) != nil {
                posters[title.id] = data
            }
        }
        return WatchlistEntry(date: Date(), snapshot: snapshot, posters: posters)
    }
}

// MARK: - Colours (the redesign's palette)

private enum Palette {
    static let canvas = Color(red: 0x09 / 255, green: 0x09 / 255, blue: 0x0E / 255)
    static let elevated = Color(red: 0x1F / 255, green: 0x1D / 255, blue: 0x29 / 255)
    static let accent = Color(red: 0xE8 / 255, green: 0x3D / 255, blue: 0x66 / 255)
    static let teal = Color(red: 0x33 / 255, green: 0xB3 / 255, blue: 0xA8 / 255)
    static let text = Color(red: 0xF7 / 255, green: 0xF5 / 255, blue: 0xFA / 255)
    static let muted = Color(red: 0x9E / 255, green: 0x96 / 255, blue: 0xAB / 255)
}

// MARK: - Views

struct WatchlistWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: WatchlistEntry

    private var titles: [WidgetTitle] { entry.snapshot?.titles ?? [] }

    var body: some View {
        Group {
            if entry.snapshot == nil {
                message("Open WhatsOn once to fill this in.")
            } else if entry.snapshot?.signedIn == false {
                message("Sign in to WhatsOn to see your watchlist.")
            } else if titles.isEmpty {
                message("Nothing on your watchlist is streaming on your services right now.")
            } else {
                switch family {
                case .systemSmall: small
                case .systemLarge: large
                case .accessoryRectangular: rectangular
                case .accessoryInline: inline
                default: medium
                }
            }
        }
        .containerBackground(for: .widget) { Palette.canvas }
    }

    // MARK: Families

    private var small: some View {
        let title = titles[0]
        return VStack(alignment: .leading, spacing: 6) {
            header
            HStack(alignment: .top, spacing: 8) {
                poster(title, width: 44, height: 66)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title.title)
                        .font(.caption.weight(.bold))
                        .foregroundStyle(Palette.text)
                        .lineLimit(3)
                    serviceLine(title)
                }
            }
            Spacer(minLength: 0)
            if titles.count > 1 {
                Text("+\(titles.count - 1) more")
                    .font(.caption2)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private var medium: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            HStack(alignment: .top, spacing: 10) {
                ForEach(titles.prefix(3)) { title in
                    VStack(alignment: .leading, spacing: 3) {
                        poster(title, width: 58, height: 84)
                        Text(title.title)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Palette.text)
                            .lineLimit(1)
                        serviceLine(title)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private var large: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            ForEach(titles.prefix(WidgetShared.maxTitles)) { title in
                HStack(spacing: 10) {
                    poster(title, width: 34, height: 50)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Palette.text)
                            .lineLimit(1)
                        Text([title.year.map(String.init), title.mediaType == "tv" ? "Series" : "Film"]
                            .compactMap { $0 }.joined(separator: " · "))
                            .font(.caption2)
                            .foregroundStyle(Palette.muted)
                    }
                    Spacer(minLength: 4)
                    serviceLine(title)
                }
            }
            Spacer(minLength: 0)
            if let updated = entry.snapshot?.updatedAt {
                Text("Updated \(updated, style: .relative) ago")
                    .font(.caption2)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private var rectangular: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text("\(titles.count) on your services")
                .font(.caption2.weight(.semibold))
            Text(titles[0].title)
                .font(.headline)
                .lineLimit(1)
            if let service = titles[0].services.first {
                Text(service).font(.caption2)
            }
        }
    }

    private var inline: some View {
        Text("\(titles[0].title) · \(titles[0].services.first ?? "streaming")")
    }

    // MARK: Pieces

    private var header: some View {
        HStack(spacing: 4) {
            Text("ON YOUR SERVICES")
                .font(.system(size: 10, weight: .bold))
                .tracking(0.6)
                .foregroundStyle(Palette.accent)
            Spacer(minLength: 0)
        }
    }

    private func serviceLine(_ title: WidgetTitle) -> some View {
        Text(title.services.first ?? "")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(Palette.teal)
            .lineLimit(1)
    }

    @ViewBuilder
    private func poster(_ title: WidgetTitle, width: CGFloat, height: CGFloat) -> some View {
        Group {
            if let data = entry.posters[title.id], let image = UIImage(data: data) {
                Image(uiImage: image).resizable().scaledToFill()
            } else {
                Palette.elevated.overlay(
                    Image(systemName: title.mediaType == "tv" ? "tv" : "film")
                        .font(.caption)
                        .foregroundStyle(Palette.muted)
                )
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
    }

    private func message(_ text: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if family != .accessoryInline && family != .accessoryRectangular { header }
            Text(text)
                .font(.caption)
                .foregroundStyle(family == .accessoryRectangular || family == .accessoryInline ? Color.primary : Palette.text)
            Spacer(minLength: 0)
        }
    }
}

// MARK: - Widget

struct WatchlistStreamingWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WidgetShared.watchlistKind, provider: WatchlistProvider()) { entry in
            WatchlistWidgetView(entry: entry)
        }
        .configurationDisplayName("On your services")
        .description("Titles from your watchlist that you can stream right now.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryInline])
    }
}

@main
struct WhatsOnWidgetBundle: WidgetBundle {
    var body: some Widget {
        WatchlistStreamingWidget()
    }
}
