//
//  ShelfShared.swift
//  WhatsOn
//
// The Poster Shelf widget's settings and the order it puts titles in. Compiled
// into the app and the widget both, so the unit tests can reach it; nothing
// here may lean on the rest of the app.
//

import Foundation

enum ShelfWidgetKind {
    static let shelf = "PosterShelfWidget"
}

/// "Sort by" in the widget's settings.
enum ShelfSort: String, Codable, CaseIterable {
    case dailyShuffle, highestRated, critics, recentlyAdded, shortest, newest, popular, alphabetical

    /// The `/movies` sort that puts the right titles in the first hundred.
    var serverSort: String {
        switch self {
        case .dailyShuffle, .recentlyAdded: return "recently_added"
        case .highestRated: return "imdb"
        case .critics: return "rotten_tomatoes"
        case .shortest: return "runtime"
        case .newest: return "release_date"
        case .popular: return "popularity"
        case .alphabetical: return "title"
        }
    }

    /// Shown on the widget, so the reader can tell two shelves apart.
    var label: String {
        switch self {
        case .dailyShuffle: return "Today's mix"
        case .highestRated: return "Highest rated"
        case .critics: return "Critics' picks"
        case .recentlyAdded: return "Recently added"
        case .shortest: return "Shortest first"
        case .newest: return "Newest"
        case .popular: return "Popular now"
        case .alphabetical: return "A–Z"
        }
    }
}

/// "Type" in the widget's settings.
enum ShelfKind: String, Codable, CaseIterable {
    case all, movies, series

    var mediaType: String? {
        switch self {
        case .all: return nil
        case .movies: return "movie"
        case .series: return "tv"
        }
    }
}

/// "Length" in the widget's settings, in minutes.
enum ShelfLength: String, Codable, CaseIterable {
    case any, under90, under120, epic

    var minimum: Int? { self == .epic ? 150 : nil }

    var maximum: Int? {
        switch self {
        case .under90: return 89
        case .under120: return 120
        case .any, .epic: return nil
        }
    }

    func allows(_ runtime: Int?) -> Bool {
        guard minimum != nil || maximum != nil else { return true }
        // The catalog's rule: a title whose length is unknown is left out.
        guard let runtime, runtime > 0 else { return false }
        if let minimum, runtime < minimum { return false }
        if let maximum, runtime > maximum { return false }
        return true
    }
}

struct ShelfOptions: Codable, Hashable {
    var forYou = false
    var sort: ShelfSort = .dailyShuffle
    var kind: ShelfKind = .all
    var length: ShelfLength = .any
    /// Released in this year or later; nil for any year.
    var yearFrom: Int?

    /// One saved list per combination, so two shelves never share a cache.
    var cacheKey: String {
        "shelf_\(forYou ? "forYou" : "watchlist")_\(sort.rawValue)_\(kind.rawValue)_\(length.rawValue)_\(yearFrom.map(String.init) ?? "any")"
    }

    /// The label on the widget: the sort, and the year when there is one.
    var label: String {
        yearFrom.map { "\(sort.label) · \($0)+" } ?? sort.label
    }

    func allows(year title: TonightTitle) -> Bool {
        guard let yearFrom else { return true }
        // As the server reads it: a title with no known year is left out.
        guard let year = title.year ?? title.releaseDate.flatMap({ Int($0.prefix(4)) }) else { return false }
        return year >= yearFrom
    }
}

extension TonightTitle {
    /// IMDb out of ten where there is one, otherwise TMDB's.
    var crowdScore: Double? { imdbScore ?? tmdbScore }

    /// The score on the poster: what the shelf is sorted by, where it can be.
    func badge(for sort: ShelfSort) -> String? {
        if sort == .critics, let criticsScore { return "\(criticsScore)%" }
        return crowdScore.map { String(format: "%.1f", $0) }
    }
}

enum Shelf {
    /// The titles the shelf shows, in order.
    ///
    /// The server has already filtered and sorted the watchlist; this does it
    /// again so the For You list, which the server ranks its own way, follows
    /// the same settings. Ties keep the order they came in.
    static func arrange(_ titles: [TonightTitle], _ options: ShelfOptions, day: Int) -> [TonightTitle] {
        let kept = titles.filter { title in
            (options.kind.mediaType.map { $0 == title.mediaType } ?? true)
                && options.length.allows(title.runtime)
                && options.allows(year: title)
        }
        func ordered(_ before: (TonightTitle, TonightTitle) -> Bool?) -> [TonightTitle] {
            kept.enumerated().sorted { a, b in
                before(a.element, b.element) ?? (a.offset < b.offset)
            }.map(\.element)
        }
        /// Higher first; a title without the value goes last.
        func descending<T: Comparable>(_ value: (TonightTitle) -> T?) -> [TonightTitle] {
            ordered { a, b in
                switch (value(a), value(b)) {
                case let (x?, y?): return x == y ? nil : x > y
                case (.some, .none): return true
                case (.none, .some): return false
                case (.none, .none): return nil
                }
            }
        }

        switch options.sort {
        case .dailyShuffle:
            // A different title leads each day, the rest following in turn.
            guard !kept.isEmpty else { return [] }
            let start = abs(day) % kept.count
            return Array(kept[start...] + kept[..<start])
        case .highestRated:
            return descending { $0.crowdScore }
        case .critics:
            return descending { $0.criticsScore }
        case .shortest:
            return descending { title -> Int? in
                guard let runtime = title.runtime, runtime > 0 else { return nil }
                return -runtime
            }
        case .newest:
            return descending { title -> String? in title.releaseDate ?? title.year.map { String($0) } }
        case .alphabetical:
            return ordered { a, b in
                let order = a.title.localizedCaseInsensitiveCompare(b.title)
                return order == .orderedSame ? nil : order == .orderedAscending
            }
        case .recentlyAdded, .popular:
            // Only the server knows these; its order stands.
            return kept
        }
    }
}
