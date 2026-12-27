//
//  TonightShared.swift
//  WhatsOn
//
// The few things the app and its Home Screen widget both need. This file is
// compiled into both targets, so nothing here may lean on the rest of the app.
//

import Foundation

/// Where the server is. Here rather than in APIModels because the widget calls
/// it too, and two copies of an address is one too many.
enum Backend {
    static let baseURL = "https://streamscore-backend-production.up.railway.app"
}

enum TonightWidgetKind {
    static let tonight = "TonightWidget"
}

/// One title the widget can show, as it keeps it and hands it to the app.
struct TonightTitle: Codable, Equatable, Identifiable {
    var id: String { itemId }
    let itemId: String
    let title: String
    var year: Int?
    var mediaType: String?
    var posterUrl: String?
    var runtime: Int?
    var availableOn: [String] = []
    var why: [String] = []

    init(itemId: String, title: String, year: Int? = nil, mediaType: String? = nil,
         posterUrl: String? = nil, runtime: Int? = nil,
         availableOn: [String] = [], why: [String] = []) {
        self.itemId = itemId
        self.title = title
        self.year = year
        self.mediaType = mediaType
        self.posterUrl = posterUrl
        self.runtime = runtime
        self.availableOn = availableOn
        self.why = why
    }

    /// `/tonight` calls it `itemId`; `/movies` calls it `id`.
    private enum CatalogKeys: String, CodingKey { case id }

    /// Only the id and the title are essential; anything else the server
    /// reshapes costs that field and not the pick.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let own = try? c.decode(String.self, forKey: .itemId) {
            itemId = own
        } else {
            itemId = try decoder.container(keyedBy: CatalogKeys.self).decode(String.self, forKey: .id)
        }
        title = try c.decode(String.self, forKey: .title)
        // Read as a number or as text: the catalog table keeps it as either.
        year = (try? c.decode(Int.self, forKey: .year))
            ?? (try? c.decode(String.self, forKey: .year)).flatMap { Int($0) }
        mediaType = try? c.decode(String.self, forKey: .mediaType)
        posterUrl = try? c.decode(String.self, forKey: .posterUrl)
        runtime = try? c.decode(Int.self, forKey: .runtime)
        availableOn = (try? c.decode([String].self, forKey: .availableOn)) ?? []
        why = (try? c.decode([String].self, forKey: .why)) ?? []
    }
}

// MARK: - Opening a pick in the app

extension TonightTitle {
    /// Carries what the detail sheet needs to draw at once. It fetches the rest.
    var deepLink: URL? {
        var parts = URLComponents()
        parts.scheme = "whatson"
        parts.host = "title"
        var items = [URLQueryItem(name: "id", value: itemId), URLQueryItem(name: "name", value: title)]
        if let year { items.append(URLQueryItem(name: "year", value: String(year))) }
        if let mediaType { items.append(URLQueryItem(name: "type", value: mediaType)) }
        if let posterUrl { items.append(URLQueryItem(name: "poster", value: posterUrl)) }
        if let runtime { items.append(URLQueryItem(name: "runtime", value: String(runtime))) }
        items += availableOn.map { URLQueryItem(name: "on", value: $0) }
        parts.queryItems = items
        return parts.url
    }

    init?(deepLink url: URL) {
        guard url.scheme == "whatson", url.host() == "title",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard let id = value("id"), !id.isEmpty, let name = value("name"), !name.isEmpty else { return nil }
        self.init(
            itemId: id, title: name,
            year: value("year").flatMap { Int($0) },
            mediaType: value("type"),
            posterUrl: value("poster"),
            runtime: value("runtime").flatMap { Int($0) },
            availableOn: items.filter { $0.name == "on" }.compactMap(\.value)
        )
    }
}

// MARK: - Which pick is showing

/// The widget's memory: tonight's list, the title on show, and the ones already
/// turned down today.
///
/// The server ranks the same way every time it is asked, so its first pick would
/// sit on the Home Screen until it was watched. Each day therefore starts at a
/// different place in the list, and holds there until the reader moves it on.
struct TonightState: Codable, Equatable {
    var day = 0
    var titles: [TonightTitle] = []
    var currentId: String?
    var passed: [String] = []
    /// When a button last changed this. The reload that follows a tap only needs
    /// to redraw, not to ask the server again.
    var tappedAt: Date?

    var current: TonightTitle? {
        titles.first { $0.itemId == currentId } ?? titles.first
    }

    /// The rest of the list, in the order the button will reach them.
    var upNext: [TonightTitle] {
        guard let current, let index = titles.firstIndex(of: current) else { return [] }
        return (titles[(index + 1)...] + titles[..<index]).filter { !passed.contains($0.itemId) }
    }

    mutating func begin(day today: Int) {
        guard day != today else { return }
        day = today
        passed = []
        currentId = opening
    }

    /// A fresh list. The title on show stays if it is still in there, so a
    /// refresh never swaps the film someone has just settled on.
    mutating func receive(_ fresh: [TonightTitle]) {
        titles = fresh
        if !fresh.contains(where: { $0.itemId == currentId }) { currentId = opening }
    }

    /// Moves on. False when the list has run out and a new one is needed.
    mutating func advance() -> Bool {
        guard let current else { return false }
        let next = upNext.first
        // The server reads at most 200 exclusions.
        passed = Array((passed + [current.itemId]).suffix(200))
        guard let next else { return false }
        currentId = next.itemId
        return true
    }

    /// Watched, so out of the list. False when that was the last one.
    mutating func remove(_ itemId: String) -> Bool {
        if current?.itemId == itemId { currentId = upNext.first?.itemId }
        titles.removeAll { $0.itemId == itemId }
        return titles.contains { $0.itemId == currentId }
    }

    private var opening: String? {
        titles.isEmpty ? nil : titles[abs(day) % titles.count].itemId
    }
}
