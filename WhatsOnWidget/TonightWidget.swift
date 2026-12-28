//
//  TonightWidget.swift
//  WhatsOnWidget
//
// "What should I watch tonight", answered on the Home Screen.
//

import SwiftUI
import UIKit
import WidgetKit

@main
struct WhatsOnWidgets: WidgetBundle {
    var body: some Widget {
        TonightWidget()
        ShelfWidget()
    }
}

struct TonightWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(
            kind: TonightWidgetKind.tonight, intent: TonightConfiguration.self, provider: TonightProvider()
        ) { entry in
            TonightWidgetView(entry: entry)
        }
        .configurationDisplayName("Watch Tonight")
        .description("What on your watchlist is streaming now, one pick at a time.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}

// MARK: - Timeline

struct TonightEntry: TimelineEntry {
    enum Content {
        case pick(TonightTitle, next: [TonightTitle])
        case signedOut
        case noPicks
        case offline
    }

    let date: Date
    let source: TonightSource
    let content: Content
    /// Titles still to choose from, the one on show included.
    var remaining = 0
    /// The large widget's list: which page is showing, out of how many.
    var page = 0
    var pageCount = 1
    /// Drawn from the last list because the server could not be reached.
    var isStale = false

    static let sample = TonightEntry(
        date: .now,
        source: .watchlist,
        content: .pick(
            TonightTitle(itemId: "movie-289", title: "Casablanca", year: 1943, mediaType: "movie", runtime: 102,
                         availableOn: ["your services"]),
            next: [
                TonightTitle(itemId: "movie-949", title: "Heat", year: 1995, mediaType: "movie", runtime: 170),
                TonightTitle(itemId: "tv-1438", title: "The Wire", year: 2002, mediaType: "tv", runtime: 59),
                TonightTitle(itemId: "movie-843", title: "In the Mood for Love", year: 2000, mediaType: "movie", runtime: 99),
                TonightTitle(itemId: "movie-496243", title: "Parasite", year: 2019, mediaType: "movie", runtime: 132),
            ]
        ),
        remaining: 22,
        page: 0,
        pageCount: 6
    )
}

struct TonightProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> TonightEntry { .sample }

    func snapshot(for configuration: TonightConfiguration, in context: Context) async -> TonightEntry {
        if context.isPreview { return .sample }
        return await load(configuration.source, family: context.family)
    }

    func timeline(for configuration: TonightConfiguration, in context: Context) async -> Timeline<TonightEntry> {
        let entry = await load(configuration.source, family: context.family)
        return Timeline(entries: [entry], policy: .after(nextRefresh(after: entry)))
    }

    /// Midnight brings a new pick; six hours is often enough before that, since
    /// the app asks for a redraw itself whenever it is put away.
    private func nextRefresh(after entry: TonightEntry) -> Date {
        if case .offline = entry.content { return entry.date.addingTimeInterval(10 * 60) }
        // The last list is showing, so try for a fresh one soon.
        if entry.isStale { return entry.date.addingTimeInterval(10 * 60) }
        let midnight = Calendar.current.nextDate(
            after: entry.date, matching: DateComponents(hour: 0, minute: 1), matchingPolicy: .nextTime
        ) ?? .distantFuture
        return min(midnight, entry.date.addingTimeInterval(6 * 60 * 60))
    }

    private func load(_ source: TonightSource, family: WidgetFamily) async -> TonightEntry {
        let now = Date.now
        var failed = false
        do {
            guard let token = try AppSession.token() else { throw TonightError.signedOut }
            let justTapped = TonightMemory.load(source).tappedAt.map { abs(now.timeIntervalSince($0)) < 10 } ?? false
            if !justTapped { try await Tonight.refresh(source, token: token) }
        } catch TonightError.signedOut {
            // The list belongs to whoever was signed in.
            TonightMemory.clear()
            return TonightEntry(date: now, source: source, content: .signedOut)
        } catch {
            failed = true
        }

        let state = TonightMemory.load(source)
        // With no connection, the last list is still a good answer.
        guard let current = state.current else {
            return TonightEntry(date: now, source: source, content: failed ? .offline : .noPicks)
        }
        let perPage = TonightWidgetKind.listPageSize
        // Only the large size has room for the list; it never repeats the pick.
        let next = family == .systemLarge ? state.rows(perPage: perPage) : []
        return TonightEntry(
            date: now, source: source, content: .pick(current, next: next),
            remaining: state.remaining,
            page: state.page(perPage: perPage),
            pageCount: state.pageCount(perPage: perPage),
            isStale: failed
        )
    }
}
