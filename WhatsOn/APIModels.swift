import Foundation
import SwiftUI

// MARK: - API Config

struct API {
    static let baseURL = "https://streamscore-backend-production.up.railway.app"
    static let appName = Brand.displayName
}

// MARK: - Errors

enum APIError: LocalizedError {
    case unauthorized
    case clientError(Int, String?)
    case serverError(Int)
    case decodingError
    case networkError(Error)

    var errorDescription: String? {
        switch self {
        case .unauthorized:          return "Session expired — please sign in again."
        case .clientError(let c, let message):
            return message?.isEmpty == false ? message : "Request failed (\(c))."
        case .serverError(let c):    return "Server error (\(c))."
        case .decodingError:         return "Unexpected server response."
        case .networkError(let e):   return e.localizedDescription
        }
    }
}

// MARK: - Auth

struct AuthResponse: Codable {
    let token: String?
    let error: String?
}

// MARK: - Platforms

struct PlatformResponse: Codable {
    let platforms: [String]
    let languages: [String]?
}

struct GenericResponse: Codable {
    let success: Bool?
    let ok: Bool?
    let error: String?
}

// MARK: - Catalog

enum MediaKind: String, Codable {
    case movie, series

    var accent: Color {
        switch self {
        case .movie:  Color(hex: "#FF453A")   // systemRed
        case .series: Color(hex: "#0A84FF")   // systemBlue
        }
    }

    var label: String {
        switch self {
        case .movie:  "Movie"
        case .series: "TV Show"
        }
    }

    var symbol: String {
        switch self {
        case .movie:  "film.fill"
        case .series: "tv.fill"
        }
    }
}

struct CatalogItem: Identifiable {
    var id: String
    var title: String
    var mediaType: String?
    var year: Int?
    var overview: String?
    var posterUrl: String?
    var genres: [String]?
    var availableOn: [String]?
    /// Storefronts that rent or sell this title, each carrying which of the two
    /// it offers. Separate from `availableOn` because "on Apple TV" and "£13.99
    /// on Apple TV" are different sentences, and one list cannot say both.
    /// Empty unless VOD is a selected service.
    var purchaseOn: [PurchaseOffer]?
    var popularity: Double?
    var tmdbRating: Double?
    var tmdbVotes: Int?
    var imdbRating: String?
    var imdbVotes: String?
    var rottenTomatoesRating: String?
    var rottenTomatoesAudience: String?
    var metacriticRating: String?
    var metacriticAudience: String?
    /// What this person did on this title — "Director", "Screenplay", a
    /// character name. Only the person filmography endpoint sends it, and a
    /// title can carry more than one (directed and wrote).
    var roles: [String]?
    /// Running time in minutes, or nil while the server has not learned it
    /// yet. A series reports one episode's length.
    var runtime: Int?
    /// On the person page: a film already in your diary, and your rating of it
    /// (nil when you logged it without one).
    var seen: Bool?
    var myRating: Double?

    /// Media classification derived from the backend's mediaType string.
    var kind: MediaKind { mediaType == "tv" ? .series : .movie }
}

extension CatalogItem: Decodable {
    enum CodingKeys: String, CodingKey {
        case id, title, mediaType, year, overview, posterUrl, genres, availableOn
        case purchaseOn, roles, runtime, seen, myRating
        case popularity, tmdbRating, tmdbVotes
        // Backend nests all third-party ratings inside a "ratings" object
        case ratings
    }

    // Keys inside the nested "ratings" object sent by the backend
    private enum RatingKeys: String, CodingKey {
        case tmdb
        case imdb
        case rottenTomatoes
        case metacritic
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // id can arrive as Int or String depending on TMDB source
        if let s = try? c.decode(String.self, forKey: .id) {
            id = s
        } else if let i = try? c.decode(Int.self, forKey: .id) {
            id = String(i)
        } else {
            id = UUID().uuidString
        }
        title       = (try? c.decode(String.self,   forKey: .title))   ?? "Unknown Title"
        mediaType   = try? c.decode(String.self,    forKey: .mediaType)
        year        = try? c.decode(Int.self,        forKey: .year)
        overview    = try? c.decode(String.self,    forKey: .overview)
        posterUrl   = try? c.decode(String.self,    forKey: .posterUrl)
        genres      = try? c.decode([String].self,  forKey: .genres)
        availableOn = try? c.decode([String].self,  forKey: .availableOn)
        purchaseOn  = try? c.decode([PurchaseOffer].self, forKey: .purchaseOn)
        roles       = try? c.decode([String].self,  forKey: .roles)
        runtime     = try? c.decode(Int.self,       forKey: .runtime)
        seen        = try? c.decode(Bool.self,      forKey: .seen)
        myRating    = try? c.decode(Double.self,    forKey: .myRating)
        popularity  = try? c.decode(Double.self,    forKey: .popularity)
        tmdbVotes   = try? c.decode(Int.self,       forKey: .tmdbVotes)

        // Decode the nested ratings container sent by the backend
        let r = try? c.nestedContainer(keyedBy: RatingKeys.self, forKey: .ratings)
        // tmdbRating may be inside "ratings.tmdb" (new) or at top level "tmdbRating" (fallback)
        tmdbRating = (try? r?.decode(Double.self, forKey: .tmdb))
            ?? (try? c.decode(Double.self, forKey: .tmdbRating))

        // Scrub empty strings – treat them as absent (backend stores "" for unhydrated items)
        let rawImdb = try? r?.decode(String.self, forKey: .imdb)
        imdbRating = (rawImdb?.isEmpty == false && rawImdb != "N/A") ? rawImdb : nil
        imdbVotes = nil  // not currently returned by backend

        let rawRT = try? r?.decode(String.self, forKey: .rottenTomatoes)
        rottenTomatoesRating = (rawRT?.isEmpty == false && rawRT != "N/A") ? rawRT : nil
        rottenTomatoesAudience = nil  // not currently returned by backend

        let rawMeta = try? r?.decode(String.self, forKey: .metacritic)
        metacriticRating = (rawMeta?.isEmpty == false && rawMeta != "N/A") ? rawMeta : nil
        metacriticAudience = nil  // not currently returned by backend
    }
}

struct CatalogMeta: Codable {
    let page: Int?
    let totalPages: Int?
    let resultCount: Int?
    let visibleCount: Int?
    let platformCount: Int?
    let lastUpdatedAt: String?
    let refreshing: Bool?
    let languages: [String]?
    /// Set only when the shelf is empty *because* a sync failed, so the app can
    /// say so instead of letting an outage read as "this service has nothing".
    let syncError: String?
}

struct CatalogResponse: Decodable {
    let items: [CatalogItem]?   // backend returns "items"
    let movies: [CatalogItem]?  // fallback key
    let meta: CatalogMeta?
    let error: String?

    var catalog: [CatalogItem] { items ?? movies ?? [] }
}

// MARK: - Title Details

struct CastMember: Decodable, Identifiable {
    let id: Int
    let name: String
    let character: String
    let profileUrl: String?

    enum CodingKeys: String, CodingKey { case id, name, character, profileUrl }

    /// A missing or null character is an uncredited part, not a broken
    /// member — and a broken member used to throw away the whole cast list.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        character = (try? c.decodeIfPresent(String.self, forKey: .character)) ?? ""
        profileUrl = try? c.decodeIfPresent(String.self, forKey: .profileUrl)
    }
}

/// Watchmode's addition to the title sheet: the pros-and-cons line, who the
/// film is for, and what it costs to rent. Optional throughout — the sheet must
/// open whether or not Watchmode has anything, and its quota is small enough
/// that "nothing" is a normal answer.
struct WatchmodeExtras: Decodable {
    let pros: String?
    let cons: String?
    let verdict: String?
    let rent: WatchmodePrice?
    let buy: WatchmodePrice?
    let streamingOn: [String]?
    /// The US certificate, kept because it fills a gap: a film with no rating in
    /// TMDB's release_dates often has one here.
    let certificate: String?

    /// Whether there is anything worth drawing a section for.
    var hasContent: Bool {
        pros != nil || cons != nil || verdict != nil || rent != nil || buy != nil || certificate != nil
    }
}

struct WatchmodePrice: Decodable {
    let price: Double
    let service: String

    var label: String { String(format: "$%.2f", price) }
}

struct TitleDetails: Decodable {
    let tmdbId: Int?
    let title: String?
    let overview: String?
    let tagline: String?
    let posterUrl: String?
    let backdropUrl: String?
    let releaseDate: String?
    let runtime: Int?
    let numberOfSeasons: Int?
    let genres: [String]?
    let directors: [String]?
    let cast: [CastMember]?
    let watchmode: WatchmodeExtras?
    /// The scores the server holds for this title, whichever screen opened it.
    let ratings: DetailRatings?

    enum CodingKeys: String, CodingKey {
        case tmdbId, title, overview, tagline, posterUrl, backdropUrl, releaseDate
        case runtime, numberOfSeasons, genres, directors, cast, watchmode, ratings
    }

    /// Every field on its own, so one the server reshapes costs that field.
    ///
    /// Synthesised decoding is all-or-nothing, and that is how this sheet broke:
    /// the server started sending directors as `{ id, name }` and the
    /// declaration said `[String]`. A Swift optional forgives a missing key, not
    /// a mismatched one, so the throw discarded the cast, genres, runtime and
    /// tagline along with the directors, and the reader got "Could not load cast
    /// & details." for every title.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tmdbId = try? c.decodeIfPresent(Int.self, forKey: .tmdbId)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        overview = try? c.decodeIfPresent(String.self, forKey: .overview)
        tagline = try? c.decodeIfPresent(String.self, forKey: .tagline)
        posterUrl = try? c.decodeIfPresent(String.self, forKey: .posterUrl)
        backdropUrl = try? c.decodeIfPresent(String.self, forKey: .backdropUrl)
        releaseDate = try? c.decodeIfPresent(String.self, forKey: .releaseDate)
        runtime = try? c.decodeIfPresent(Int.self, forKey: .runtime)
        numberOfSeasons = try? c.decodeIfPresent(Int.self, forKey: .numberOfSeasons)
        genres = try? c.decodeIfPresent([String].self, forKey: .genres)
        // Names either way: the server's current answer, or the `{ id, name }`
        // form a server mid-deploy, or a cached payload, may still send.
        directors = (try? c.decodeIfPresent([String].self, forKey: .directors))
            ?? (try? c.decodeIfPresent([NamedPerson].self, forKey: .directors))?.map(\.name)
        // Member by member, so one malformed entry drops one face.
        cast = (try? c.decodeIfPresent([FailableDecodable<CastMember>].self, forKey: .cast))?
            .compactMap(\.value)
        watchmode = try? c.decodeIfPresent(WatchmodeExtras.self, forKey: .watchmode)
        ratings = try? c.decodeIfPresent(DetailRatings.self, forKey: .ratings)
    }
}

/// Field by field, so a score in an unexpected shape costs only that score.
struct DetailRatings: Decodable {
    let tmdb: Double?
    let imdb: String?
    let rottenTomatoes: String?
    let metacritic: String?

    enum CodingKeys: String, CodingKey { case tmdb, imdb, rottenTomatoes, metacritic }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tmdb = try? c.decodeIfPresent(Double.self, forKey: .tmdb)
        imdb = try? c.decodeIfPresent(String.self, forKey: .imdb)
        rottenTomatoes = try? c.decodeIfPresent(String.self, forKey: .rottenTomatoes)
        metacritic = try? c.decodeIfPresent(String.self, forKey: .metacritic)
    }
}

/// A person as the server stores them — only the name is read here.
private struct NamedPerson: Decodable {
    let name: String
}

/// Decodes an element if it can and records nil if it cannot, so one bad entry
/// in an array costs that entry instead of the array.
private struct FailableDecodable<Value: Decodable>: Decodable {
    let value: Value?
    init(from decoder: Decoder) throws {
        value = try? Value(from: decoder)
    }
}

// MARK: - Watched List

struct WatchedItem: Decodable, Identifiable {
    var id: String { itemId }
    let itemId: String
    let mediaType: String?
    let title: String?
    let posterUrl: String?
}

struct WatchedListResponse: Decodable {
    let items: [WatchedItem]?
}

struct ToggleWatchedResponse: Decodable {
    let success: Bool?
    let watched: Bool?
    let error: String?
}

// MARK: - Watchlist (Letterboxd)

struct WatchlistItem: Decodable, Identifiable {
    var id: String { itemId }
    let itemId: String
    let mediaType: String?
    let title: String?
    let posterUrl: String?
}

struct WatchlistResponse: Decodable {
    let items: [WatchlistItem]?
}

// MARK: - Currently Watching

/// One followed series. `scheduleMessage` is composed server-side — the day of
/// the week is derived from TMDB's next air date in US Central, and doing it in
/// one place is what keeps the web app and this one saying the same sentence.
struct CurrentlyWatchingItem: Decodable, Identifiable {
    var id: String { itemId }
    let itemId: String
    let title: String?
    let posterUrl: String?
    /// airing, all_out, ended, or unknown when the show has never been fetched.
    let state: String?
    let scheduleMessage: String?
    /// Something aired since this user last said they were caught up.
    let hasNewEpisode: Bool?
}

extension CurrentlyWatchingItem {
    /// A copy with the new-episode flag cleared, so the dot can disappear the
    /// moment "Caught up" is tapped rather than after the round trip.
    func markedCaughtUp() -> CurrentlyWatchingItem {
        CurrentlyWatchingItem(
            itemId: itemId,
            title: title,
            posterUrl: posterUrl,
            state: state,
            scheduleMessage: scheduleMessage,
            hasNewEpisode: false
        )
    }
}

struct CurrentlyWatchingResponse: Decodable {
    let items: [CurrentlyWatchingItem]?
}

// MARK: - Letterboxd diary & analytics

/// What the server made of an uploaded export. Every count here comes from the
/// CSVs themselves, so it is available the instant the upload finishes.
struct DiaryImportResponse: Decodable {
    let success: Bool?
    let films: Int?
    let viewings: Int?
    let rated: Int?
    let dated: Int?
    let watchlist: Int?
    let hasDiary: Bool?
    let files: [DiaryImportFile]?
    let error: String?
}

struct DiaryImportFile: Decodable, Identifiable {
    var id: String { name }
    let name: String
    let kind: String
    let rows: Int
}

struct AnalyticsCoverage: Decodable {
    let films: Int
    let resolved: Int
    /// Films still worth looking up. Excludes the ones the film database has
    /// already been asked about and had nothing for.
    let pending: Int
    /// Films that were looked up and could not be matched. Optional so a
    /// payload from an older server still decodes.
    let unmatched: Int?
    /// Saved films from an imported watchlist still waiting on a title search.
    /// They are not history, so no section on this page counts them — but the
    /// same button resolves both, and the id is what puts a saved film on the
    /// real watchlist. Optional so an older server still decodes.
    let pendingWatchlist: Int?

    /// Everything the lookup button still has to do. The button drives on this
    /// rather than on `pending`: someone who imported only a watchlist has no
    /// history to resolve and would otherwise be shown nothing to press.
    var totalPending: Int { pending + (pendingWatchlist ?? 0) }
}

struct AnalyticsSummary: Decodable {
    let films: Int
    let viewings: Int
    let rated: Int
    let meanRating: Double?
    let crowdMean: Double?
    let tasteOffset: Double?
    let comparedOn: Int?
    let runtimeMinutes: Int
    let firstWatched: String?
    let lastWatched: String?
}

struct RatingBucket: Decodable, Identifiable {
    var id: Double { rating }
    let rating: Double
    let films: Int
}

struct RatingYear: Decodable, Identifiable {
    var id: String { year }
    let year: String
    let films: Int
    let meanRating: Double?
}

struct TitleDelta: Decodable, Identifiable {
    var id: String { "\(name)-\(year ?? 0)" }
    let name: String
    let year: Int?
    let rating: Double
    let crowd: Double?
    let delta: Double
}

struct AnalyticsRating: Decodable {
    let histogram: [RatingBucket]
    let mode: RatingBucket?
    let byYear: [RatingYear]
    let hottestTakes: HottestTakes
}

struct HottestTakes: Decodable {
    let above: [TitleDelta]
    let below: [TitleDelta]
}

struct DecadeBucket: Decodable, Identifiable {
    var id: String { decade }
    let decade: String
    let films: Int
    let meanRating: Double?
}

struct LanguageBucket: Decodable, Identifiable {
    var id: String { code }
    let code: String
    let films: Int
}

struct AnalyticsEras: Decodable {
    let decades: [DecadeBucket]
    let lagYearsMedian: Double?
    let languages: [LanguageBucket]
}

struct TagBucket: Decodable, Identifiable {
    var id: String { tag }
    let tag: String
    let films: Int
}

/// Tags — what survives without a watch date and without a rewatch count.
struct AnalyticsCollection: Decodable {
    let topTags: [TagBucket]
}

/// One entry in a ranked dimension — a director, actor, genre, language,
/// decade or tag, with the films behind it.
///
/// `label` is what to show: for most dimensions it equals `name`, but a language
/// arrives as a code the server has already turned into "Japanese".
struct BreakdownEntry: Decodable, Identifiable {
    var id: String { name }
    let name: String
    let label: String
    let films: Int
    let rated: Int
    let meanRating: Double?
    let crowdMean: Double?
    let delta: Double?
    /// How the reader scored it against the crowd, where both are known.
    let crowdDelta: Double?
    /// Endorsements the star rating does not carry: hearts, and returns.
    let liked: Int
    let rewatches: Int

    /// Defaulted so a payload from a server older than these fields still
    /// decodes — the screen loses an ordering, not the page.
    enum CodingKeys: String, CodingKey {
        case name, label, films, rated, meanRating, crowdMean, delta, crowdDelta, liked, rewatches
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        label = try c.decode(String.self, forKey: .label)
        films = try c.decode(Int.self, forKey: .films)
        rated = try c.decode(Int.self, forKey: .rated)
        meanRating = try c.decodeIfPresent(Double.self, forKey: .meanRating)
        crowdMean = try c.decodeIfPresent(Double.self, forKey: .crowdMean)
        delta = try c.decodeIfPresent(Double.self, forKey: .delta)
        crowdDelta = try c.decodeIfPresent(Double.self, forKey: .crowdDelta)
        liked = try c.decodeIfPresent(Int.self, forKey: .liked) ?? 0
        rewatches = try c.decodeIfPresent(Int.self, forKey: .rewatches) ?? 0
    }
}

/// One way of ordering a lens. Named by the server so the two cannot drift, the
/// way the lens list already is.
struct AnalyticsSort: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    /// Orderings that drop unrated entries rather than ranking them as zero —
    /// worth saying on screen, because a name going missing otherwise reads
    /// as a bug.
    let needsRating: Bool

    enum CodingKeys: String, CodingKey { case id, title, needsRating }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        needsRating = try c.decodeIfPresent(Bool.self, forKey: .needsRating) ?? false
    }

    init(id: String, title: String, needsRating: Bool) {
        self.id = id; self.title = title; self.needsRating = needsRating
    }
}

/// The focused dimension: its ranking, and the two ends of it by rating.
struct AnalyticsBreakdown: Decodable {
    let id: String
    let title: String
    let unit: String?
    /// The filter this dimension's entries set when tapped, so drilling in is
    /// just adding a filter. Nil on dimensions that aren't rankable.
    let filterKey: String?
    let total: Int
    let entries: [BreakdownEntry]
    let best: [BreakdownEntry]
    let worst: [BreakdownEntry]
    let needsLookup: Bool
    /// The ordering in force, and how many entries the evidence floor removed —
    /// so the page can say why a name is missing rather than leaving the reader
    /// to wonder whether the import dropped it.
    let sort: String?
    let minFilms: Int?
    let hidden: Int?
}

/// A lens the page can be pointed at. Named by the server so the two can't drift.
struct AnalyticsDimension: Decodable, Identifiable {
    let id: String
    let title: String
    let needsLookup: Bool
}

/// An applied filter, already labelled for a removable chip.
struct AppliedFilter: Decodable, Identifiable, Equatable {
    var id: String { "\(key)=\(value)" }
    let key: String
    let value: String
    let label: String
}

/// One option in a filter picker, with how many films it would leave.
struct FilterOption: Decodable, Identifiable, Equatable {
    var id: String { value }
    let value: String
    let label: String
    let films: Int
}

struct AvailableFilters: Decodable {
    let languages: [FilterOption]
    let genres: [FilterOption]
    let decades: [FilterOption]
    let directors: [FilterOption]
    let cast: [FilterOption]
    let tags: [FilterOption]
    // The server has sent countries since the country lens shipped, and nothing
    // here decoded them — so the filter existed but could only be reached by
    // drilling into the lens, never from the filter sheet.
    let countries: [FilterOption]?
    let writers: [FilterOption]?
    let cinematographers: [FilterOption]?
    let composers: [FilterOption]?
    let studios: [FilterOption]?
    let keywords: [FilterOption]?
    let certifications: [FilterOption]?

    func options(for key: String) -> [FilterOption] {
        switch key {
        case "language": return languages
        case "genre":    return genres
        case "decade":   return decades
        case "director": return directors
        case "actor":    return cast
        case "tag":      return tags
        case "country":  return countries ?? []
        case "writer":   return writers ?? []
        case "cinematographer": return cinematographers ?? []
        case "composer": return composers ?? []
        case "studio":   return studios ?? []
        case "keyword":  return keywords ?? []
        case "certification": return certifications ?? []
        default:         return []
        }
    }
}

struct AnalyticsFilters: Decodable {
    let applied: [AppliedFilter]
    let available: AvailableFilters
}

/// What the filters left, against what the library holds.
struct AnalyticsScope: Decodable {
    let films: Int
    let filmsTotal: Int
    let filtered: Bool
}

/// The top of one dimension, for the overview to point at the rest.
struct AnalyticsHighlight: Decodable, Identifiable {
    let id: String
    let title: String
    let entries: [BreakdownEntry]
}

struct AnalyticsResponse: Decodable {
    let dimension: String
    let dimensions: [AnalyticsDimension]
    /// The ordering in force and every ordering on offer. Carried at payload
    /// level as well as on the breakdown because the overview has no breakdown
    /// of its own and still orders each of its lists by this.
    let sort: String?
    let sorts: [AnalyticsSort]?
    let minFilms: Int?
    let filters: AnalyticsFilters
    let scope: AnalyticsScope
    let coverage: AnalyticsCoverage
    let summary: AnalyticsSummary
    let breakdown: AnalyticsBreakdown?
    let rating: AnalyticsRating?
    let eras: AnalyticsEras?
    let collection: AnalyticsCollection?
    let highlights: [AnalyticsHighlight]?
    /// Genres on two axes — watch count against mean rating — with the medians
    /// that split the plot into four quadrants.
    let quadrant: AnalyticsQuadrant?
    /// Best-rated films with their artwork. No longer drawn on the page — it
    /// feeds the share card, which is where artwork earns its place.
    let mosaic: [MosaicFilm]?
    /// The saved-for-later list against what has actually been watched.
    let watchlist: AnalyticsWatchlist?
    /// Reach, budget, certificate, franchise share and engagement.
    let profile: AnalyticsProfile?
    /// The overview's answers: taste summary, genre scorecard, watchlist picks
    /// and the rest. Overview only; nil from a server that predates it.
    let insights: AnalyticsInsights?
}

/// What the film database can say about a history that the export cannot.
///
/// Each block is optional all the way down: a history whose films are not
/// looked up yet has nothing to put in most of them, and a page with fewer
/// sections reads better than one full of zeroes.
struct AnalyticsProfile: Decodable {
    let reach: ProfileDistribution?
    let scale: ProfileDistribution?
    let certifications: [ProfileBucket]?
    let franchise: ProfileFranchise?
    let engagement: ProfileEngagement?
}

struct ProfileDistribution: Decodable {
    /// Films that had a value at all — the rest of the history had nothing to
    /// place, which the page says rather than implying full coverage.
    let covered: Int
    let buckets: [ProfileBucket]
}

struct ProfileBucket: Decodable, Identifiable {
    var id: String { label }
    let label: String
    let films: Int
    let meanRating: Double?
}

struct ProfileFranchise: Decodable {
    let films: Int
    let resolved: Int
    let share: Double
}

struct ProfileEngagement: Decodable {
    let films: Int
    let liked: Int
    let reviewed: Int
    /// Liked without a score — its own kind of yes.
    let likedUnrated: Int
}

struct AnalyticsQuadrant: Decodable {
    let points: [QuadrantPoint]
    let filmsMedian: Double
    let ratingMedian: Double
}

struct QuadrantPoint: Decodable, Identifiable {
    var id: String { name }
    let name: String
    let films: Int
    let meanRating: Double
}

struct MosaicFilm: Decodable, Identifiable {
    var id: String { "\(name)|\(year ?? 0)" }
    let name: String
    let year: Int?
    let rating: Double
    let posterUrl: String?
}

struct AnalyticsWatchlist: Decodable {
    let saved: Int
    let watched: Int
    let waiting: Int
    let conversion: Double?
    let stillWaiting: [WatchlistFilm]
}

struct WatchlistFilm: Decodable, Identifiable {
    var id: String { "\(name)|\(year ?? 0)" }
    let name: String
    let year: Int?
}

// MARK: Insights

/// What the overview leads with. Every block is optional: the server leaves out
/// any it cannot support from the history it has, rather than sending zeroes.
struct AnalyticsInsights: Decodable {
    let tasteLine: String?
    /// Several true sentences, the first being `tasteLine`; one of them is
    /// about the last few months. Absent from servers that predate it.
    let tasteLines: [String]?
    let genres: InsightGenreScorecard?
    let crowd: InsightCrowd?
    let sureThings: InsightSureThings?
    let blindSpots: [InsightBlindSpot]?
    let picks: InsightPicks?
    let ratingStyle: InsightRatingStyle?
    let genrePairs: InsightGenrePairs?
    let savedVsWatched: InsightSavedVsWatched?
    let services: InsightServices?
    let hiddenThreads: InsightHiddenThreads?
    let genreBests: [InsightGenreBest]?
    let likesVsStars: InsightLikesVsStars?
    let surprises: InsightSurprises?
    let sequels: InsightSequels?
    let facts: [InsightFact]?
    let discover: InsightDiscover?
    let themes: [InsightTheme]?
}

struct InsightGenreScorecard: Decodable {
    let overallSpread: Double?
    let genres: [InsightGenre]
}

struct InsightGenre: Decodable, Identifiable {
    var id: String { name }
    let name: String
    let films: Int
    let rated: Int
    let meanRating: Double?
    /// This genre's average minus the reader's overall average.
    let delta: Double?
    let crowdDelta: Double?
    let spread: Double?
    let highShare: Int?
    /// "split" when ratings in it are spread far wider than usual, "steady"
    /// when far narrower, nil otherwise.
    let pattern: String?
}

struct InsightCrowd: Decodable {
    let offset: Double?
    let comparedOn: Int
    let above: [InsightCrowdEntry]
    let below: [InsightCrowdEntry]
}

struct InsightCrowdEntry: Decodable, Identifiable {
    var id: String { "\(kind)|\(value)" }
    let kind: String
    let filterKey: String
    let value: String
    let label: String
    let films: Int
    let meanRating: Double?
    let crowdMean: Double?
    let delta: Double
}

struct InsightSureThings: Decodable {
    /// The score that counts as a hit: 4, or 4.5 for a generous rater.
    let hitLine: Double
    let people: [InsightPerson]
}

struct InsightPerson: Decodable, Identifiable {
    var id: String { "\(role)|\(value)" }
    let role: String
    let filterKey: String
    let value: String
    let label: String
    let films: Int
    let hits: Int
    let meanRating: Double?
}

struct InsightBlindSpot: Decodable, Identifiable {
    var id: String { "\(kind)|\(value)" }
    let kind: String
    let filterKey: String
    let value: String
    let label: String
    let films: Int
    let meanRating: Double?
    let delta: Double
    let onWatchlist: Int
    let suggestions: [String]
}

struct InsightPicks: Decodable {
    let saved: Int
    /// Watchlist titles with streaming information cached.
    let checked: Int
    let model: InsightModel
    let films: [InsightPick]
    let onYourServices: [InsightPick]
    let strong: Int
}

/// How well the rating guesses did on the reader's own rated films, with the
/// crowd-only guess beside it for comparison.
struct InsightModel: Decodable {
    let films: Int
    let error: Double?
    let baselineError: Double?
}

struct InsightPick: Decodable, Identifiable {
    var id: String { itemId }
    let itemId: String
    let name: String
    let year: Int?
    let posterUrl: String?
    let genres: [String]
    let predicted: Double
    let reasons: [String]
    let streamingOn: [String]
}

struct InsightRatingStyle: Decodable {
    let rated: Int
    let highShare: Int?
    let lowShare: Int?
    let spread: Double?
    let comparedOn: Int
    let aboveCrowd: Int?
    let belowCrowd: Int?
    /// "generous", "tough" or "level" against the crowd.
    let leaning: String?
    let byDecade: [InsightDecade]
    let byRuntime: [ProfileBucket]
}

struct InsightDecade: Decodable, Identifiable {
    var id: String { decade }
    let decade: String
    let films: Int
    let meanRating: Double?
}

struct InsightGenrePairs: Decodable {
    let best: [InsightGenrePair]
    let worst: [InsightGenrePair]
}

struct InsightGenrePair: Decodable, Identifiable {
    var id: String { label }
    let label: String
    let genres: [String]
    let films: Int
    let meanRating: Double?
    let delta: Double
}

struct InsightSavedVsWatched: Decodable {
    let saved: Int
    let watched: Int
    let more: [InsightGenreShare]
    let less: [InsightGenreShare]
    let line: String?
}

struct InsightGenreShare: Decodable, Identifiable {
    var id: String { genre }
    let genre: String
    let savedShare: Int
    let watchedShare: Int
}

struct InsightServices: Decodable {
    let checked: Int
    let nowhere: Int
    let services: [InsightService]
}

struct InsightService: Decodable, Identifiable {
    var id: String { name }
    let name: String
    let watchlist: Int
    let strong: Int
}

struct InsightHiddenThreads: Decodable {
    /// The score a film needed to count as a favourite.
    let line: Double
    let favourites: Int
    let people: [InsightThread]
}

struct InsightThread: Decodable, Identifiable {
    var id: String { "\(role)|\(value)" }
    let role: String
    let filterKey: String
    let value: String
    let label: String
    let favourites: Int
    let films: Int
    let titles: [String]
}

struct InsightFilm: Decodable, Identifiable {
    var id: String { "\(name)|\(year ?? 0)" }
    let name: String
    let year: Int?
    let rating: Double
    let posterUrl: String?
    /// What the rest of the history predicted, on surprises only.
    let expected: Double?
}

struct InsightGenreBest: Decodable, Identifiable {
    var id: String { genre }
    let genre: String
    let name: String
    let year: Int?
    let rating: Double
    let posterUrl: String?
}

struct InsightLikesVsStars: Decodable {
    let guilty: [InsightFilm]
    let unloved: [InsightFilm]
}

struct InsightSurprises: Decodable {
    let above: [InsightFilm]
    let below: [InsightFilm]
}

struct InsightSequels: Decodable {
    let collections: Int
    let originalMean: Double?
    let sequelMean: Double?
    let sequelsWon: Int
    let examples: [InsightSequel]
}

struct InsightSequel: Decodable, Identifiable {
    var id: String { name }
    let name: String
    let original: String
    let originalRating: Double
    let sequelRating: Double?
    let sequels: Int
}

struct InsightFact: Decodable, Identifiable {
    let id: String
    let text: String
}

struct InsightDiscover: Decodable {
    let swipes: Int
    let saved: Int
    let passed: Int
    let passRate: Int?
    let genres: [InsightDiscoverGenre]
}

struct InsightDiscoverGenre: Decodable, Identifiable {
    var id: String { genre }
    let genre: String
    let swipes: Int
    let passRate: Int?
}

struct InsightTheme: Decodable, Identifiable {
    var id: String { value }
    let label: String
    let value: String
    let filterKey: String
    let films: Int
    let meanRating: Double?
    let delta: Double
}

struct ResolveResponse: Decodable {
    let resolved: Int?
    let failed: Int?
    let pending: Int?
}

struct LetterboxdPreviewResponse: Decodable {
    let importType: String?
    let count: Int?
    let items: [[String: AnyCodable]]?
}

// Simple wrapper so we can decode heterogeneous JSON values
struct AnyCodable: Decodable {
    let value: Any
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let s = try? c.decode(String.self) { value = s }
        else if let i = try? c.decode(Int.self) { value = i }
        else { value = "" }
    }
}

struct LetterboxdPreviewItem: Decodable {
    let name: String
    /// Optional because Letterboxd leaves Year blank for a film with no release
    /// date yet — much of what sits at the top of a watchlist. These rows used
    /// to be dropped server-side before the count was taken, so the import lost
    /// titles silently; decoding them as non-optional would put the drop back,
    /// one layer up.
    let year: Int?
}

struct LetterboxdPreviewResult: Decodable {
    let importType: String?
    let count: Int?
    /// Rows with no title at all, which really are unusable.
    let skipped: Int?
    /// Rows kept despite having no year.
    let undated: Int?
    let items: [LetterboxdPreviewItem]
}

/// A row an import could not turn into a film, named so it can be listed.
struct LetterboxdUnresolvedTitle: Decodable, Hashable {
    let name: String
    let year: Int?

    /// "Rashomon (1950)", or just the name when the export left Year blank.
    var label: String {
        guard let year else { return name }
        return "\(name) (\(year))"
    }
}

struct LetterboxdImportResponse: Decodable {
    /// Titles this batch accounted for, whether or not the row was new.
    let matched: Int?
    /// Rows this batch actually created.
    let added: Int?
    /// The title database had nothing under that name.
    let notFound: Int?
    /// The title database did not answer. A different thing entirely, and the
    /// reason a replacing import refuses to finish.
    let unavailable: Int?
    let unusable: Int?
    /// The rows behind `notFound` and `unavailable`. A count alone gives the
    /// reader no way to find the gap in a list of hundreds; these name it.
    let notFoundTitles: [LetterboxdUnresolvedTitle]?
    let unavailableTitles: [LetterboxdUnresolvedTitle]?
    let skippedAlreadyWatched: Int?
    let replaced: Int?
    let finalised: Bool?
    let processed: Int?
}

// Encodable wrapper for heterogeneous JSON values (used in Letterboxd batch import)
struct AnyCodableEnc: Encodable {
    private let _encode: (Encoder) throws -> Void
    init(_ value: some Encodable) { _encode = { try value.encode(to: $0) } }
    func encode(to encoder: Encoder) throws { try _encode(encoder) }
}

// MARK: - Account

struct AccountInfo: Decodable {
    let username: String?
    let email: String?
    let profilePic: String?
}

struct UpdateAccountResponse: Decodable {
    let success: Bool?
    let token: String?
    let error: String?
}

struct SimpleResponse: Decodable {
    let success: Bool?
    let error: String?
}

// MARK: - Person Filmography

/// Who a person page is about, and how it was asked.
///
/// The analytics page knows people by the identity key its lenses group on —
/// `p:<tmdb id>` where the import captured one, `n:<name>` where it did not —
/// and by the lens they were listed under, which is the role to answer in. The
/// detail sheet knows a cast member by their TMDB id and nothing else.
struct PersonRef: Identifiable, Hashable {
    /// What the server is asked for: a bare id, or one of the analytics keys.
    let reference: String
    let name: String
    /// The lens they came from — "director", "writer", "actor" and so on. Nil
    /// asks for everything they have worked on.
    let role: String?

    var id: String { "\(reference)|\(role ?? "")" }

    init(reference: String, name: String, role: String? = nil) {
        self.reference = reference
        self.name = name
        self.role = role
    }

    init(castMember: CastMember) {
        self.init(reference: String(castMember.id), name: castMember.name, role: nil)
    }
}

struct PersonMoviesResponse: Decodable {
    let items: [CatalogItem]
    /// The name the server settled on, which is the answer to an `n:` key that
    /// had to go through search. Nil on a server that predates it.
    let personName: String?
    let personId: Int?
    /// True when the reader has picked no services at all — a different fact
    /// from "nothing of theirs is on the ones you picked".
    let noPlatforms: Bool?
    /// What you have seen of theirs, in the role the page was opened in, with
    /// your rating of each. Nil on a server that predates it.
    let watched: PersonHistory?
}

/// Your films with one person, from your diary: the person page's "You've seen".
struct PersonHistory: Decodable {
    struct Entry: Decodable, Identifiable {
        let name: String
        let year: Int?
        let rating: Double?
        let liked: Bool?
        let posterUrl: String?
        let tmdbId: Int?
        var id: String { tmdbId.map { "movie-\($0)" } ?? "\(name)|\(year ?? 0)" }
    }
    let films: Int
    let rated: Int
    let meanRating: Double?
    let entries: [Entry]
}

// MARK: - Password Reset

struct ForgotPasswordResponse: Decodable {
    let success: Bool?
    let error: String?
}

// MARK: - API Service

final class APIService {
    static let shared = APIService()
    private init() {}

    func get<T: Decodable>(_ path: String, params: [String: String] = [:], token: String? = nil) async throws -> T {
        guard var components = URLComponents(string: API.baseURL + path) else {
            throw APIError.networkError(URLError(.badURL))
        }
        if !params.isEmpty {
            components.queryItems = params.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        guard let url = components.url else { throw APIError.networkError(URLError(.badURL)) }
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpMethod = "GET"
        if let t = token, !t.isEmpty { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        return try await perform(req)
    }

    /// `timeout` is overridable because a Letterboxd export is a few hundred
    /// kilobytes of CSV, and thirty seconds is not enough of a cellular upload.
    func post<T: Decodable>(_ path: String, body: [String: Any], token: String? = nil,
                            timeout: TimeInterval = 30) async throws -> T {
        guard let url = URL(string: API.baseURL + path) else {
            throw APIError.networkError(URLError(.badURL))
        }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let t = token, !t.isEmpty { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await perform(req)
    }

    func put<T: Decodable>(_ path: String, body: [String: Any], token: String? = nil) async throws -> T {
        guard let url = URL(string: API.baseURL + path) else {
            throw APIError.networkError(URLError(.badURL))
        }
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let t = token, !t.isEmpty { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await perform(req)
    }

    func delete<T: Decodable>(_ path: String, token: String? = nil) async throws -> T {
        guard let url = URL(string: API.baseURL + path) else {
            throw APIError.networkError(URLError(.badURL))
        }
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpMethod = "DELETE"
        if let t = token, !t.isEmpty { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        return try await perform(req)
    }

    private func perform<T: Decodable>(_ req: URLRequest) async throws -> T {
        try await performRaw(req).value
    }

    /// Like `perform`, but also hands back the undecoded response bytes so a
    /// caller can persist them for an offline snapshot. Re-decoding the raw
    /// bytes on relaunch is safer than re-encoding a decoded model whose
    /// `Decodable` is hand-written (the catalog's is).
    private func performRaw<T: Decodable>(_ req: URLRequest) async throws -> (value: T, data: Data) {
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw APIError.networkError(error)
        }
        if let http = response as? HTTPURLResponse {
            // 403 as well as 401: the backend answers 403 for a token that fails
            // an authorization check, and treating it as a plain client error
            // left an expired session with no way back to the sign-in screen.
            if http.statusCode == 401 || http.statusCode == 403 { throw APIError.unauthorized }
            if (400...499).contains(http.statusCode) {
                let message = (try? JSONDecoder().decode(GenericResponse.self, from: data))?.error
                throw APIError.clientError(http.statusCode, message)
            }
            if http.statusCode >= 500 { throw APIError.serverError(http.statusCode) }
        }
        do {
            return (try JSONDecoder().decode(T.self, from: data), data)
        } catch {
            throw APIError.decodingError
        }
    }

    /// A GET that also returns the raw bytes, for the one caller that caches
    /// them (the Discover feed). Everything else uses the plain `get`.
    func getWithData<T: Decodable>(_ path: String, params: [String: String] = [:], token: String? = nil) async throws -> (value: T, data: Data) {
        guard var components = URLComponents(string: API.baseURL + path) else {
            throw APIError.networkError(URLError(.badURL))
        }
        if !params.isEmpty {
            components.queryItems = params.map { URLQueryItem(name: $0.key, value: $0.value) }
        }
        guard let url = components.url else { throw APIError.networkError(URLError(.badURL)) }
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpMethod = "GET"
        if let t = token, !t.isEmpty { req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization") }
        return try await performRaw(req)
    }
}

/// One storefront selling a title, and on what terms.
///
/// `tiers` holds "rent", "buy", or both. Kept apart rather than collapsed to a
/// name, because a title you can only purchase was reading as "Rent · Apple TV".
struct PurchaseOffer: Decodable, Hashable {
    let name: String
    let tiers: [String]

    /// The verb that actually applies. Rent wins when a store offers both: it
    /// is the cheaper way in, and the one someone deciding tonight wants.
    var verb: String { tiers.contains("rent") ? "Rent" : "Buy" }
    var label: String { "\(verb) · \(name)" }
}

// MARK: - Discovery

/// One suggestion, and the reason it is being made.
struct DiscoveryCard: Decodable, Identifiable {
    var id: String { itemId }
    let itemId: String
    let title: String
    let year: Int?
    let mediaType: String?
    let posterUrl: String?
    let overview: String?
    let genres: [String]
    let availableOn: [String]
    /// Storefronts, for a suggestion no subscription covers. Optional so a
    /// server that predates VOD still decodes.
    let purchaseOn: [PurchaseOffer]?
    let ratings: CardRatings?
    /// Why this card is here. Not decoration — a recommendation nobody can
    /// interrogate is one nobody can trust, and it is what makes a bad
    /// suggestion forgivable rather than baffling.
    let because: [DiscoveryReason]
    /// 1 = matched on what the catalog already knew; 2 = crew and themes too.
    let tier: Int
    /// The deliberate slice outside the reader's usual, labelled as such.
    let exploration: Bool

    var kind: MediaKind { mediaType == "tv" ? .series : .movie }
}

struct CardRatings: Decodable {
    let imdb: String?
    let rottenTomatoes: String?
    let metacritic: String?
}

struct DiscoveryReason: Decodable, Identifiable {
    var id: String { "\(kind)-\(value)" }
    let kind: String
    let value: String
    let detail: String?
}

/// What the queue was built from, so the screen can be honest about it.
struct DiscoveryProfile: Decodable {
    /// "crowd", "blended" or "diary".
    let basis: String
    let ratedFilms: Int
    let films: Int
    let confidence: String

    var isPersonal: Bool { basis != "crowd" }
}

struct DiscoveryResponse: Decodable {
    let cards: [DiscoveryCard]
    let profile: DiscoveryProfile
    let exhausted: Bool

    private enum CodingKeys: String, CodingKey { case cards, profile, exhausted }

    /// Card by card, so one the app cannot read is dropped on its own.
    ///
    /// The synthesized decoder failed the whole response when any single card
    /// had a field missing or a type it did not expect, and the For You page
    /// showed an error in place of a deck that was nineteen-twentieths fine.
    /// The server adds fields to cards as the recommender grows; this keeps an
    /// older build from going blank the day it does.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let wrapped = try c.decodeIfPresent([FailableDecodable<DiscoveryCard>].self, forKey: .cards) ?? []
        cards = wrapped.compactMap(\.value)
        profile = try c.decode(DiscoveryProfile.self, forKey: .profile)
        exhausted = try c.decodeIfPresent(Bool.self, forKey: .exhausted) ?? false
    }
}

// MARK: - Minimum rating

/// A floor on one rating source. Each source keeps its own scale (IMDb and
/// TMDb out of 10, Rotten Tomatoes and Metacritic out of 100), so the
/// threshold always travels with the source it was set on.
struct RatingFilter: Codable, Equatable, Hashable {
    let source: String   // imdb | rt | metacritic | tmdb
    let value: Double

    var label: String {
        let number = value.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(value)) : String(format: "%.1f", value)
        switch source {
        case "imdb": return "IMDb \(number)+"
        case "rt": return "RT \(number)%+"
        case "metacritic": return "Metacritic \(number)+"
        case "tmdb": return "TMDb \(number)+"
        default: return "\(source) \(number)+"
        }
    }

    var asBody: [String: Any] { ["source": source, "value": value] }

    /// The choices the filter offers, grouped by source.
    static let presets: [(source: String, title: String, options: [RatingFilter])] = [
        ("imdb", "IMDb", [6.5, 7.0, 7.5, 8.0].map { RatingFilter(source: "imdb", value: $0) }),
        ("rt", "Rotten Tomatoes", [60.0, 75.0, 90.0].map { RatingFilter(source: "rt", value: $0) }),
        ("metacritic", "Metacritic", [60.0, 70.0, 80.0].map { RatingFilter(source: "metacritic", value: $0) }),
        ("tmdb", "TMDb", [7.0, 7.5, 8.0].map { RatingFilter(source: "tmdb", value: $0) }),
    ]
}

// MARK: - Tonight

/// What the reader asked for on the Tonight screen, in the server's words.
struct TonightSlate: Codable, Equatable {
    var genres: [String] = []
    var runtime: String = "any"   // any | short | feature | epic
    var crew: String = "any"      // any | solo | date | family | friends
    var tone: String = "any"      // any | light | dark
    var scale: String = "any"     // any | cosy | epic
    var mediaType: String = "all" // all | movie | tv
    var minRating: RatingFilter? = nil

    var asBody: [String: Any] {
        var body: [String: Any] = ["genres": genres, "runtime": runtime, "crew": crew, "tone": tone,
                                   "scale": scale, "mediaType": mediaType]
        if let minRating { body["minRating"] = minRating.asBody }
        return body
    }
}

struct TonightPick: Decodable, Identifiable {
    var id: String { itemId }
    let rank: Int
    let itemId: String
    let title: String
    let year: Int?
    let mediaType: String?
    let posterUrl: String?
    let overview: String?
    let genres: [String]
    let runtime: Int?
    let availableOn: [String]
    let purchaseOn: [PurchaseOffer]?
    /// Why it is here, strongest first. With Ask, the first line is the
    /// model's own sentence about this title.
    let why: [String]
    let hiddenGem: Bool
    let onWatchlist: Bool

    var runtimeText: String? {
        guard let runtime, runtime > 0 else { return nil }
        let h = runtime / 60, m = runtime % 60
        return h > 0 ? "\(h)h \(String(format: "%02d", m))m" : "\(m)m"
    }

    var asCatalogItem: CatalogItem {
        CatalogItem(
            id: itemId, title: title, mediaType: mediaType, year: year, overview: overview,
            posterUrl: posterUrl, genres: genres, availableOn: availableOn, purchaseOn: purchaseOn
        )
    }
}

struct TonightResponse: Decodable {
    let slate: TonightSlate
    let picks: [TonightPick]
    let gems: [TonightPick]
    /// Ask only: the model's one-line read of the request.
    let summary: String?
    /// Ask only: false when the model could not choose and the ranked list
    /// stood in for it.
    let aiPicked: Bool?
    /// Ask only: the request matched nothing as read, so it was widened.
    let loosened: Bool?

    private enum CodingKeys: String, CodingKey { case slate, picks, gems, summary, aiPicked, loosened }

    /// Pick by pick, so one the app cannot read is dropped on its own.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        slate = (try? c.decode(TonightSlate.self, forKey: .slate)) ?? TonightSlate()
        picks = ((try? c.decode([FailableDecodable<TonightPick>].self, forKey: .picks)) ?? []).compactMap(\.value)
        gems = ((try? c.decode([FailableDecodable<TonightPick>].self, forKey: .gems)) ?? []).compactMap(\.value)
        summary = try? c.decode(String.self, forKey: .summary)
        aiPicked = try? c.decode(Bool.self, forKey: .aiPicked)
        loosened = try? c.decode(Bool.self, forKey: .loosened)
    }
}

/// Whether the server can answer in words, and whether this reader said yes.
struct AIStatus: Decodable {
    let configured: Bool
    let consented: Bool
    let available: Bool
    let budgetExhausted: Bool
}

// MARK: - Offline snapshots

/// The last successful response for one screen, kept on disk so it shows
/// instantly on a cold launch and still reads on a plane.
///
/// It is a cache, not a source of truth: a live fetch overwrites it, and it is
/// only ever restored for the exact view it was captured under, tracked by a
/// signature stored alongside the bytes. `Caches` is the right home — every byte
/// here is re-fetchable, so the system is welcome to reclaim it under pressure.
struct JSONSnapshot {
    /// Distinguishes one screen's files from another's.
    let name: String

    private var dir: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
    }
    private var dataURL: URL? { dir?.appendingPathComponent("whatson-\(name).json") }
    private var sigURL: URL? { dir?.appendingPathComponent("whatson-\(name).sig") }

    func save(_ data: Data, signature: String) {
        guard let d = dataURL, let s = sigURL else { return }
        try? data.write(to: d, options: .atomic)
        try? Data(signature.utf8).write(to: s, options: .atomic)
    }

    /// The stored bytes, but only when they were captured under `signature`.
    func load(signature: String) -> Data? {
        guard let d = dataURL, let s = sigURL,
              let sig = try? Data(contentsOf: s),
              String(decoding: sig, as: UTF8.self) == signature else { return nil }
        return try? Data(contentsOf: d)
    }

    func clear() {
        if let d = dataURL { try? FileManager.default.removeItem(at: d) }
        if let s = sigURL { try? FileManager.default.removeItem(at: s) }
    }
}

/// The default Discover response — same services, sort and media type.
enum FeedSnapshot {
    private static let store = JSONSnapshot(name: "feed")
    static func save(_ data: Data, signature: String) { store.save(data, signature: signature) }
    static func load(signature: String) -> Data? { store.load(signature: signature) }
    static func clear() { store.clear() }
}

/// The Currently Watching list as last loaded.
///
/// So a failed request on a bad connection shows the reader their shows with
/// a note, rather than an empty tab that reads as "you follow nothing".
enum CurrentlyWatchingSnapshot {
    private static let store = JSONSnapshot(name: "currently-watching")
    static let signature = "v1"
    static func save(_ data: Data) { store.save(data, signature: signature) }
    static func load() -> Data? { store.load(signature: signature) }
    static func clear() { store.clear() }
}

/// The analytics page, keyed by the lens and filters it was captured under.
///
/// Worth caching more than the feed is: an imported history changes only when
/// the user imports again, yet the page was re-fetched from scratch on every
/// cold launch. Restoring it means the numbers are on screen before the request
/// is sent, and are still there when it cannot be.
enum AnalyticsSnapshot {
    private static let store = JSONSnapshot(name: "analytics")

    /// The whole request, ordered so the same view always signs the same.
    ///
    /// It takes the request rather than the lens and its filters because the
    /// ordering changes what comes back too: signing without it would let a
    /// snapshot taken under one ordering seed a view asking for another, and
    /// the reader would see the wrong list until the response landed.
    static func signature(_ params: [String: String]) -> String {
        params.keys.sorted().map { "\($0)=\(params[$0] ?? "")" }.joined(separator: "&")
    }

    static func save(_ data: Data, signature: String) { store.save(data, signature: signature) }
    static func load(signature: String) -> Data? { store.load(signature: signature) }
    static func clear() { store.clear() }
}
