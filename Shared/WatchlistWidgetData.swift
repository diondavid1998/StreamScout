//
//  WatchlistWidgetData.swift
//  Shared by the WhatsOn app and the WhatsOnWidget extension.
//
// The widget cannot sign in or call the server: it has no token, and asking
// for one would mean sharing the Keychain item too. So the app writes a small
// snapshot of what the widget shows — watchlist titles streaming on the
// reader's services right now — into the App Group both targets belong to,
// and the widget reads it from there.
//

import Foundation

/// One title as the widget shows it.
struct WidgetTitle: Codable, Identifiable, Equatable {
    let id: String
    let title: String
    let year: Int?
    let mediaType: String?
    let posterUrl: String?
    /// The reader's services it is on, by display name ("Netflix").
    let services: [String]

    /// A smaller poster than the app's, to stay well inside a widget's memory.
    var thumbnailUrl: URL? {
        guard let posterUrl else { return nil }
        return URL(string: posterUrl.replacingOccurrences(of: "/w500/", with: "/w185/"))
    }
}

/// Everything the widget needs, as of `updatedAt`.
struct WatchlistWidgetSnapshot: Codable, Equatable {
    var signedIn: Bool
    var updatedAt: Date
    var titles: [WidgetTitle]

    static let signedOut = WatchlistWidgetSnapshot(signedIn: false, updatedAt: Date(), titles: [])
}

enum WidgetShared {
    /// Must match the App Group in both targets' entitlements.
    static let appGroup = "group.com.diondavid.streamscout"
    /// The widget's kind, used to ask WidgetKit to reload it.
    static let watchlistKind = "WatchlistStreamingNow"
    /// How many titles are kept: the large widget's list, and no more.
    static let maxTitles = 6

    private static let snapshotKey = "watchlistStreamingNow.v1"

    /// The shared container, or standard defaults when the App Group is not
    /// available (an unsigned build, such as CI), so nothing crashes.
    private static var store: UserDefaults {
        UserDefaults(suiteName: appGroup) ?? .standard
    }

    static func save(_ snapshot: WatchlistWidgetSnapshot) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(snapshot) else { return }
        store.set(data, forKey: snapshotKey)
    }

    static func load() -> WatchlistWidgetSnapshot? {
        guard let data = store.data(forKey: snapshotKey) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(WatchlistWidgetSnapshot.self, from: data)
    }
}
