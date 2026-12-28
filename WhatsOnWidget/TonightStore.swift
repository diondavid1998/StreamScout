//
//  TonightStore.swift
//  WhatsOnWidget
//
// Where the widget gets its picks and what it remembers between redraws.
//

import Foundation
import Security

enum TonightError: Error { case signedOut, unavailable }

// MARK: - Sign-in

/// Reads the app's own sign-in; never writes it.
///
/// The widget's entitlement names the app's keychain group, so this finds the
/// item `KeychainStore` saved without the app having to move or copy it.
enum AppSession {
    /// The app files the token under its bundle identifier, which is this
    /// extension's with the last part taken off.
    private static var service: String {
        let own = Bundle.main.bundleIdentifier ?? "com.diondavid.streamscout.WhatsOnWidget"
        return own.split(separator: ".").dropLast().joined(separator: ".")
    }

    /// Nil only when there is no sign-in. A locked keychain (before the first
    /// unlock after a restart) throws instead, so it is not read as signed out.
    static func token() throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "auth_token",
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: CFTypeRef?
        switch SecItemCopyMatching(query as CFDictionary, &result) {
        case errSecSuccess:
            guard let data = result as? Data,
                  let token = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !token.isEmpty else { return nil }
            return token
        case errSecItemNotFound:
            return nil
        default:
            throw TonightError.unavailable
        }
    }
}

// MARK: - Memory

enum TonightMemory {
    /// One each, so two widgets set to different lists keep separate places.
    private static func key(_ source: TonightSource) -> String { "tonight_state_\(source.rawValue)" }

    static func load(_ source: TonightSource) -> TonightState {
        guard let data = UserDefaults.standard.data(forKey: key(source)),
              let state = try? JSONDecoder().decode(TonightState.self, from: data) else { return TonightState() }
        return state
    }

    static func save(_ state: TonightState, _ source: TonightSource) {
        UserDefaults.standard.set(try? JSONEncoder().encode(state), forKey: key(source))
    }

    static func clear() {
        for source in TonightSource.allCases { UserDefaults.standard.removeObject(forKey: key(source)) }
    }
}

// MARK: - Server

enum TonightAPI {
    /// One title at a time, so one that cannot be read is dropped on its own.
    private struct Lossy: Decodable {
        let value: TonightTitle?
        init(from decoder: Decoder) throws { value = try? TonightTitle(from: decoder) }
    }
    private struct Picks: Decodable { let picks: [Lossy] }
    private struct Items: Decodable { let items: [Lossy] }

    static func titles(from source: TonightSource, excluding exclude: [String], token: String) async throws -> [TonightTitle] {
        switch source {
        case .watchlist:
            // The same request as the app's Streaming Watchlist: saved titles
            // that are on one of the reader's services now.
            return try await catalog(query: [
                "watchlistOnly": "true", "streamingOnly": "true", "hideWatched": "true",
                "sortBy": "recently_added", "limit": "100",
            ], token: token).filter { !exclude.contains($0.itemId) }
        case .forYou:
            return try await picks(slate: [:], exclude: exclude, token: token)
        }
    }

    /// `/movies`. The first request for a long watchlist is slow, while the
    /// server looks each title up.
    static func catalog(query: [String: String], token: String) async throws -> [TonightTitle] {
        let data = try await send("GET", "/movies", query: query, timeout: 25, token: token)
        guard let response = try? JSONDecoder().decode(Items.self, from: data) else { throw TonightError.unavailable }
        return response.items.compactMap(\.value)
    }

    /// `/tonight`, ranked for the reader.
    static func picks(slate: [String: Any], exclude: [String], token: String) async throws -> [TonightTitle] {
        let data = try await send("POST", "/tonight", body: ["slate": slate, "exclude": exclude], token: token)
        guard let response = try? JSONDecoder().decode(Picks.self, from: data) else { throw TonightError.unavailable }
        return response.picks.compactMap(\.value)
    }

    static func markWatched(_ title: TonightTitle, token: String) async throws {
        var body: [String: Any] = ["itemId": title.itemId, "title": title.title]
        if let mediaType = title.mediaType { body["mediaType"] = mediaType }
        if let posterUrl = title.posterUrl { body["posterUrl"] = posterUrl }
        _ = try await send("POST", "/watched", body: body, token: token)
    }

    /// The poster at the size it is drawn. The server hands out the 500-pixel
    /// one, and a widget has very little memory to decode pictures in.
    static func poster(_ address: String?, width: Int) async -> Data? {
        guard let address, let url = URL(string: address.replacingOccurrences(of: "/w500/", with: "/w\(width)/")),
              let (data, response) = try? await URLSession.shared.data(for: URLRequest(url: url, timeoutInterval: 10)),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    private static func send(_ method: String, _ path: String, query: [String: String] = [:],
                             body: [String: Any]? = nil, timeout: TimeInterval = 15, token: String) async throws -> Data {
        guard var parts = URLComponents(string: Backend.baseURL + path) else { throw TonightError.unavailable }
        if !query.isEmpty { parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        guard let url = parts.url else { throw TonightError.unavailable }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              let status = (response as? HTTPURLResponse)?.statusCode else { throw TonightError.unavailable }
        // Both mean "sign in again", as they do in the app's own client.
        if status == 401 || status == 403 { throw TonightError.signedOut }
        guard (200...299).contains(status) else { throw TonightError.unavailable }
        return data
    }
}

// MARK: - Putting it together

enum Tonight {
    /// Counts local calendar days, so it changes at the reader's own midnight.
    static func dayNumber(_ date: Date) -> Int {
        Calendar.current.ordinality(of: .day, in: .era, for: date) ?? 0
    }

    /// Asks the server for a list that leaves out what was turned down today.
    static func refresh(_ source: TonightSource, token: String) async throws {
        var state = TonightMemory.load(source)
        state.begin(day: dayNumber(.now))
        TonightMemory.save(state, source)

        var fresh = try await TonightAPI.titles(from: source, excluding: state.passed, token: token)
        var startOver = false
        if fresh.isEmpty, !state.passed.isEmpty {
            // Everything has been turned down: begin again rather than go blank.
            fresh = try await TonightAPI.titles(from: source, excluding: [], token: token)
            startOver = true
        }

        // Read again: a button may have been tapped while the server answered.
        state = TonightMemory.load(source)
        if startOver { state.passed = [] }
        state.receive(fresh)
        // The title just turned down may lead the new list. Step past it, or the
        // tap that emptied the old one would look as if it had done nothing.
        if startOver { _ = state.advance() }
        TonightMemory.save(state, source)
    }
}
