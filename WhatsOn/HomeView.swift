//
//  HomeView.swift
//  WhatsOn
//
// Home, from the redesign's "01 — Discover" frame: a header, one hero pick,
// a row of further picks, and the reader's services. Every title on it comes
// from the For You recommender, so it is never a list nobody asked for.
//

import SwiftUI

struct HomeView: View {
    @Environment(AppState.self) private var app

    /// Opens the Profile tab, where services are managed.
    var onOpenProfile: () -> Void = {}

    @State private var cards: [DiscoveryCard] = []
    @State private var profile: DiscoveryProfile?
    @State private var isLoading = true
    @State private var loadError: String?
    @State private var selected: CatalogItem?
    @State private var showDeck = false
    @State private var showTonight = false

    /// Poster tiles without artwork take one of these, in turn, so a row with
    /// gaps still reads as a row rather than as missing pieces.
    private static let tileTints: [Color] = [.mkViolet, .mkTeal, .mkGold, .mkAccent, .mkBlue]

    private var hero: DiscoveryCard? { cards.first }
    private var rowCards: [DiscoveryCard] { Array(cards.dropFirst().prefix(12)) }

    private var userInitial: String {
        app.username.first.map { String($0).uppercased() } ?? "W"
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header
                    .padding(.horizontal, 22)
                    .padding(.top, 8)

                tonightCard
                    .padding(.horizontal, 18)
                    .padding(.top, 18)

                heroSection
                    .padding(.horizontal, 18)
                    .padding(.top, 14)

                if !rowCards.isEmpty {
                    sectionHeader(
                        profile?.isPersonal == true ? "Because you watched" : "Picked for you",
                        action: "Refresh"
                    ) { Task { await load() } }
                    .padding(.top, 24)

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 14) {
                            ForEach(Array(rowCards.enumerated()), id: \.element.id) { index, card in
                                Button { selected = catalogItem(card) } label: {
                                    PosterTile(
                                        title: card.title,
                                        posterUrl: card.posterUrl,
                                        tint: Self.tileTints[index % Self.tileTints.count]
                                    )
                                }
                                .buttonStyle(ScaleButtonStyle())
                            }
                        }
                        .padding(.horizontal, 22)
                    }
                    .padding(.top, 10)

                    Button { showDeck = true } label: {
                        Label("Swipe through your picks", systemImage: "rectangle.stack")
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(.mkText)
                            .frame(maxWidth: .infinity)
                            .frame(minHeight: 46)
                            .background(Color.mkElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(ScaleButtonStyle())
                    .padding(.horizontal, 22)
                    .padding(.top, 14)
                }

                sectionHeader("Your streaming services", action: "See all", perform: onOpenProfile)
                    .padding(.top, 26)
                servicesRow
                    .padding(.top, 10)
            }
            .padding(.bottom, 24)
        }
        .scrollIndicators(.hidden)
        .refreshable { await load() }
        .task { if cards.isEmpty { await load() } }
        .sheet(item: $selected) { item in
            DetailSheet(movie: item).environment(app)
        }
        .sheet(isPresented: $showTonight) {
            TonightView().environment(app)
        }
        .sheet(isPresented: $showDeck) {
            NavigationStack {
                ZStack {
                    Color.mkBackground.ignoresSafeArea()
                    DiscoveryView().environment(app)
                }
                .navigationTitle("For You")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { showDeck = false }
                    }
                }
            }
            .themedSheet()
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 4) {
                Text(Brand.wordmark.uppercased())
                    .font(.caption.weight(.bold))
                    .tracking(0.8)
                    .foregroundColor(.mkAccent)
                Text("Find your next favorite.")
                    .font(.title2.weight(.bold))
                    .foregroundColor(.mkText)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 12)
            Button(action: onOpenProfile) {
                Circle()
                    .fill(Color.mkViolet)
                    .frame(width: 38, height: 38)
                    .overlay(
                        Text(userInitial)
                            .font(.system(size: 15, weight: .bold))
                            .foregroundColor(.mkText)
                    )
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Profile")
        }
    }

    // MARK: Tonight

    /// The way into Tonight: mood, length and company in, a short list out.
    private var tonightCard: some View {
        Button { showTonight = true } label: {
            HStack(spacing: 14) {
                Image(systemName: "moon.stars.fill")
                    .font(.title2)
                    .foregroundColor(.mkText)
                    .frame(width: 46, height: 46)
                    .background(Color.white.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text("What are we watching tonight?")
                        .font(.headline)
                        .foregroundColor(.mkText)
                        .multilineTextAlignment(.leading)
                    Text("Pick a mood, a length and who's watching")
                        .font(.caption)
                        .foregroundColor(.mkText.opacity(0.8))
                }
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.bold))
                    .foregroundColor(.mkText.opacity(0.8))
            }
            .padding(16)
            .background(
                LinearGradient(colors: [.mkAccent, .mkViolet], startPoint: .topLeading, endPoint: .bottomTrailing),
                in: RoundedRectangle(cornerRadius: 18, style: .continuous)
            )
        }
        .buttonStyle(ScaleButtonStyle())
        .accessibilityHint("Opens Tonight")
    }

    // MARK: Hero

    @ViewBuilder
    private var heroSection: some View {
        if let card = hero {
            Button { selected = catalogItem(card) } label: { HeroCard(card: card) }
                .buttonStyle(ScaleButtonStyle())
        } else if isLoading {
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .fill(Color(hex: "#291C45"))
                .frame(height: 304)
                .overlay(ProgressView().tint(.mkAccent))
        } else {
            VStack(spacing: 10) {
                Image(systemName: loadError == nil ? "sparkles" : "wifi.exclamationmark")
                    .font(.system(size: 34))
                    .foregroundColor(.mkMuted)
                Text(loadError == nil ? "No picks yet" : "Couldn't load your picks")
                    .font(.headline)
                    .foregroundColor(.mkText)
                Text(loadError ?? "Add a few films to your watchlist or import your Letterboxd diary, and picks will appear here.")
                    .font(.footnote)
                    .foregroundColor(.mkMuted)
                    .multilineTextAlignment(.center)
                Button("Try again") { Task { await load() } }
                    .font(.footnote.weight(.semibold))
                    .foregroundColor(.mkAccent)
                    .padding(.top, 2)
            }
            .padding(24)
            .frame(maxWidth: .infinity, minHeight: 220)
            .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        }
    }

    // MARK: Services

    private var servicesRow: some View {
        let platforms = allPlatforms.filter { app.selectedPlatforms.contains($0.key) }
        return ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 16) {
                ForEach(platforms) { platform in
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(Color.mkElevated)
                        .frame(width: 70, height: 42)
                        .overlay(PlatformArtwork(platform: platform, size: 26, cornerRadius: 6))
                        .accessibilityElement()
                        .accessibilityLabel(platform.name)
                }
                if platforms.isEmpty {
                    Button(action: onOpenProfile) {
                        Label("Choose your services", systemImage: "plus")
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(.mkText)
                            .padding(.horizontal, 16)
                            .frame(height: 42)
                            .background(Color.mkElevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 22)
        }
    }

    // MARK: Pieces

    private func sectionHeader(_ title: String, action: String, perform: @escaping () -> Void) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(.title3.weight(.bold))
                .foregroundColor(.mkText)
            Spacer()
            Button(action: perform) {
                Text(action)
                    .font(.footnote.weight(.semibold))
                    .foregroundColor(.mkAccent)
                    .padding(.leading, 16)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 22)
    }

    private func catalogItem(_ card: DiscoveryCard) -> CatalogItem {
        CatalogItem(
            id: card.itemId,
            title: card.title,
            mediaType: card.mediaType,
            year: card.year,
            overview: card.overview,
            posterUrl: card.posterUrl,
            genres: card.genres,
            availableOn: card.availableOn,
            purchaseOn: card.purchaseOn,
            imdbRating: card.ratings?.imdb,
            rottenTomatoesRating: card.ratings?.rottenTomatoes,
            metacriticRating: card.ratings?.metacritic
        )
    }

    // MARK: Networking

    @MainActor private func load() async {
        isLoading = cards.isEmpty
        do {
            let response: DiscoveryResponse = try await APIService.shared.get(
                "/discovery",
                params: [
                    "mediaType": "all",
                    "hideWatched": app.hideWatched ? "true" : "false",
                    "limit": "13",
                ],
                token: app.token
            )
            cards = response.cards
            profile = response.profile
            loadError = nil
        } catch APIError.unauthorized {
            app.logout()
        } catch {
            if !Task.isCancelled {
                loadError = (error as? APIError)?.errorDescription ?? error.localizedDescription
            }
        }
        isLoading = false
    }
}

// MARK: - Hero card

/// The one pick the page leads with: artwork on the right, copy on the left,
/// genres as chips along the foot.
private struct HeroCard: View {
    let card: DiscoveryCard

    private var eyebrow: String {
        let kind = card.mediaType == "tv" ? "SERIES" : "FILM"
        return card.exploration ? "SOMETHING DIFFERENT  •  \(kind)" : "FOR YOU  •  \(kind)"
    }

    /// The first reason the recommender gave, in a sentence. Falls back to the
    /// synopsis when the pick is a popular one with no personal reason.
    private var line: String? {
        if let reason = card.because.first {
            return reason.detail ?? "Because of \(reason.value)"
        }
        return card.overview
    }

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            Color(hex: "#291C45")

            if let url = card.posterUrl.flatMap({ URL(string: $0) }) {
                CachedAsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image):
                        image.resizable().scaledToFill()
                    default:
                        Color.clear
                    }
                }
                .frame(width: 210)
                .frame(maxHeight: .infinity)
                .clipped()
                .mask(
                    LinearGradient(
                        colors: [.clear, .black.opacity(0.85), .black],
                        startPoint: .leading, endPoint: .trailing
                    )
                )
                .frame(maxWidth: .infinity, alignment: .trailing)
            }

            LinearGradient(
                colors: [.clear, Color(hex: "#291C45").opacity(0.9)],
                startPoint: .center, endPoint: .bottom
            )

            VStack(alignment: .leading, spacing: 0) {
                Text(eyebrow)
                    .font(.caption.weight(.bold))
                    .tracking(0.4)
                    .foregroundColor(.mkGold)
                Spacer(minLength: 24)
                Text(card.title.uppercased())
                    .font(.title2.weight(.bold))
                    .foregroundColor(.mkText)
                    .lineLimit(2)
                    .minimumScaleFactor(0.8)
                    .multilineTextAlignment(.leading)
                if let line {
                    Text(line)
                        .font(.caption)
                        .foregroundColor(Color(hex: "#D4CCDE"))
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                        .padding(.top, 6)
                }
                if !card.genres.isEmpty {
                    HStack(spacing: 8) {
                        ForEach(Array(card.genres.prefix(2).enumerated()), id: \.offset) { index, genre in
                            DesignChip(label: genre, selected: index == 0)
                        }
                    }
                    .padding(.top, 14)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(height: 304)
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Shared design pieces

/// The redesign's chip: filled with the accent when selected, the elevated
/// surface when not. 32pt tall, fully rounded.
struct DesignChip: View {
    let label: String
    var selected: Bool = false

    var body: some View {
        Text(label)
            .font(.caption.weight(.medium))
            .foregroundColor(selected ? .mkOnAccent : .mkMuted)
            .lineLimit(1)
            .padding(.horizontal, 18)
            .frame(minHeight: 36)
            .background(selected ? Color.mkAccentFill : Color.mkElevated, in: Capsule())
            // The capsule stays slim; the space above and below it is tappable.
            .padding(.vertical, 4)
            .contentShape(Rectangle())
    }
}

/// A poster with its title set over the lower half, as in the redesign's
/// "Because you watched" and "More like this" rows.
struct PosterTile: View {
    let title: String
    let posterUrl: String?
    var tint: Color = .mkViolet
    var width: CGFloat = 104
    var height: CGFloat = 144

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            tint
            if let url = posterUrl.flatMap({ URL(string: $0) }) {
                CachedAsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let image): image.resizable().scaledToFill()
                    default: Color.clear
                    }
                }
                .frame(width: width, height: height)
                .clipped()
            }
            LinearGradient(
                colors: [.clear, .black.opacity(0.75)],
                startPoint: .center, endPoint: .bottom
            )
            Text(title)
                .font(.subheadline.weight(.bold))
                .foregroundColor(.white)
                .lineLimit(2)
                .multilineTextAlignment(.leading)
                .padding(12)
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}
