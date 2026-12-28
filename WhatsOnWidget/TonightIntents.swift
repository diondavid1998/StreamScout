//
//  TonightIntents.swift
//  WhatsOnWidget
//
// The widget's one setting and its two buttons. WidgetKit redraws the widget
// after each button.
//

import AppIntents
import Foundation
import WidgetKit

/// Which list the widget draws from.
enum TonightSource: String, AppEnum {
    case watchlist, forYou

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "List"
    static let caseDisplayRepresentations: [TonightSource: DisplayRepresentation] = [
        .watchlist: "My watchlist, streaming now",
        .forYou: "Picks for me",
    ]
}

struct TonightConfiguration: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Watch Tonight"

    @Parameter(title: "Show", default: .watchlist)
    var source: TonightSource
}

struct AnotherPickIntent: AppIntent {
    static let title: LocalizedStringResource = "Pick another"
    static let isDiscoverable = false

    @Parameter(title: "List")
    var source: TonightSource

    init() {}
    init(source: TonightSource) { self.source = source }

    func perform() async throws -> some IntentResult {
        var state = TonightMemory.load(source)
        let moved = state.advance()
        // Left unset when the list ran out, so the redraw fetches a new one.
        state.tappedAt = moved ? Date.now : nil
        TonightMemory.save(state, source)
        return .result()
    }
}

/// The ‹ › arrows over the large widget's list.
struct TurnListPageIntent: AppIntent {
    static let title: LocalizedStringResource = "Turn the list's page"
    static let isDiscoverable = false

    @Parameter(title: "List")
    var source: TonightSource

    @Parameter(title: "Direction")
    var delta: Int

    init() {}
    init(source: TonightSource, delta: Int) {
        self.source = source
        self.delta = delta
    }

    func perform() async throws -> some IntentResult {
        var state = TonightMemory.load(source)
        state.turnPage(delta, perPage: TonightWidgetKind.listPageSize)
        // A redraw, not a new list from the server.
        state.tappedAt = Date.now
        TonightMemory.save(state, source)
        return .result()
    }
}

struct MarkWatchedIntent: AppIntent {
    static let title: LocalizedStringResource = "Mark as watched"
    static let isDiscoverable = false

    @Parameter(title: "Title")
    var itemId: String

    @Parameter(title: "List")
    var source: TonightSource

    init() {}
    init(itemId: String, source: TonightSource) {
        self.itemId = itemId
        self.source = source
    }

    func perform() async throws -> some IntentResult {
        // The title leaves the widget only once the server has it. If that
        // fails it stays where it is, still unwatched.
        guard let title = TonightMemory.load(source).titles.first(where: { $0.itemId == itemId }),
              let token = try? AppSession.token(),
              (try? await TonightAPI.markWatched(title, token: token)) != nil else { return .result() }
        var state = TonightMemory.load(source)
        let more = state.remove(itemId)
        state.tappedAt = more ? Date.now : nil
        TonightMemory.save(state, source)
        return .result()
    }
}
