//
//  WidgetSync.swift
//  WhatsOn
//
// Keeps the Home Screen widget's snapshot current. The widget cannot reach the
// server itself (see WatchlistWidgetData.swift), so the app refreshes the
// snapshot whenever it has a reason to: on launch, when it comes back to the
// foreground, and shortly after the watchlist changes.
//

import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

enum WidgetSync {
    /// The titles the widget shows, from a catalog response.
    static func titles(from items: [CatalogItem]) -> [WidgetTitle] {
        items
            .filter { !($0.availableOn ?? []).isEmpty }
            .prefix(WidgetShared.maxTitles)
            .map {
                WidgetTitle(
                    id: $0.id, title: $0.title, year: $0.year, mediaType: $0.mediaType,
                    posterUrl: $0.posterUrl, services: $0.availableOn ?? []
                )
            }
    }

    /// Fetch "watchlist, streaming on my services" and hand it to the widget.
    /// A failed request leaves the last snapshot in place: an old list is more
    /// use on a Home Screen than an empty one.
    @MainActor
    static func refresh(token: String) async {
        guard !token.isEmpty else { return }
        do {
            let response: CatalogResponse = try await APIService.shared.get(
                "/movies",
                params: [
                    "watchlistOnly": "true",
                    "streamingOnly": "true",
                    "sortBy": "recently_added",
                    "limit": String(WidgetShared.maxTitles * 2),
                ],
                token: token
            )
            store(WatchlistWidgetSnapshot(signedIn: true, updatedAt: Date(), titles: titles(from: response.catalog)))
        } catch {
            // Kept quiet on purpose: this runs in the background and the
            // widget already says when its list was last updated.
        }
    }

    /// After sign-out the widget must not keep showing the last account's list.
    static func clear() {
        store(.signedOut)
    }

    private static func store(_ snapshot: WatchlistWidgetSnapshot) {
        WidgetShared.save(snapshot)
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadTimelines(ofKind: WidgetShared.watchlistKind)
        #endif
    }
}
