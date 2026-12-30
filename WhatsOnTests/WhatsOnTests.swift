//
//  WhatsOnTests.swift
//  WhatsOnTests
//
//  Created by Dion David on 4/7/26.
//

import XCTest
import SwiftUI
import UIKit
@testable import WhatsOn

@MainActor
final class WhatsOnTests: XCTestCase {
    private var defaults: UserDefaults!
    private let suiteName = "WhatsOnTests.ThemePrefs"

    override func setUpWithError() throws {
        defaults = UserDefaults(suiteName: suiteName)
        defaults.removePersistentDomain(forName: suiteName)
        ThemeManager.shared.applyTheme(AppTheme.defaultTheme)
    }

    override func tearDownWithError() throws {
        defaults.removePersistentDomain(forName: suiteName)
        ThemeManager.shared.applyTheme(AppTheme.defaultTheme)
        defaults = nil
    }

    func testThemeSelectionPersistsAndRestoresOnInit() throws {
        let app = AppState(userDefaults: defaults)
        XCTAssertEqual(app.selectedThemeId, AppTheme.defaultTheme.id)

        app.saveTheme(AppTheme.oceanTeal.id)
        XCTAssertEqual(defaults.string(forKey: "mk_theme_id"), AppTheme.oceanTeal.id)

        let restored = AppState(userDefaults: defaults)
        XCTAssertEqual(restored.selectedThemeId, AppTheme.oceanTeal.id)
        XCTAssertEqual(ThemeManager.shared.current.id, AppTheme.oceanTeal.id)
    }

    func testInvalidPersistedThemeFallsBackToDefaultTheme() throws {
        defaults.set("unknown_theme_id", forKey: "mk_theme_id")

        let app = AppState(userDefaults: defaults)
        XCTAssertEqual(app.selectedThemeId, AppTheme.defaultTheme.id)
        XCTAssertEqual(ThemeManager.shared.current.id, AppTheme.defaultTheme.id)
    }

    // MARK: Instant list toggles

    func testAToggleShowsAtOnceAndSendsWhatWasTapped() async {
        let app = AppState(userDefaults: defaults)
        let film = CatalogItem(id: "movie-1", title: "Heat", mediaType: "movie")
        var sent: [Bool] = []

        await app.toggle(.watched, for: film) { on in
            XCTAssertTrue(app.watchedIds.contains("movie-1"), "the tick should not wait for the server")
            sent.append(on)
        }

        XCTAssertEqual(sent, [true])
        XCTAssertTrue(app.watchedIds.contains("movie-1"))
    }

    func testAFailedToggleGoesBackAndSaysSo() async {
        let app = AppState(userDefaults: defaults)
        let show = CatalogItem(id: "tv-2", title: "Dark", mediaType: "tv")
        app.setWatchlisted("tv-2", on: true)

        await app.toggle(.watching, for: show) { _ in throw APIError.clientError(500, "Down") }

        XCTAssertFalse(app.currentlyWatchingIds.contains("tv-2"))
        XCTAssertTrue(app.watchlistIds.contains("tv-2"), "a failed start should leave it on the watchlist")
        XCTAssertNotNil(app.notice)
    }

    func testTappingTwiceEndsOnTheLastTap() async {
        let app = AppState(userDefaults: defaults)
        let film = CatalogItem(id: "movie-3", title: "Whiplash", mediaType: "movie")
        var sent: [Bool] = []

        await app.toggle(.watchlist, for: film) { on in
            sent.append(on)
            // The second tap lands while the first request is still out.
            if sent.count == 1 {
                await app.toggle(.watchlist, for: film) { _ in XCTFail("two requests at once") }
            }
        }

        XCTAssertEqual(sent, [true, false])
        XCTAssertFalse(app.watchlistIds.contains("movie-3"))
    }

    // MARK: Swipe

    func testAQuickFlickCommitsWithoutALongDrag() {
        let size = { (width: CGFloat) in CGSize(width: width, height: 0) }
        XCTAssertEqual(SwipeThrow.direction(moved: size(40), heading: size(300), past: 110), "right")
        XCTAssertEqual(SwipeThrow.direction(moved: size(-150), heading: size(-160), past: 110), "left")
        // Dragged out, then flicked back: a change of mind.
        XCTAssertNil(SwipeThrow.direction(moved: size(150), heading: size(-200), past: 110))
        XCTAssertNil(SwipeThrow.direction(moved: size(40), heading: size(60), past: 110))
        XCTAssertNil(SwipeThrow.direction(
            moved: CGSize(width: 30, height: 90), heading: CGSize(width: 140, height: 500), past: 110
        ))
    }

    func testAHardFlickLeavesFasterThanASlowPush() {
        XCTAssertLessThan(SwipeThrow.duration(from: 60, speed: 6000), SwipeThrow.duration(from: 60, speed: 200))
    }

    func testClientErrorDescriptionUsesServerMessage() {
        let error = APIError.clientError(400, "Validation failed")
        XCTAssertEqual(error.errorDescription, "Validation failed")
    }

    func testClientErrorDescriptionFallsBackToStatusCode() {
        let error = APIError.clientError(422, nil)
        XCTAssertEqual(error.errorDescription, "Request failed (422).")
    }

    // MARK: - Currently Watching

    func testAddingToCurrentlyWatchingRemovesTheShowFromTheWatchlist() throws {
        let app = AppState(userDefaults: defaults)
        app.setWatchlisted("tv-1399", on: true)
        XCTAssertTrue(app.watchlistIds.contains("tv-1399"))

        app.setCurrentlyWatching("tv-1399", on: true)

        // The server does the same thing; this mirrors it so the bookmark
        // control does not keep claiming the show is still saved for later.
        XCTAssertTrue(app.currentlyWatchingIds.contains("tv-1399"))
        XCTAssertFalse(app.watchlistIds.contains("tv-1399"))
    }

    func testRemovingFromCurrentlyWatchingLeavesTheWatchlistAlone() throws {
        let app = AppState(userDefaults: defaults)
        app.setWatchlisted("tv-42", on: true)
        app.setCurrentlyWatching("tv-1399", on: true)

        app.setCurrentlyWatching("tv-1399", on: false)

        XCTAssertFalse(app.currentlyWatchingIds.contains("tv-1399"))
        XCTAssertTrue(app.watchlistIds.contains("tv-42"))
    }

    func testCurrentlyWatchingSurvivesRelaunchAndIsClearedOnLogout() throws {
        let app = AppState(userDefaults: defaults)
        app.setCurrentlyWatching("tv-1399", on: true)

        let restored = AppState(userDefaults: defaults)
        XCTAssertEqual(restored.currentlyWatchingIds, ["tv-1399"])

        restored.logout()
        XCTAssertTrue(restored.currentlyWatchingIds.isEmpty)
        XCTAssertNil(defaults.stringArray(forKey: "mk_currently_watching_ids"))
    }

    // MARK: - Watch Tonight widget

    private func tonight(_ ids: String..., day: Int = 0) -> TonightState {
        var state = TonightState(day: day)
        state.receive(ids.map { TonightTitle(itemId: $0, title: $0) })
        return state
    }

    func testAWidgetLinkCarriesThePickToTheApp() throws {
        let title = TonightTitle(
            itemId: "movie-550", title: "Me & You + 100%?", year: 2005, mediaType: "movie",
            posterUrl: "https://image.tmdb.org/t/p/w500/a.jpg", runtime: 91, availableOn: ["Netflix", "Disney+"]
        )
        XCTAssertEqual(TonightTitle(deepLink: try XCTUnwrap(title.deepLink)), title)
        XCTAssertNil(TonightTitle(deepLink: try XCTUnwrap(URL(string: "whatson://title?id=movie-1"))))
        XCTAssertNil(TonightTitle(deepLink: try XCTUnwrap(URL(string: "https://title?id=movie-1&name=A"))))
    }

    /// The watchlist comes from `/movies`, which names the id differently.
    /// The year has to read as text as well as a number.
    func testTheWidgetReadsTitlesFromBothRoutes() throws {
        let titles = try JSONDecoder().decode([TonightTitle].self, from: Data(#"""
        [{"id":"movie-550","title":"Fight Club","year":"1999","mediaType":"movie","availableOn":["Hulu"],"posterUrl":null},
         {"itemId":"tv-1399","title":"Game of Thrones","year":2011,"why":["On your watchlist"]}]
        """#.utf8))
        XCTAssertEqual(titles.map(\.itemId), ["movie-550", "tv-1399"])
        XCTAssertEqual(titles.map(\.year), [1999, 2011])
        XCTAssertEqual(titles[0].availableOn, ["Hulu"])
    }

    func testTheWidgetStartsEachDayOnAnotherTitle() {
        var state = tonight("a", "b", "c", day: 1)
        XCTAssertEqual(state.current?.itemId, "b")
        state.begin(day: 2)
        XCTAssertEqual(state.current?.itemId, "c")
    }

    func testPickingAnotherGoesRoundTheListOnceThenAsksForMore() {
        var state = tonight("a", "b", "c", day: 1)
        XCTAssertTrue(state.advance())
        XCTAssertEqual(state.current?.itemId, "c")
        XCTAssertTrue(state.advance())
        XCTAssertEqual(state.current?.itemId, "a")
        XCTAssertFalse(state.advance())
        XCTAssertEqual(state.passed, ["b", "c", "a"])
    }

    func testARefreshKeepsThePickOnShowWhileItIsStillInTheList() {
        var state = tonight("a", "b", "c", day: 1)
        state.receive(["c", "b"].map { TonightTitle(itemId: $0, title: $0) })
        XCTAssertEqual(state.current?.itemId, "b")
        state.receive([TonightTitle(itemId: "d", title: "d")])
        XCTAssertEqual(state.current?.itemId, "d")
    }

    func testAWatchedTitleLeavesTheWidget() {
        var state = tonight("a", "b")
        XCTAssertTrue(state.remove("a"))
        XCTAssertEqual(state.current?.itemId, "b")
        XCTAssertFalse(state.remove("b"))
        XCTAssertNil(state.current)
    }

    func testTheListUnderThePickNeverRepeatsIt() {
        let state = tonight("a", "b", "c", "d", "e", day: 1)
        XCTAssertEqual(state.current?.itemId, "b")
        XCTAssertEqual(state.rows(perPage: 4).map(\.itemId), ["c", "d", "e", "a"])
        XCTAssertEqual(state.remaining, 5, "the pick on show counts as one left")
    }

    func testTheListPagesStopAtEitherEnd() {
        var state = tonight("a", "b", "c", "d", "e", "f", "g", "h", "i", "j", day: 0)
        // Nine titles after the pick, four a page: three pages.
        XCTAssertEqual(state.pageCount(perPage: 4), 3)
        state.turnPage(-1, perPage: 4)
        XCTAssertEqual(state.page(perPage: 4), 0)
        state.turnPage(1, perPage: 4)
        state.turnPage(1, perPage: 4)
        state.turnPage(1, perPage: 4)
        XCTAssertEqual(state.page(perPage: 4), 2)
        XCTAssertEqual(state.rows(perPage: 4).map(\.itemId), ["j"])
    }

    func testANewPickStartsTheListFromTheTop() {
        var state = tonight("a", "b", "c", "d", "e", "f", day: 0)
        state.turnPage(1, perPage: 2)
        XCTAssertEqual(state.page(perPage: 2), 1)
        XCTAssertTrue(state.advance())
        XCTAssertEqual(state.page(perPage: 2), 0)
    }

    func testAPageLeftPastTheEndAfterTheListShrinksIsPulledBack() {
        var state = tonight("a", "b", "c", "d", "e", day: 0)
        state.turnPage(1, perPage: 2)
        state.turnPage(1, perPage: 2)
        XCTAssertEqual(state.page(perPage: 2), 1)
        _ = state.remove("d")
        _ = state.remove("e")
        // Two titles after the pick now: one page, and the saved page is clamped.
        XCTAssertEqual(state.page(perPage: 2), 0)
        XCTAssertEqual(state.rows(perPage: 2).map(\.itemId), ["b", "c"])
    }

    func testAStateSavedBeforePagesExistedStillReadsBack() throws {
        let old = #"{"day":3,"titles":[{"itemId":"a","title":"A"}],"currentId":"a","passed":[]}"#
        let state = try JSONDecoder().decode(TonightState.self, from: Data(old.utf8))
        XCTAssertEqual(state.current?.itemId, "a")
        XCTAssertEqual(state.page(perPage: 4), 0)
    }

    // MARK: - Poster Shelf widget

    private func shelfTitle(_ id: String, _ name: String, type: String = "movie", runtime: Int? = nil,
                            imdb: Double? = nil, tmdb: Double? = nil, critics: Int? = nil,
                            released: String? = nil) -> TonightTitle {
        TonightTitle(itemId: id, title: name, mediaType: type, runtime: runtime,
                     imdbScore: imdb, tmdbScore: tmdb, criticsScore: critics, releaseDate: released)
    }

    func testTheShelfReadsScoresFromTheServer() throws {
        let titles = try JSONDecoder().decode([TonightTitle].self, from: Data(#"""
        [{"id":"movie-1","title":"A","ratings":{"imdb":"8.5/10","rottenTomatoes":"94%","tmdb":7.9},"releaseDate":"2019-05-30","runtime":132},
         {"id":"movie-2","title":"B","ratings":{"imdb":null,"rottenTomatoes":null,"tmdb":0}}]
        """#.utf8))
        XCTAssertEqual(titles[0].imdbScore, 8.5)
        XCTAssertEqual(titles[0].criticsScore, 94)
        XCTAssertEqual(titles[0].tmdbScore, 7.9)
        XCTAssertEqual(titles[0].releaseDate, "2019-05-30")
        XCTAssertNil(titles[1].crowdScore, "a zero is no score")
        // What the widget saves reads back the same.
        let saved = try JSONDecoder().decode([TonightTitle].self, from: JSONEncoder().encode(titles))
        XCTAssertEqual(saved, titles)
    }

    func testTheShelfSortsWithMissingValuesLast() {
        let titles = [
            shelfTitle("a", "Alpha", runtime: 150, imdb: 7.0, critics: 60),
            shelfTitle("b", "bravo", runtime: nil, imdb: nil, tmdb: 8.0),
            shelfTitle("c", "Charlie", runtime: 95, imdb: 9.0, critics: 90),
            shelfTitle("d", "Delta", runtime: 120),
        ]
        func order(_ sort: ShelfSort) -> [String] {
            Shelf.arrange(titles, ShelfOptions(sort: sort), day: 0).map(\.itemId)
        }
        XCTAssertEqual(order(.highestRated), ["c", "b", "a", "d"], "IMDb, else TMDB, unscored last")
        XCTAssertEqual(order(.critics), ["c", "a", "b", "d"])
        XCTAssertEqual(order(.shortest), ["c", "d", "a", "b"])
        XCTAssertEqual(order(.alphabetical), ["a", "b", "c", "d"], "case does not matter")
        XCTAssertEqual(order(.popular), ["a", "b", "c", "d"], "the server's order stands")
    }

    func testTheDailyShuffleStartsSomewhereNewEachDay() {
        let titles = ["a", "b", "c"].map { shelfTitle($0, $0) }
        XCTAssertEqual(Shelf.arrange(titles, ShelfOptions(), day: 1).map(\.itemId), ["b", "c", "a"])
        XCTAssertEqual(Shelf.arrange(titles, ShelfOptions(), day: 2).map(\.itemId), ["c", "a", "b"])
        XCTAssertEqual(Shelf.arrange([], ShelfOptions(), day: 2), [])
    }

    func testTheShelfFiltersByTypeAndLength() {
        let titles = [
            shelfTitle("short", "Short", runtime: 85),
            shelfTitle("feature", "Feature", runtime: 118),
            shelfTitle("epic", "Epic", runtime: 170),
            shelfTitle("unknown", "Unknown"),
            shelfTitle("series", "Series", type: "tv", runtime: 50),
        ]
        func ids(_ kind: ShelfKind = .all, _ length: ShelfLength = .any) -> [String] {
            Shelf.arrange(titles, ShelfOptions(sort: .popular, kind: kind, length: length), day: 0).map(\.itemId)
        }
        XCTAssertEqual(ids(), ["short", "feature", "epic", "unknown", "series"])
        XCTAssertEqual(ids(.movies), ["short", "feature", "epic", "unknown"])
        XCTAssertEqual(ids(.series), ["series"])
        XCTAssertEqual(ids(.all, .under90), ["short", "series"], "an unknown length is left out")
        XCTAssertEqual(ids(.movies, .under120), ["short", "feature"])
        XCTAssertEqual(ids(.all, .epic), ["epic"])
    }

    func testReleasedFromKeepsThatYearAndEverythingAfter() {
        var titles = [
            shelfTitle("old", "Old", released: "2009-03-01"),
            shelfTitle("edge", "Edge", released: "2015-12-31"),
            shelfTitle("new", "New"),
            shelfTitle("unknown", "Unknown"),
        ]
        titles[2].year = 2023
        let options = ShelfOptions(sort: .popular, yearFrom: 2015)
        XCTAssertEqual(Shelf.arrange(titles, options, day: 0).map(\.itemId), ["edge", "new"],
                       "the year itself counts; an unknown year is left out")
        XCTAssertEqual(Shelf.arrange(titles, ShelfOptions(sort: .popular), day: 0).count, 4)
        XCTAssertEqual(options.label, "Popular now · 2015+")
        XCTAssertNotEqual(options.cacheKey, ShelfOptions(sort: .popular).cacheKey)
    }

    func testEachShelfSettingHasItsOwnSavedList() {
        let keys = Set(ShelfSort.allCases.map { ShelfOptions(sort: $0).cacheKey })
        XCTAssertEqual(keys.count, ShelfSort.allCases.count)
        XCTAssertNotEqual(ShelfOptions(forYou: true).cacheKey, ShelfOptions().cacheKey)
        XCTAssertEqual(TonightTitle(itemId: "m", title: "M", imdbScore: 8.04).badge(for: .highestRated), "8.0")
        XCTAssertEqual(TonightTitle(itemId: "m", title: "M", imdbScore: 8, criticsScore: 91).badge(for: .critics), "91%")
    }

    // MARK: - Letterboxd export reading

    /// The rows an import could not resolve, as the summary lists them.
    ///
    /// "4 not found" gives the reader no way to find the gap in a list of three
    /// hundred, so the server now names them. The year is what separates two
    /// films sharing a title, and it is genuinely absent for anything the
    /// export has no release date for — so the label has to read both ways.
    func testAnUnresolvedRowIsLabelledWithItsYearWhenThereIsOne() throws {
        let titles = try decode([LetterboxdUnresolvedTitle].self, #"""
        [{"name":"Rashomon","year":1950},{"name":"Untitled Sequel","year":null}]
        """#)

        XCTAssertEqual(titles.map(\.label), ["Rashomon (1950)", "Untitled Sequel"])
    }

    /// A temporary directory shaped like an uncompressed Letterboxd export.
    private func makeExportFolder(files: [String: String]) throws -> URL {
        let dir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("letterboxd-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for (name, text) in files {
            try text.write(to: dir.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        return dir
    }

    func testReadingAFolderPicksUpEveryCsvAndIgnoresTheRest() throws {
        let dir = try makeExportFolder(files: [
            "diary.csv": "Date,Name,Year\n2026-01-01,Heat,1995",
            "ratings.csv": "Date,Name,Year,Rating\n2026-01-01,Heat,1995,4.5",
            "watchlist.csv": "Date,Name,Year\n2026-01-01,Stalker,1979",
            "profile.txt": "not a csv",
        ])
        defer { try? FileManager.default.removeItem(at: dir) }

        let files = try LetterboxdExport.read(urls: [dir])

        XCTAssertEqual(files.count, 3)
        XCTAssertTrue(files.allSatisfy { $0.name.hasSuffix(".csv") })
        XCTAssertTrue(files.contains { $0.text.contains("Heat") })
    }

    func testLooseCsvFilesCanBePickedInstead() throws {
        let dir = try makeExportFolder(files: ["diary.csv": "Date,Name,Year\n2026-01-01,Heat,1995"])
        defer { try? FileManager.default.removeItem(at: dir) }

        let files = try LetterboxdExport.read(urls: [dir.appendingPathComponent("diary.csv")])

        XCTAssertEqual(files.count, 1)
        XCTAssertEqual(files.first?.name, "diary.csv")
    }

    func testAStillZippedExportSaysSoRatherThanFailingSilently() throws {
        let dir = try makeExportFolder(files: ["letterboxd.zip": "PK"])
        defer { try? FileManager.default.removeItem(at: dir) }

        XCTAssertThrowsError(try LetterboxdExport.read(urls: [dir.appendingPathComponent("letterboxd.zip")])) { error in
            // The message has to name the fix — "Uncompress" — because a zip is
            // exactly what Letterboxd hands you and this is the common case.
            XCTAssertTrue(
                (error as? LetterboxdExport.ReadError)?.errorDescription?.contains("Uncompress") == true,
                "expected the uncompress hint, got \(error)"
            )
        }
    }

    func testAFolderWithNoCsvsIsRejected() throws {
        let dir = try makeExportFolder(files: ["readme.txt": "nothing here"])
        defer { try? FileManager.default.removeItem(at: dir) }

        XCTAssertThrowsError(try LetterboxdExport.read(urls: [dir]))
    }

    func testMarkedCaughtUpClearsOnlyTheNewEpisodeFlag() {
        let item = CurrentlyWatchingItem(
            itemId: "tv-1399",
            title: "A Show",
            posterUrl: nil,
            state: "airing",
            scheduleMessage: "New episodes Thursdays",
            hasNewEpisode: true
        )

        let cleared = item.markedCaughtUp()

        XCTAssertEqual(cleared.hasNewEpisode, false)
        XCTAssertEqual(cleared.itemId, item.itemId)
        XCTAssertEqual(cleared.scheduleMessage, item.scheduleMessage)
        XCTAssertEqual(cleared.state, item.state)
    }

    // MARK: - Offline snapshots

    /// The signature is what decides whether stored bytes may be shown at all,
    /// so it has to describe the view exactly and reproduce itself for the same
    /// view every time.
    func testTheSnapshotSignatureIgnoresTheOrderFiltersWereAddedIn() {
        let a = AnalyticsSnapshot.signature(
            ["dimension": "cast", "language": "en", "genre": "Drama"]
        )
        let b = AnalyticsSnapshot.signature(
            ["genre": "Drama", "dimension": "cast", "language": "en"]
        )
        XCTAssertEqual(a, b, "the same view signed differently depending on tap order")
    }

    func testDifferentViewsNeverShareASignature() {
        let overview = AnalyticsSnapshot.signature(["dimension": "overview"])
        let cast = AnalyticsSnapshot.signature(["dimension": "cast"])
        let castFiltered = AnalyticsSnapshot.signature(["dimension": "cast", "language": "en"])
        let castOther = AnalyticsSnapshot.signature(["dimension": "cast", "language": "ja"])
        XCTAssertEqual(Set([overview, cast, castFiltered, castOther]).count, 4)
    }

    /// The ordering changes what comes back, so it has to change the signature.
    /// Without this, switching from "most watched" to "highest rated" would seed
    /// the new view from the old view's stored bytes and show the reader a list
    /// they did not ask for until the response landed.
    func testTheOrderingIsPartOfTheSignature() {
        let byCount = AnalyticsSnapshot.signature(["dimension": "directors", "sort": "films"])
        let byRating = AnalyticsSnapshot.signature(["dimension": "directors", "sort": "rating"])
        let byRatingFloored = AnalyticsSnapshot.signature(
            ["dimension": "directors", "sort": "rating", "minFilms": "5"]
        )
        XCTAssertEqual(Set([byCount, byRating, byRatingFloored]).count, 3)
    }

    func testStoredBytesComeBackOnlyForTheViewTheyWereCapturedUnder() {
        let store = JSONSnapshot(name: "tests-\(UUID().uuidString)")
        defer { store.clear() }

        let payload = Data(#"{"films":412}"#.utf8)
        store.save(payload, signature: "cast&language=en")

        XCTAssertEqual(store.load(signature: "cast&language=en"), payload)
        // A different lens must not be handed the last one's numbers.
        XCTAssertNil(store.load(signature: "cast&language=ja"))
        XCTAssertNil(store.load(signature: "overview"))
    }

    func testClearingASnapshotLeavesNothingToRestore() {
        let store = JSONSnapshot(name: "tests-\(UUID().uuidString)")
        store.save(Data("{}".utf8), signature: "overview")
        XCTAssertNotNil(store.load(signature: "overview"))

        store.clear()
        XCTAssertNil(store.load(signature: "overview"), "cleared bytes were still readable")
    }

    /// Logging out has to take the analytics snapshot with it. It is a record of
    /// what someone has watched, and the next person to sign in on this device
    /// must not be seeded from it.
    func testLoggingOutDiscardsTheAnalyticsSnapshot() {
        AnalyticsSnapshot.save(Data(#"{"films":412}"#.utf8), signature: "overview")
        XCTAssertNotNil(AnalyticsSnapshot.load(signature: "overview"))

        AppState(userDefaults: defaults).logout()

        XCTAssertNil(
            AnalyticsSnapshot.load(signature: "overview"),
            "one account's history was left on disk for the next"
        )
    }

    // MARK: - Retired services

    /// The catalogue of services shrank from thirty-one to fifteen. A selection
    /// naming one that is gone must not sit invisibly in the array — absent from
    /// the settings screen, still sent on every request.
    func testASelectionNamingARetiredServiceIsDroppedOnLaunch() {
        defaults.set(["netflix", "roku", "mubi", "kanopy"], forKey: "mk_platforms")

        let app = AppState(userDefaults: defaults)

        XCTAssertEqual(app.selectedPlatforms, ["netflix", "mubi"],
                       "retired keys survived a relaunch")
    }

    func testEveryShippedPlatformKeyIsOneTheAppStillKnows() {
        // Guards the two lists drifting apart: `knownPlatformKeys` is derived
        // from `allPlatforms`, so anything here that is not in it is a typo.
        for platform in allPlatforms {
            XCTAssertTrue(knownPlatformKeys.contains(platform.key),
                          "\(platform.key) is not in knownPlatformKeys")
        }
        // Keys must be unique, which is the drift the count above was really
        // standing in for: `knownPlatformKeys` is a Set, so a duplicate key
        // would shrink it silently and let one tile shadow another.
        XCTAssertEqual(knownPlatformKeys.count, allPlatforms.count,
                       "two services share a key")
        // Fifteen subscriptions plus VOD, which is a tier rather than a
        // service. Update deliberately: the number failing is the point.
        XCTAssertEqual(allPlatforms.count, 16)
    }

    /// VOD is the one tile that is not something you subscribe to, and the
    /// backend keys off exactly this string to widen the discover query.
    func testVODShipsUnderTheKeyTheBackendExpects() {
        let vod = allPlatforms.first { $0.key == "vod" }
        XCTAssertNotNil(vod, "the VOD tile is missing from the picker")
        XCTAssertEqual(vod?.name, "VOD")
    }

    /// The tile shipped once as "pvod". A stored selection is pruned against
    /// `knownPlatformKeys` on launch, so without the rename map that key would
    /// be dropped as unknown — the tile silently un-picking itself.
    func testASelectionSavedUnderTheOldPvodKeySurvivesTheRename() {
        defaults.set(["netflix", "pvod"], forKey: "mk_platforms")

        let app = AppState(userDefaults: defaults)

        XCTAssertEqual(app.selectedPlatforms, ["netflix", "vod"],
                       "the VOD tile reverted for anyone who had already picked it")
    }

    /// The rename used to be applied only where the selection was read off
    /// disk at launch. Every other way one arrives — and the one that matters
    /// is the answer to `GET /platforms`, which both the catalog and the picker
    /// write straight into the saved selection — put the old key back over it
    /// moments later. The key is then absent from the settings screen while
    /// still being sent as the catalog's service filter, where it matches
    /// nothing and reports no error.
    func testASelectionArrivingFromTheServerIsAlsoRenamed() {
        let app = AppState(userDefaults: defaults)

        app.savePlatforms(["netflix", "pvod"])

        XCTAssertEqual(app.selectedPlatforms, ["netflix", "vod"],
                       "the server's answer reintroduced the pre-rename key")
        XCTAssertEqual(defaults.stringArray(forKey: "mk_platforms"), ["netflix", "vod"],
                       "the pre-rename key was written back to disk")
    }

    /// The picker list shrank from thirty-one services to fifteen. A key for
    /// one of the sixteen that went is not a cosmetic leftover: it goes into
    /// the catalog scope key, so it names a scope nobody else shares and the
    /// sync has no reason to fill.
    func testARetiredServiceIsDroppedWhereverItArrives() {
        let app = AppState(userDefaults: defaults)

        app.savePlatforms(["netflix", "a-service-that-retired", "netflix"])

        XCTAssertEqual(app.selectedPlatforms, ["netflix"])
    }

    /// Directors arrive as `{ id, name }` from a cached payload. The model said
    /// `[String]`, and the mismatch threw — taking the cast, genres and runtime
    /// with it, so every title sheet read "Could not load cast & details."
    func testTheTitleSheetDecodesDirectorsSentAsPeople() throws {
        let json = Data("""
        {"title":"Fight Club","runtime":139,"genres":["Drama"],
         "directors":[{"id":7467,"name":"David Fincher"}],
         "cast":[{"id":819,"name":"Edward Norton","character":"Narrator","profileUrl":null}]}
        """.utf8)

        let d = try JSONDecoder().decode(TitleDetails.self, from: json)

        XCTAssertEqual(d.directors, ["David Fincher"])
        XCTAssertEqual(d.cast?.map(\.name), ["Edward Norton"])
        XCTAssertEqual(d.runtime, 139)
    }

    /// One field the server reshapes must cost that field, not the sheet.
    func testOneMalformedFieldDoesNotLoseTheCast() throws {
        let json = Data("""
        {"runtime":"two hours","genres":7,
         "cast":[{"id":819,"name":"Edward Norton","character":null},
                 {"name":"no id, so not a person we can open"}]}
        """.utf8)

        let d = try JSONDecoder().decode(TitleDetails.self, from: json)

        XCTAssertNil(d.runtime)
        XCTAssertNil(d.genres)
        XCTAssertEqual(d.cast?.map(\.name), ["Edward Norton"],
                       "a bad member, or an uncredited part, threw away the whole cast")
        XCTAssertEqual(d.cast?.first?.character, "")
    }

    /// A watched history only grows, so the films in it are the ones the
    /// catalog has least reason to show. Hiding them is the starting point.
    func testHideWatchedIsOnForSomeoneWhoNeverChose() {
        let app = AppState(userDefaults: defaults)
        XCTAssertTrue(app.hideWatched)
    }

    /// It used to reset to off on every launch, so turning it on did not stick
    /// — and neither, now, must turning it off.
    func testTurningHideWatchedOffIsRememberedAcrossLaunches() {
        AppState(userDefaults: defaults).saveHideWatched(false)

        let relaunched = AppState(userDefaults: defaults)

        XCTAssertFalse(relaunched.hideWatched, "showing watched films reverted on relaunch")
    }

    func testTurningHideWatchedBackOnIsRemembered() {
        let app = AppState(userDefaults: defaults)
        app.saveHideWatched(false)
        app.saveHideWatched(true)

        XCTAssertTrue(AppState(userDefaults: defaults).hideWatched)
    }

    func testAServiceMonogramStaysLegibleOnItsOwnAccent() {
        // The ink is picked by luminance, so a dark tile must not also get dark
        // text. Checked across every service rather than the one that prompted
        // it, since the list changes.
        for platform in allPlatforms {
            XCTAssertTrue(
                platform.onAccentColor == .black || platform.onAccentColor == .white,
                "\(platform.name) resolved neither ink colour"
            )
        }
    }

    // MARK: - Decoding what the server sends

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    /// Watchmode is optional at every level, and the sheet has to open whether
    /// or not any of it arrived.
    func testATitleDecodesWithNoWatchmodeBlockAtAll() throws {
        let details = try decode(TitleDetails.self, #"{"title":"Heat","runtime":170}"#)
        XCTAssertEqual(details.title, "Heat")
        XCTAssertNil(details.watchmode)
    }

    func testWatchmodeWithNothingToSayIsNotDrawn() throws {
        let extras = try decode(WatchmodeExtras.self, #"""
        {"pros":null,"cons":null,"verdict":null,"rent":null,"buy":null,
         "streamingOn":[],"certificate":null}
        """#)
        XCTAssertFalse(extras.hasContent, "an empty block would draw an empty section")
    }

    func testACertificateAloneIsWorthDrawingTheSectionFor() throws {
        let extras = try decode(WatchmodeExtras.self, #"""
        {"pros":null,"cons":null,"verdict":null,"rent":null,"buy":null,
         "streamingOn":[],"certificate":"R"}
        """#)
        XCTAssertTrue(extras.hasContent)
        XCTAssertEqual(extras.certificate, "R")
    }

    func testAPriceReadsAsMoneyRatherThanAFloat() throws {
        let price = try decode(WatchmodePrice.self, #"{"price":3.9,"service":"Amazon"}"#)
        // 3.9 must not render as "$3.9".
        XCTAssertEqual(price.label, "$3.90")
        XCTAssertEqual(price.service, "Amazon")
    }

    /// The analytics payload grew several optional blocks. A history with none
    /// of them resolved still has to decode.
    func testAnalyticsDecodesWhenEveryOptionalBlockIsAbsent() throws {
        let response = try decode(AnalyticsResponse.self, #"""
        {"dimension":"overview","dimensions":[],
         "filters":{"applied":[],"available":{"languages":[],"genres":[],"decades":[],
                    "directors":[],"cast":[],"tags":[]}},
         "scope":{"films":0,"filmsTotal":0,"filtered":false},
         "coverage":{"films":0,"resolved":0,"pending":0,"unmatched":0,"needsResolution":[]},
         "summary":{"films":0,"viewings":0,"rated":0,"meanRating":null,"runtimeMinutes":0,
                    "tasteOffset":null,"comparedOn":0}}
        """#)
        XCTAssertNil(response.profile)
        XCTAssertNil(response.quadrant)
        // The facets added later are optional, so an older server still decodes.
        XCTAssertTrue(response.filters.available.options(for: "keyword").isEmpty)
        XCTAssertTrue(response.filters.available.options(for: "country").isEmpty)
    }

    /// The overview's insights, as the server builds them — generated by the
    /// backend's own `buildInsights` over a made-up history, with each list cut
    /// to two entries. Every block is present, so a renamed or retyped field on
    /// either side fails here rather than blanking the overview on a phone.
    func testInsightsDecodeFromTheServerShape() throws {
        let insights = try decode(AnalyticsInsights.self, #"""
        {"tasteLine":"You rate Crime above your average, and score Director 15's films 1.3★ lower than the crowd does. Comedy is your toughest genre, at 2.8★ on average.",
        "genres":{"overallSpread":1.24,"genres":[{"name":"Romance","films":92,"rated":92,"meanRating":2.98,"delta":-0.14,
        "weightedDelta":-0.14,"crowdDelta":-0.43,"spread":1.11,"highShare":30,"pattern":null},{"name":"Horror",
        "films":86,"rated":86,"meanRating":2.98,"delta":-0.14,"weightedDelta":-0.14,"crowdDelta":-0.51,"spread":1.31,
        "highShare":34,"pattern":null}]},"crowd":{"offset":-0.34,"comparedOn":300,"above":[{"kind":"genre","filterKey":"genre",
        "value":"Crime","label":"Crime","films":67,"meanRating":4.54,"crowdMean":3.56,"delta":0.98}],"below":[{"kind":"director",
        "filterKey":"director","value":"p:d29","label":"Director 34","films":7,"meanRating":2.43,"crowdMean":3.7,
        "delta":-1.27},{"kind":"director","filterKey":"director","value":"p:d22","label":"Director 15","films":5,
        "meanRating":2.5,"crowdMean":3.8,"delta":-1.3}]},"sureThings":{"hitLine":4,"people":[{"role":"director",
        "filterKey":"director","value":"p:d19","label":"Director 26","films":4,"hits":3,"meanRating":4.13}]},
        "blindSpots":[{"kind":"genre","filterKey":"genre","value":"Thriller","label":"Thriller","films":4,"meanRating":5,
        "delta":0.8,"onWatchlist":0,"suggestions":[]},{"kind":"language","filterKey":"language","value":"ko",
        "label":"Korean","films":4,"meanRating":5,"delta":0.8,"onWatchlist":0,"suggestions":[]}],"picks":{"saved":30,
        "checked":30,"model":{"films":300,"error":1.01,"baselineError":1.08},"films":[{"itemId":"movie-1029",
        "name":"Saved 29","year":2020,"posterUrl":null,"genres":["Crime"],"predicted":5,"reasons":["Crime · 4.5★ over 67",
        "Director 29 · 3.6★ over 10"],"streamingOn":[]},{"itemId":"movie-1012","name":"Saved 12","year":2020,
        "posterUrl":null,"genres":["Crime"],"predicted":4.9,"reasons":["Crime · 4.5★ over 67","Director 14 · 3.1★ over 13"],
        "streamingOn":["Netflix"]}],"onYourServices":[{"itemId":"movie-1012","name":"Saved 12","year":2020,"posterUrl":null,
        "genres":["Crime"],"predicted":4.9,"reasons":["Crime · 4.5★ over 67","Director 14 · 3.1★ over 13"],"streamingOn":["Netflix"]},
        {"itemId":"movie-1005","name":"Saved 5","year":2020,"posterUrl":null,"genres":["Crime"],"predicted":4.5,
        "reasons":["Crime · 4.5★ over 67"],"streamingOn":["Netflix"]}],"strong":9},"ratingStyle":{"rated":300,
        "highShare":39,"lowShare":29,"spread":1.24,"comparedOn":300,"aboveCrowd":32,"belowCrowd":43,"leaning":"tough",
        "byDecade":[{"decade":"1960s","films":56,"meanRating":3.21},{"decade":"1970s","films":41,"meanRating":3.29}],
        "byRuntime":[{"label":"Under 90 min","films":49,"meanRating":2.92},{"label":"90–120 min","films":87,"meanRating":3.03}]},
        "genrePairs":{"best":[{"label":"Crime + Horror","genres":["Crime","Horror"],"films":14,"meanRating":4.68,
        "delta":1.21},{"label":"Action + Crime","genres":["Action","Crime"],"films":13,"meanRating":4.58,"delta":1.11}],
        "worst":[{"label":"Action + Drama","genres":["Action","Drama"],"films":13,"meanRating":2.27,"delta":-0.65},
        {"label":"Action + Comedy","genres":["Action","Comedy"],"films":14,"meanRating":2.39,"delta":-0.57}]},
        "savedVsWatched":{"saved":30,"watched":300,"more":[],"less":[{"genre":"Horror","savedShare":7,"watchedShare":29},
        {"genre":"Thriller","savedShare":10,"watchedShare":29}],"line":"You watch more Horror than your watchlist would suggest."},
        "services":{"checked":30,"nowhere":16,"services":[{"name":"Netflix","watchlist":14,"strong":3}]},"hiddenThreads":{"line":4.5,
        "favourites":70,"people":[{"role":"actor","filterKey":"actor","value":"p:a57","label":"Actor 0","favourites":11,
        "films":28,"titles":["Film 137","Film 140"]},{"role":"actor","filterKey":"actor","value":"p:a35","label":"Actor 1",
        "favourites":9,"films":18,"titles":["Film 224","Film 226"]}]},"genreBests":[{"genre":"Romance","name":"Film 137",
        "year":2007,"rating":5,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg"},{"genre":"Horror","name":"Film 265",
        "year":1989,"rating":5,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg"}],"likesVsStars":{"guilty":[{"name":"Film 171",
        "year":2017,"rating":1,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg"},{"name":"Film 89","year":2016,
        "rating":1,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg"}],"unloved":[{"name":"Film 114","year":1982,
        "rating":5,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg"},{"name":"Film 137","year":2007,"rating":5,
        "posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg"}]},"surprises":{"above":[{"name":"Film 6","year":1965,
        "rating":4.5,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg","expected":1.6},{"name":"Film 37","year":2008,
        "rating":4.5,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg","expected":1.9}],"below":[{"name":"Film 243",
        "year":1968,"rating":1,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg","expected":4.1},{"name":"Film 171",
        "year":2017,"rating":1,"posterUrl":"https://image.tmdb.org/t/p/w500/x.jpg","expected":4}]},"sequels":{"collections":10,
        "originalMean":3.1,"sequelMean":3.15,"sequelsWon":6,"examples":[{"name":"Saga 2","original":"Film 231",
        "originalRating":4.5,"sequelRating":1,"sequels":2},{"name":"Saga 1","original":"Film 166","originalRating":4,
        "sequelRating":3.5,"sequels":1}]},"facts":[{"id":"reach","text":"You rate the films everyone has seen 0.8★ higher than lesser-known ones."},
        {"id":"budget","text":"$100M blockbusters get 0.3★ more from you than films made for under $10M."}],"discover":{"swipes":30,
        "saved":16,"passed":14,"passRate":47,"genres":[{"genre":"Action","swipes":6,"passRate":50},{"genre":"Romance",
        "swipes":6,"passRate":33}]},"themes":[{"label":"theme 34","value":"theme 34","filterKey":"keyword","films":13,
        "meanRating":3.92,"delta":0.61},{"label":"theme 11","value":"theme 11","filterKey":"keyword","films":7,
        "meanRating":4,"delta":0.56}]}
        """#)
        XCTAssertNotNil(insights.tasteLine)
        XCTAssertFalse(insights.genres?.genres.isEmpty ?? true)
        XCTAssertNotNil(insights.crowd)
        XCTAssertFalse(insights.sureThings?.people.isEmpty ?? true)
        XCTAssertFalse(insights.blindSpots?.isEmpty ?? true)
        XCTAssertFalse(insights.picks?.films.isEmpty ?? true)
        XCTAssertNotNil(insights.picks?.model.error)
        XCTAssertFalse(insights.ratingStyle?.byRuntime.isEmpty ?? true)
        XCTAssertNotNil(insights.genrePairs)
        XCTAssertNotNil(insights.savedVsWatched)
        XCTAssertFalse(insights.services?.services.isEmpty ?? true)
        XCTAssertFalse(insights.hiddenThreads?.people.isEmpty ?? true)
        XCTAssertFalse(insights.genreBests?.isEmpty ?? true)
        XCTAssertNotNil(insights.likesVsStars)
        XCTAssertNotNil(insights.surprises)
        XCTAssertNotNil(insights.sequels)
        XCTAssertFalse(insights.facts?.isEmpty ?? true)
        XCTAssertNotNil(insights.discover)
        XCTAssertFalse(insights.themes?.isEmpty ?? true)
    }

    /// A server that predates insights, or a history too thin for them, sends
    /// none — and the overview falls back to its old layout.
    func testInsightsAreOptionalOnTheResponse() throws {
        let response = try decode(AnalyticsResponse.self, #"""
        {"dimension":"overview","dimensions":[],
         "filters":{"applied":[],"available":{"languages":[],"genres":[],"decades":[],
                    "directors":[],"cast":[],"tags":[]}},
         "scope":{"films":0,"filmsTotal":0,"filtered":false},
         "coverage":{"films":0,"resolved":0,"pending":0,"unmatched":0,"needsResolution":[]},
         "summary":{"films":0,"viewings":0,"rated":0,"meanRating":null,"runtimeMinutes":0,
                    "tasteOffset":null,"comparedOn":0},
         "insights":null}
        """#)
        XCTAssertNil(response.insights)
    }

    /// The VOD tier arrived after the app shipped, so a server that predates it
    /// sends no `purchaseOn` at all — and a catalog item has to decode either way.
    func testACatalogItemDecodesWithAndWithoutStorefronts() throws {
        let withStores = try decode(CatalogItem.self, #"""
        {"id":"movie-1","title":"A Film","mediaType":"movie","year":2024,
         "availableOn":["Netflix"],
         "purchaseOn":[{"name":"Apple TV","tiers":["rent","buy"]},
                       {"name":"Amazon Video","tiers":["buy"]}]}
        """#)
        XCTAssertEqual(withStores.availableOn, ["Netflix"])
        XCTAssertEqual(withStores.purchaseOn?.map(\.name), ["Apple TV", "Amazon Video"])
        // The verb follows the offer: a store that only sells must not say Rent.
        XCTAssertEqual(withStores.purchaseOn?[0].label, "Rent · Apple TV")
        XCTAssertEqual(withStores.purchaseOn?[1].label, "Buy · Amazon Video")

        let older = try decode(CatalogItem.self, #"""
        {"id":"movie-2","title":"Another","mediaType":"movie","year":2024,
         "availableOn":["Netflix"]}
        """#)
        XCTAssertNil(older.purchaseOn)
    }

    /// Picking Movies in Explore takes series off the grid at once, before the
    /// server's page arrives, and never leaves one behind.
    func testChoosingATypeNarrowsTheGridToThatType() throws {
        let items = try decode([CatalogItem].self, #"""
        [{"id":"movie-1","title":"Film","mediaType":"movie","genres":["Drama"]},
         {"id":"tv-2","title":"Show","mediaType":"tv","genres":["Comedy"]},
         {"id":"movie-3","title":"Doc","mediaType":"movie","genres":["Documentary"]}]
        """#)
        XCTAssertEqual(items.narrowed(toType: "movie").map(\.id), ["movie-1", "movie-3"])
        XCTAssertEqual(items.narrowed(toType: "tv").map(\.id), ["tv-2"])
        XCTAssertEqual(items.narrowed(toType: "documentary").map(\.id), ["movie-3"])
        XCTAssertEqual(items.narrowed(toType: "all").count, 3)
    }

    /// A suggestion no subscription covers has an empty `availableOn`, so
    /// without the storefronts the card would say nothing about where to watch.
    func testADiscoveryCardCarriesStorefrontsWhenNothingStreamsIt() throws {
        let card = try decode(DiscoveryCard.self, #"""
        {"itemId":"movie-3","title":"Rent Only","year":2026,"mediaType":"movie",
         "posterUrl":null,"overview":null,"genres":[],"availableOn":[],
         "purchaseOn":[{"name":"Apple TV","tiers":["rent"]}],
         "ratings":null,"because":[],"tier":1,"exploration":false}
        """#)
        XCTAssertTrue(card.availableOn.isEmpty)
        XCTAssertEqual(card.purchaseOn?.map(\.name), ["Apple TV"])
    }

    /// The lookup button drives on `totalPending`, not on `pending`. Someone who
    /// imported only a watchlist has no history to resolve — and until the
    /// button appears and runs, none of those films are on the real watchlist
    /// either, so the page would offer nothing to press.
    func testTotalPendingCountsSavedFilmsAlongsideHistory() throws {
        let both = try decode(AnalyticsCoverage.self, #"""
        {"films":10,"resolved":4,"pending":6,"unmatched":0,"pendingWatchlist":3}
        """#)
        XCTAssertEqual(both.totalPending, 9)

        let watchlistOnly = try decode(AnalyticsCoverage.self, #"""
        {"films":0,"resolved":0,"pending":0,"unmatched":0,"pendingWatchlist":12}
        """#)
        XCTAssertEqual(watchlistOnly.totalPending, 12)
    }

    /// A server that predates the field sends no `pendingWatchlist` at all.
    func testCoverageFromABeforeSavedFilmsWereCountedStillDecodes() throws {
        let old = try decode(AnalyticsCoverage.self, #"""
        {"films":10,"resolved":4,"pending":6,"unmatched":0}
        """#)
        XCTAssertNil(old.pendingWatchlist)
        XCTAssertEqual(old.totalPending, 6)
    }

    /// Letterboxd leaves Year blank for a film with no release date yet. The
    /// preview keeps those rows now, so the client has to decode them — and a
    /// non-optional `year` would drop the title one layer above the fix.
    func testAPreviewRowWithNoYearStillDecodes() throws {
        let result = try decode(LetterboxdPreviewResult.self, #"""
        {"importType":"watchlist","count":2,"skipped":0,"undated":1,
         "items":[{"name":"Stalker","year":1979},{"name":"Sinners","year":null}]}
        """#)
        XCTAssertEqual(result.items.count, 2)
        XCTAssertEqual(result.items[0].year, 1979)
        XCTAssertNil(result.items[1].year)
        XCTAssertEqual(result.undated, 1)
    }

    /// The ordering arrived after the app shipped, so a server that predates it
    /// must still produce a page — one with fewer controls, not an error screen.
    func testABreakdownFromABeforeOrderingExistedStillDecodes() throws {
        let breakdown = try decode(AnalyticsBreakdown.self, #"""
        {"id":"directors","title":"Directors","unit":"director","filterKey":"director",
         "total":2,"needsLookup":true,"best":[],"worst":[],
         "entries":[{"name":"Akira Kurosawa","label":"Akira Kurosawa","films":7,
                     "rated":7,"meanRating":4.4,"crowdMean":null,"delta":0.6}]}
        """#)
        XCTAssertNil(breakdown.sort)
        XCTAssertNil(breakdown.minFilms)
        XCTAssertNil(breakdown.hidden)
        // The entry's new counters default rather than failing the whole decode.
        let entry = try XCTUnwrap(breakdown.entries.first)
        XCTAssertEqual(entry.liked, 0)
        XCTAssertEqual(entry.rewatches, 0)
        XCTAssertNil(entry.crowdDelta)
    }

    func testTheOrderingsAreReadWhenTheServerSendsThem() throws {
        let breakdown = try decode(AnalyticsBreakdown.self, #"""
        {"id":"cast","title":"Cast","unit":"actor","filterKey":"actor",
         "total":40,"needsLookup":true,"best":[],"worst":[],
         "sort":"rating","minFilms":3,"hidden":31,
         "entries":[{"name":"Toshiro Mifune","label":"Toshiro Mifune","films":9,
                     "rated":9,"meanRating":4.5,"crowdMean":7.8,"delta":0.7,
                     "crowdDelta":-0.3,"liked":4,"rewatches":2}]}
        """#)
        XCTAssertEqual(breakdown.sort, "rating")
        XCTAssertEqual(breakdown.minFilms, 3)
        // The count of what the floor removed is what lets the page explain a
        // missing name instead of leaving the reader to suspect the import.
        XCTAssertEqual(breakdown.hidden, 31)

        let entry = try XCTUnwrap(breakdown.entries.first)
        XCTAssertEqual(entry.liked, 4)
        XCTAssertEqual(entry.rewatches, 2)
        XCTAssertEqual(entry.crowdDelta, -0.3)
    }

    /// An ordering that drops unrated entries has to say so, because the control
    /// that goes with it — the evidence floor — is only shown for those.
    func testAnOrderingKnowsWhetherItNeedsARating() throws {
        let sorts = try decode([AnalyticsSort].self, #"""
        [{"id":"films","title":"Most watched","needsRating":false},
         {"id":"rating","title":"Highest rated","needsRating":true},
         {"id":"legacy","title":"From an older server"}]
        """#)
        XCTAssertEqual(sorts.map(\.needsRating), [false, true, false])
    }

    /// Every section below the headline numbers is optional, and a server that
    /// sends none of them still has to decode.
    func testAPayloadWithNoOptionalSectionsDecodes() throws {
        let response = try decode(AnalyticsResponse.self, #"""
        {"dimension":"overview","dimensions":[],
         "filters":{"applied":[],"available":{"languages":[],"genres":[],"decades":[],
                    "directors":[],"cast":[],"tags":[]}},
         "scope":{"films":0,"filmsTotal":0,"filtered":false},
         "coverage":{"films":0,"resolved":0,"pending":0,"unmatched":0,"needsResolution":[]},
         "summary":{"films":0,"viewings":0,"rated":0,"meanRating":null,"runtimeMinutes":0,
                    "tasteOffset":null,"comparedOn":0}}
        """#)
        XCTAssertEqual(response.dimension, "overview")
        XCTAssertEqual(response.summary.films, 0)
        XCTAssertNil(response.breakdown)
    }
    func testTheNewFacetsAreReadWhenTheServerSendsThem() throws {
        let available = try decode(AvailableFilters.self, #"""
        {"languages":[],"genres":[],"decades":[],"directors":[],"cast":[],"tags":[],
         "keywords":[{"value":"heist","label":"heist","films":4}],
         "certifications":[{"value":"R","label":"R","films":9}]}
        """#)
        XCTAssertEqual(available.options(for: "keyword").first?.value, "heist")
        XCTAssertEqual(available.options(for: "certification").first?.films, 9)
        // An unknown key is empty rather than a crash.
        XCTAssertTrue(available.options(for: "nonsense").isEmpty)
    }

    // MARK: - Notices

    func testAFailureIsShownAndCanBeDismissed() {
        let app = AppState(userDefaults: defaults)
        XCTAssertNil(app.notice)

        app.report(failure: "Marking watched failed.")
        XCTAssertEqual(app.notice?.kind, .failure)
        XCTAssertEqual(app.notice?.message, "Marking watched failed.")

        app.dismissNotice()
        XCTAssertNil(app.notice)
    }

    func testAnExpiredSessionLogsOutInsteadOfShowingABanner() {
        let app = AppState(userDefaults: defaults)
        app.saveSession(token: "t", username: "someone")

        app.report(error: APIError.unauthorized, whileTrying: "Marking watched")

        // Being told to sign in again is not a banner — it is a state change.
        XCTAssertNil(app.notice)
        XCTAssertEqual(app.page, .auth)
    }

    func testAFailureCarriesTheServerMessageRatherThanAGenericOne() {
        let app = AppState(userDefaults: defaults)
        app.report(error: APIError.clientError(429, "Too many requests"), whileTrying: "Search")

        let message = app.notice?.message ?? ""
        XCTAssertTrue(message.contains("Search failed"), message)
        XCTAssertTrue(message.contains("Too many requests"), message)
    }

    /// A job still running has no dismiss timer, or a long import would lose
    /// the only sign it is still going.
    func testAJobInFlightStaysOnScreenWhileFinishedOnesExpire() {
        let app = AppState(userDefaults: defaults)

        app.report(progress: "Importing 5 files…")
        XCTAssertNil(app.notice?.autoDismissAfter)

        app.report(success: "Imported 412 films.")
        XCTAssertNotNil(app.notice?.autoDismissAfter)
        // Failures linger longer than successes; there is more to read.
        app.report(failure: "Import failed.")
        XCTAssertGreaterThan(app.notice?.autoDismissAfter ?? 0, 3)
    }

    func testANewNoticeReplacesTheOneBeforeIt() {
        let app = AppState(userDefaults: defaults)
        app.report(progress: "Importing…")
        let first = app.notice?.id

        app.report(success: "Done.")
        XCTAssertNotEqual(app.notice?.id, first, "the older notice was still on screen")
        XCTAssertEqual(app.notice?.kind, .success)
    }

    // MARK: - Import ownership

    /// The upload belongs to the app, not to the screen that starts it, so
    /// leaving the page cannot take the progress with it.
    func testTheImportFlagLivesOnTheAppRatherThanAScreen() {
        let app = AppState(userDefaults: defaults)
        XCTAssertFalse(app.isImportingDiary)

        app.importDiary(files: [.init(name: "ratings.csv", text: "Name,Year\nHeat,1995")])

        // In flight the moment it is asked for, and announced.
        XCTAssertTrue(app.isImportingDiary)
        XCTAssertEqual(app.notice?.kind, .progress)
    }

    /// The server replaces the whole diary on each import, so two at once would
    /// race to decide the history.
    func testASecondImportIsRefusedWhileOneIsRunning() {
        let app = AppState(userDefaults: defaults)
        let files: [LetterboxdExport.File] = [.init(name: "ratings.csv", text: "Name,Year\nHeat,1995")]

        app.importDiary(files: files)
        app.importDiary(files: files)

        XCTAssertEqual(app.notice?.kind, .failure)
        XCTAssertTrue((app.notice?.message ?? "").contains("already running"))
    }

    // MARK: - Discovery

    func testACardDecodesWithOnlyWhatTheServerAlwaysSends() throws {
        let card = try decode(DiscoveryCard.self, #"""
        {"itemId":"movie-949","title":"Heat","year":1995,"mediaType":"movie",
         "posterUrl":null,"overview":null,"genres":["Crime"],"availableOn":[],
         "ratings":null,"because":[],"tier":1,"exploration":false}
        """#)
        XCTAssertEqual(card.id, "movie-949")
        XCTAssertEqual(card.kind, .movie)
        XCTAssertTrue(card.because.isEmpty)
    }

    func testAReasonSurvivesAMissingDetail() throws {
        // The server omits `detail` for some reason kinds; the card must still
        // render rather than failing to decode the whole queue.
        let reason = try decode(DiscoveryReason.self, #"{"kind":"genre","value":"Crime"}"#)
        XCTAssertEqual(reason.value, "Crime")
        XCTAssertNil(reason.detail)
    }

    /// A queue built from the crowd must not present itself as personal.
    func testAProfileKnowsWhetherItIsActuallyAboutYou() throws {
        let crowd = try decode(DiscoveryProfile.self,
            #"{"basis":"crowd","ratedFilms":0,"films":0,"confidence":"none"}"#)
        XCTAssertFalse(crowd.isPersonal)

        let diary = try decode(DiscoveryProfile.self,
            #"{"basis":"diary","ratedFilms":412,"films":500,"confidence":"high"}"#)
        XCTAssertTrue(diary.isPersonal)
    }

    func testAnExhaustedQueueDecodesAsEmptyRatherThanFailing() throws {
        let response = try decode(DiscoveryResponse.self, #"""
        {"cards":[],"profile":{"basis":"crowd","ratedFilms":0,"films":0,"confidence":"none"},
         "exhausted":true}
        """#)
        XCTAssertTrue(response.cards.isEmpty)
        XCTAssertTrue(response.exhausted)
    }
}

// MARK: - Tab bar layout

/// A view's frame in window coordinates, as SwiftUI last laid it out.
private final class FrameBox { var frame: CGRect? }

/// The tab bar must never sit over the end of a tab's page. A reader who has
/// scrolled as far as Profile goes has to be able to reach Save Services, and
/// Profile and Diary each live in a NavigationStack of their own, which is the
/// case that once left the last rows under the bar.
@MainActor
final class TabScaffoldLayoutTests: XCTestCase {
    private let barHeight: CGFloat = 80

    /// A long page that opens scrolled to its end.
    private func page(last: FrameBox) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                Color.gray.frame(height: 2000)
                Color.blue.frame(height: 50)
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { last.frame = $0 }
            }
        }
        .defaultScrollAnchor(.bottom)
    }

    private func show(_ view: some View) throws -> UIWindow {
        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first,
            "the test host has no window scene to lay the screen out in"
        )
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = UIHostingController(rootView: view)
        window.makeKeyAndVisible()
        return window
    }

    private func settle(until ready: () -> Bool) {
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline && !ready() {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.5))
    }

    private func assertTheEndOfThePageClearsTheBar(
        inNavigationStack: Bool, file: StaticString = #filePath, line: UInt = #line
    ) throws {
        let last = FrameBox(), bar = FrameBox()
        let content = Group {
            if inNavigationStack {
                NavigationStack { page(last: last).navigationTitle("Profile") }
            } else {
                page(last: last)
            }
        }
        let window = try show(TabScaffold { content } bar: {
            Color.red.frame(height: barHeight)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { bar.frame = $0 }
        })
        defer { window.isHidden = true }
        settle { last.frame != nil && bar.frame != nil }

        let end = try XCTUnwrap(last.frame, "the page was never laid out", file: file, line: line)
        let barFrame = try XCTUnwrap(bar.frame, "the tab bar was never laid out", file: file, line: line)
        XCTAssertLessThanOrEqual(
            end.maxY, barFrame.minY + 0.5,
            "the end of the page reaches y=\(end.maxY), under the tab bar that starts at y=\(barFrame.minY)",
            file: file, line: line
        )
    }

    /// Home, Explore and My List.
    func testTheEndOfAPlainTabIsAboveTheBar() throws {
        try assertTheEndOfThePageClearsTheBar(inNavigationStack: false)
    }

    /// Profile and Diary.
    func testTheEndOfATabInANavigationStackIsAboveTheBar() throws {
        try assertTheEndOfThePageClearsTheBar(inNavigationStack: true)
    }
}
