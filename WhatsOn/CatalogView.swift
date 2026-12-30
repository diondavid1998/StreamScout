//
//  CatalogView.swift
//  WhatsOn
//
// Discover: the feed, its filter bar, and the tab bar under it.
//

import SwiftUI

// MARK: - Catalog

struct CatalogView: View {
    /// The redesign's five tabs. Explore is the catalog this screen has always
    /// been; the others host the screens that used to sit behind toolbar
    /// buttons (Diary, Profile) or take a tab each (the three lists).
    enum MainTab: String, CaseIterable, Identifiable {
        case home
        case explore
        case diary
        case myList
        case profile

        var id: String { rawValue }
        var label: String {
            switch self {
            case .home: return "Home"
            case .explore: return "Explore"
            case .diary: return "Diary"
            case .myList: return "My List"
            case .profile: return "Profile"
            }
        }
        var systemImage: String {
            switch self {
            case .home: return "house"
            case .explore: return "magnifyingglass"
            case .diary: return "book.closed"
            case .myList: return "heart"
            case .profile: return "person.crop.circle"
            }
        }
        var selectedImage: String {
            switch self {
            case .home: return "house.fill"
            case .explore: return "magnifyingglass"
            case .diary: return "book.closed.fill"
            case .myList: return "heart.fill"
            case .profile: return "person.crop.circle.fill"
            }
        }
    }

    private enum Layout {
        // Tab bar is built from: item height (46) + vertical padding (7*2) + bottom clearance (6)
        static let tabItemHeight: CGFloat = 46
        static let tabBarPadding: CGFloat = 7
        static let tabBarBottomClearance: CGFloat = 6
        static let tabBarHeight: CGFloat = tabItemHeight + tabBarPadding * 2 + tabBarBottomClearance
        static let tabBarBottomMargin: CGFloat = 24
        static let feedBottomGap: CGFloat = 16

        // The tab bar is a solid strip stacked under the content (TabScaffold),
        // not a floating pill over it, so the feed only needs its own gap.
        static var feedBottomInset: CGFloat { feedBottomGap }
    }

    @Environment(AppState.self) private var app
    @State private var mainTab: MainTab = .home
    @Namespace private var tabGlass
    @State private var movies: [CatalogItem] = []
    @State private var meta: CatalogMeta?
    @State private var isLoading = false
    @State private var errorMsg: String?
    @State private var mediaType    = "all"
    @State private var sortBy       = "popularity"
    @State private var page         = 1
    @State private var totalPages   = 1
    @State private var showSettingsView = false
    @State private var showGenrePicker = false
    @State private var showLanguagePicker = false
    @State private var showYearFilter = false
    @State private var genreFilters: Set<String> = []
    /// Which of the reader's services the catalog is narrowed to. Empty means
    /// all of them — the behaviour before this filter existed.
    ///
    /// Settings decides what the catalog *covers*; this decides what it
    /// *shows*. Without the second control, ticking VOD widened the pool to
    /// everything rentable and gave no way to look at it: on a popularity sort
    /// the rentable titles sat below a page of subscription hits, which reads
    /// as them not being there at all.
    @State private var serviceFilters: Set<String> = []
    @State private var showServicePicker = false
    @State private var languageFilters: Set<String> = []
    @State private var yearMin = ""
    @State private var yearMax = ""
    /// A floor on one rating source; nil is no floor.
    @State private var minRating: RatingFilter?
    /// Lives on AppState so it is remembered across launches. On by default.
    private var hideWatched: Bool { app.hideWatched }
    @State private var watchlistOnly = false
    /// Narrows the watchlist view to titles currently streaming on the user's
    /// services. Mutually exclusive with `watchlistOnly`.
    @State private var streamingWatchlistOnly = false
    @State private var selectedDetail: CatalogItem? = nil
    @State private var pollingTask: Task<Void, Never>?
    /// The request for what is on screen now. A new filter cancels it.
    @State private var fetchTask: Task<Void, Never>?
    /// Counts requests, so an answer to an older one is never shown. Without
    /// this, tapping Movies while the All request was still out could end with
    /// the All answer landing last and filling the grid with series.
    @State private var fetchGeneration = 0
    @State private var searchText = ""
    @State private var searchResults: [CatalogItem] = []
    @State private var isSearchActive = false
    @State private var isSearchLoading = false
    @State private var searchTask: Task<Void, Never>?
    @State private var showLogoutAlert = false
    @State private var showAnalytics = false

    static let allGenres: [(key: String, label: String)] = [
        ("Action","Action"), ("Adventure","Adventure"), ("Animation","Animation"),
        ("anime","Anime ✦"), ("Comedy","Comedy"), ("Crime","Crime"),
        ("Documentary","Documentary"), ("Drama","Drama"), ("Fantasy","Fantasy"),
        ("Horror","Horror"), ("Mystery","Mystery"), ("Romance","Romance"),
        ("Science Fiction","Sci-Fi"), ("Thriller","Thriller"), ("Western","Western")
    ]

    var body: some View {
        TabScaffold { tabContent } bar: { dockedTabBar }
        .sheet(isPresented: $showSettingsView) {
            SettingsView().environment(app)
        }
        .sheet(isPresented: $showAnalytics) {
            AnalyticsView().environment(app)
        }
        .sheet(isPresented: $showServicePicker) {
            ServiceFilterSheet(available: app.selectedPlatforms, selected: $serviceFilters) {
                page = 1; reload()
            }
        }
        .sheet(isPresented: $showGenrePicker) {
            GenrePickerSheet(selected: $genreFilters) { page = 1; reload() }
        }
        .sheet(isPresented: $showLanguagePicker) {
            LanguagePickerSheet(selected: $languageFilters, available: app.selectedLanguages) {
                page = 1; reload()
            }
        }
        .sheet(isPresented: $showYearFilter) {
            YearFilterSheet(yearMin: $yearMin, yearMax: $yearMax) { page = 1; reload() }
        }
        .sheet(item: $selectedDetail) { movie in
            DetailSheet(movie: movie).environment(app)
        }
        .task {
            // Show the last snapshot first so the feed is never a blank spinner
            // on a cold launch, then refresh over the top.
            seedFromSnapshot()
            if app.selectedPlatforms.isEmpty { await loadPlatforms() }
            if app.selectedPlatforms.isEmpty { showSettingsView = true; return }
            await fetch()
            startPollingIfNeeded()
        }
        .onChange(of: mainTab) { previous, tab in
            // Services and languages are edited on Profile now, so coming back
            // to the catalog from there is when it may need building afresh.
            if previous == .profile && tab == .explore { page = 1; reload() }
            if tab != .explore {
                isSearchActive = false
                searchTask?.cancel()
                pollingTask?.cancel()
            } else if meta?.refreshing == true {
                startPollingIfNeeded()
            }
        }
        .onChange(of: showSettingsView) { _, open in
            if !open && mainTab == .explore { page = 1; reload() }
        }
        .sensoryFeedback(.selection, trigger: mainTab)
        .onDisappear { pollingTask?.cancel(); searchTask?.cancel() }
        .alert("Log Out", isPresented: $showLogoutAlert) {
            Button("Log Out", role: .destructive) { app.logout() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Are you sure you want to log out?")
        }
    }

    /// The open tab, over the backdrop. The tab bar is laid out by TabScaffold.
    private var tabContent: some View {
        ZStack {
            ambientBackdrop

            VStack(spacing: 0) {
                Group {
                    switch mainTab {
                    case .home:
                        HomeView(onOpenProfile: { select(.profile) }).environment(app)
                    case .explore:
                        VStack(spacing: 0) {
                            topBar.padding(.horizontal, 10).padding(.top, 8).padding(.bottom, 6)
                            searchBar
                            if !isSearchActive { filterBar.padding(.bottom, 8) }
                            discoverContent
                        }
                    case .diary:
                        AnalyticsView(embedded: true).environment(app)
                    case .myList:
                        MyListView().environment(app)
                    case .profile:
                        SettingsView(embedded: true).environment(app)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    var ambientBackdrop: some View {
        MeshGradient(
            width: 3,
            height: 3,
            points: [
                [0.0, 0.0], [0.5, 0.0], [1.0, 0.0],
                [0.0, 0.5], [0.5, 0.5], [1.0, 0.5],
                [0.0, 1.0], [0.5, 1.0], [1.0, 1.0]
            ],
            colors: [
                .mkMeshTopLeading,    .mkMeshTop,    .mkMeshTopTrailing,
                .mkMeshLeading,       .mkMeshCenter, .mkMeshTrailing,
                .mkMeshBottomLeading, .mkMeshBottom, .mkMeshBottomTrailing
            ]
        )
        .ignoresSafeArea()
        .allowsHitTesting(false)
    }

    // MARK: Sub-views

    var discoverContent: some View {
        Group {
            if isSearchActive {
                searchContent
            } else if movies.isEmpty && (isLoading || meta?.refreshing == true) {
                // Spinner only when there is genuinely nothing to show. A seeded
                // snapshot or a previous page stays on screen while a refresh
                // runs — the toolbar's spinning refresh icon signals the reload.
                VStack(spacing: 10) {
                    Spacer()
                    ProgressView().tint(.mkAccent)
                    Text(meta?.refreshing == true && !isLoading
                         ? "Building your catalog… check back in a moment."
                         : "Loading catalog…")
                        .font(.caption).foregroundColor(.mkMuted)
                        .multilineTextAlignment(.center).padding(.horizontal, 40)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if movies.isEmpty && !isLoading {
                if let err = errorMsg {
                    VStack(spacing: 12) {
                        Spacer()
                        // A decorative glyph standing in for a missing screenful, not copy — the
                        // sentence beside it is what carries the meaning and scales. Sized to hold
                        // the empty state together rather than to be read.
                        Image(systemName: "wifi.exclamationmark")
                            .font(.system(size: 40)).foregroundColor(.mkAccent)
                        Text("Couldn't load titles")
                            .font(.title3).bold().foregroundColor(.mkMuted)
                        Text(err).font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                            .multilineTextAlignment(.center).padding(.horizontal, 40)
                        MKButton(label: "Retry", icon: "arrow.clockwise") { reload() }
                            .frame(maxWidth: 180).padding(.top, 4)
                        Spacer()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    emptyState
                }
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        if let m = meta { metaBanner(m).padding(.horizontal, 16) }
                        ForEach(movies) { movie in
                            MovieCardView(movie: movie, onTap: { selectedDetail = movie })
                                .padding(.horizontal, 16)
                        }
                        if totalPages > 1 { paginationBar.padding(.horizontal, 16).padding(.bottom, 24) }
                    }
                    .padding(.top, 12)
                    .padding(.bottom, Layout.feedBottomInset)
                }
                .scrollEdgeEffectStyle(.soft, for: .top)
                .scrollDismissesKeyboard(.immediately)
            }
        }
    }

    /// Explore's header, from the redesign: the screen's name large on the
    /// left, the catalog's refresh on the right.
    var topBar: some View {
        HStack(alignment: .center, spacing: 10) {
            Text("Explore")
                .font(.title.weight(.bold))
                .foregroundColor(.mkText)
            Spacer()
            IconButton(icon: "arrow.clockwise", spinning: isLoading) { reload() }
        }
        .padding(.horizontal, 12)
    }

    func select(_ tab: MainTab) {
        withAnimation(.easeInOut(duration: 0.2)) { mainTab = tab }
    }

    /// The redesign's tab bar: a solid strip on the surface colour under a
    /// hairline, five equal tabs, and a short accent bar over the one that is
    /// selected.
    var dockedTabBar: some View {
        VStack(spacing: 0) {
            Rectangle().fill(Color.mkBorder).frame(height: 1)
            HStack(spacing: 0) {
                ForEach(MainTab.allCases) { tab in
                    let isSelected = mainTab == tab
                    Button { select(tab) } label: {
                        VStack(spacing: 4) {
                            Image(systemName: isSelected ? tab.selectedImage : tab.systemImage)
                                .font(.system(size: 20, weight: .medium))
                                .foregroundStyle(isSelected ? Color.mkAccent : Color.mkMuted)
                                .frame(height: 24)
                            Text(tab.label)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(isSelected ? Color.mkText : Color.mkMuted)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 9)
                        .padding(.bottom, 4)
                        .overlay(alignment: .top) {
                            if isSelected {
                                Capsule()
                                    .fill(Color.mkAccent)
                                    .frame(width: 16, height: 2)
                                    .offset(y: -1)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(tab.label)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
            .padding(.horizontal, 14)
        }
        .background(Color.mkSurface.ignoresSafeArea(edges: .bottom))
        // Five tabs have to fit across the screen, so the labels scale only so
        // far; everything the bar leads to scales the whole way.
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
    }

    /// One glass rail carrying plain chips, rather than a glass surface holding
    /// chips that are each their own glass. Stacked glass cancels itself out —
    /// the layer stops reading as a single floating control.
    var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                Menu {
                    ForEach([("tv","TV Shows"),("movie","Movies"),("all","All Titles"),("documentary","Documentary")], id: \.0) { k, l in
                        Button(l) {
                            mediaType = k; page = 1
                            narrowShownTitles(to: k)
                            reload()
                        }
                    }
                } label: {
                    FilterChip(label: mediaTypeLabel, icon: "tv", active: mediaType != "all")
                }
                Menu {
                    // "Just added" leads: it is the only sort that answers a
                    // question the others cannot — what is here now that was not
                    // last time — and the backend has been recording the answer
                    // in `first_seen_at` since long before anything asked for it.
                    ForEach([("recently_added","Just Added"),("popularity","Popularity"),("tmdb","TMDb"),("imdb","IMDb"),("rotten_tomatoes","Rotten Tomatoes"),("metacritic","Metacritic"),("release_date","Release Date"),("title","A–Z")], id: \.0) { k, l in
                        Button(l) { sortBy = k; page = 1; reload() }
                    }
                } label: {
                    FilterChip(label: sortLabel, icon: "arrow.up.arrow.down", active: sortBy != "popularity")
                }
                Button { showGenrePicker = true } label: {
                    FilterChip(
                        label: genreFilters.isEmpty ? "Genres" : "\(genreFilters.count) Genre\(genreFilters.count == 1 ? "" : "s")",
                        icon: "theatermasks", active: !genreFilters.isEmpty
                    )
                }
                .buttonStyle(ScaleButtonStyle())
                Button { showLanguagePicker = true } label: {
                    FilterChip(
                        label: languageFilters.isEmpty ? "Language" : "\(languageFilters.count) Lang\(languageFilters.count == 1 ? "" : "s")",
                        icon: "globe", active: !languageFilters.isEmpty
                    )
                }
                .buttonStyle(ScaleButtonStyle())
                Button { showYearFilter = true } label: {
                    FilterChip(
                        label: (yearMin.isEmpty && yearMax.isEmpty) ? "Year" : "\(yearMin.isEmpty ? "…" : yearMin)–\(yearMax.isEmpty ? "…" : yearMax)",
                        icon: "calendar", active: !yearMin.isEmpty || !yearMax.isEmpty
                    )
                }
                .buttonStyle(ScaleButtonStyle())
                // A floor on one source. Titles that source has not scored yet
                // are left out while it is on, so the list can be shorter
                // than the catalog until ratings are filled in.
                Menu {
                    Button("Any rating") { minRating = nil; page = 1; reload() }
                    ForEach(RatingFilter.presets, id: \.source) { group in
                        Section(group.title) {
                            ForEach(group.options, id: \.self) { option in
                                Button {
                                    minRating = option; page = 1; reload()
                                } label: {
                                    if minRating == option { Label(option.label, systemImage: "checkmark") }
                                    else { Text(option.label) }
                                }
                            }
                        }
                    }
                } label: {
                    FilterChip(label: minRating?.label ?? "Rating", icon: "star", active: minRating != nil)
                }
                // Always shown. It used to appear only when the phone's own
                // watched list was non-empty, which a history imported from
                // Letterboxd never fills — and with hiding now on by default,
                // a missing chip would hide watched films with no way to show
                // them again.
                Button {
                    app.saveHideWatched(!hideWatched); page = 1; reload()
                } label: {
                    FilterChip(
                        label: hideWatched ? "Hiding Watched" : "Showing Watched",
                        icon: hideWatched ? "eye.slash" : "eye", active: hideWatched, showsChevron: false
                    )
                }
                .buttonStyle(ScaleButtonStyle())
                Button {
                    watchlistOnly.toggle()
                    // The two watchlist views are alternatives, not layers.
                    if watchlistOnly { streamingWatchlistOnly = false }
                    page = 1; reload()
                } label: {
                    FilterChip(
                        label: "From Watchlist",
                        icon: "bookmark.fill", active: watchlistOnly, showsChevron: false
                    )
                }
                .buttonStyle(ScaleButtonStyle())
                if !app.selectedPlatforms.isEmpty {
                    Button {
                        streamingWatchlistOnly.toggle()
                        if streamingWatchlistOnly { watchlistOnly = false }
                        page = 1; reload()
                    } label: {
                        FilterChip(
                            label: "Streaming Watchlist",
                            icon: "antenna.radiowaves.left.and.right", active: streamingWatchlistOnly, showsChevron: false
                        )
                    }
                    .buttonStyle(ScaleButtonStyle())
                }
                if !app.selectedPlatforms.isEmpty {
                    Button { showServicePicker = true } label: {
                        FilterChip(
                            label: serviceFilterLabel,
                            icon: "play.rectangle.on.rectangle",
                            active: !serviceFilters.isEmpty
                        )
                    }
                    .buttonStyle(ScaleButtonStyle())
                }
            }
            .padding(6)
        }
        // A rounded rect rather than a capsule: a capsule's corner arc reaches
        // 8.4pt inward at the first chip's top edge, which sits 6pt in — enough
        // to clip its corner and eat the tap target there. Same reason the tab
        // bar below skips clipShape entirely.
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .padding(.horizontal, 16)
    }

    var emptyState: some View {
        VStack(spacing: 14) {
            Spacer()
            if app.selectedPlatforms.isEmpty {
                Image(systemName: "play.rectangle.on.rectangle").font(.system(size: 44)).foregroundColor(.mkMuted)
                Text("No services selected").font(.title3).bold().foregroundColor(.mkMuted)
                Text("Add your streaming services to see what's available to watch.")
                    .font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                    .multilineTextAlignment(.center).padding(.horizontal, 40)
                MKButton(label: "Add Services", icon: "plus.circle.fill") { showSettingsView = true }
                    .frame(maxWidth: 220).padding(.top, 4)
            } else {
                Image(systemName: "popcorn").font(.system(size: 44)).foregroundColor(.mkMuted)
                Text("No titles found").font(.title3).bold().foregroundColor(.mkMuted)
                Text("Adjust your filters or add streaming services.")
                    .font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                    .multilineTextAlignment(.center).padding(.horizontal, 40)
                MKButton(label: "Edit Services", icon: "gearshape.fill") { showSettingsView = true }
                    .frame(maxWidth: 220).padding(.top, 4)
            }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    func metaBanner(_ m: CatalogMeta) -> some View {
        HStack {
            Text("\(m.visibleCount ?? movies.count) of \(m.resultCount ?? movies.count) titles")
                .font(.caption).foregroundColor(.mkMuted)
            Spacer()
            if m.refreshing == true {
                Label("Syncing", systemImage: "arrow.triangle.2.circlepath")
                    .font(.caption).foregroundColor(.mkAccent)
            }
        }
    }

    var paginationBar: some View {
        HStack(spacing: 12) {
            Button { page = max(1, page - 1); reload() } label: {
                Image(systemName: "chevron.left")
                    .frame(width: 40, height: 40)
                    .background(Color.mkSurface)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .foregroundColor(page == 1 ? .mkMuted.opacity(0.35) : .mkText)
            }
            .disabled(page == 1)

            Text("Page \(page) of \(totalPages)")
                .font(.caption).foregroundColor(.mkMuted).frame(maxWidth: .infinity)

            Button { page = min(totalPages, page + 1); reload() } label: {
                Image(systemName: "chevron.right")
                    .frame(width: 40, height: 40)
                    .background(Color.mkSurface)
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                    .foregroundColor(page == totalPages ? .mkMuted.opacity(0.35) : .mkText)
            }
            .disabled(page == totalPages)
        }
    }

    // MARK: Search

    var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundColor(.mkMuted)
            TextField("Movies, shows, people…", text: $searchText)
                .foregroundColor(.mkText)
                .autocorrectionDisabled()
                .onChange(of: searchText) { _, text in
                    searchTask?.cancel()
                    guard text.count >= 2 else {
                        if text.isEmpty {
                            searchResults = []
                            isSearchActive = false
                            isSearchLoading = false
                            if meta?.refreshing == true { startPollingIfNeeded() }
                        }
                        return
                    }
                    pollingTask?.cancel()
                    isSearchActive = true
                    isSearchLoading = true
                    let captured = text
                    searchTask = Task {
                        try? await Task.sleep(nanoseconds: 500_000_000)
                        guard !Task.isCancelled else { return }
                        await searchCatalog(captured)
                    }
                }
            if !searchText.isEmpty {
                Button {
                    searchText = ""
                    searchResults = []
                    isSearchActive = false
                    isSearchLoading = false
                    searchTask?.cancel()
                    if meta?.refreshing == true { startPollingIfNeeded() }
                } label: {
                    Image(systemName: "xmark.circle.fill").foregroundColor(.mkMuted)
                }
            }
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 48)
        .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(Color.mkBorder, lineWidth: 1)
        )
        .padding(.horizontal, 18)
        .padding(.bottom, 10)
    }

    var searchContent: some View {
        Group {
            if isSearchLoading {
                VStack {
                    Spacer()
                    ProgressView().tint(.mkAccent)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if searchResults.isEmpty {
                VStack(spacing: 8) {
                    Spacer()
                    Image(systemName: "magnifyingglass").font(.system(size: 32)).foregroundColor(.mkMuted.opacity(0.5))
                    Text("No results for \"\(searchText)\"")
                        .font(.subheadline).foregroundColor(.mkMuted)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        ForEach(searchResults) { movie in
                            MovieCardView(movie: movie, onTap: { selectedDetail = movie })
                                .padding(.horizontal, 16)
                        }
                    }
                    .padding(.top, 12).padding(.bottom, Layout.feedBottomInset)
                }
                .scrollDismissesKeyboard(.immediately)
            }
        }
    }

    // MARK: Labels

    var mediaTypeLabel: String {
        switch mediaType {
        case "tv": return "TV Shows"; case "movie": return "Movies"
        case "documentary": return "Documentary"; default: return "All Titles"
        }
    }
    /// Names the narrowing when there is one, counts the services otherwise.
    ///
    /// "Rent" rather than "VOD" when that is the only one left: it is the
    /// question the filter answers, and the three letters are jargon the rest of
    /// the catalog never uses.
    var serviceFilterLabel: String {
        if serviceFilters.isEmpty { return "\(app.selectedPlatforms.count) services" }
        if serviceFilters == [vodPlatformKey] { return "Rent" }
        if serviceFilters.count == 1,
           let key = serviceFilters.first,
           let platform = allPlatforms.first(where: { $0.key == key }) {
            return platform.name
        }
        return "\(serviceFilters.count) services"
    }

    var sortLabel: String {
        switch sortBy {
        case "tmdb": return "TMDb"; case "imdb": return "IMDb"
        case "rotten_tomatoes": return "RT Score"; case "metacritic": return "Metacritic"
        case "release_date": return "Release Date"; case "title": return "A–Z"
        case "recently_added": return "Just Added"
        default: return "Popularity"
        }
    }

    // MARK: Networking

    @MainActor func loadPlatforms() async {
        do {
            let resp: PlatformResponse = try await APIService.shared.get("/platforms", token: app.token)
            app.savePlatforms(resp.platforms)
        } catch {
            // Deliberately quiet, and one of the few that should be: this
            // refreshes a selection the device already has on disk, so failing
            // costs nothing the reader can see or act on. Reporting it would
            // put a banner over a screen that is working fine.
        }
    }

    /// The plain first-page feed a cold launch lands on — no filters, no
    /// watchlist scoping. Only this view is snapshotted for offline, because it
    /// is the only one a relaunch starts from.
    ///
    /// Hide Watched is not a filter here but part of what the feed *is*: it is
    /// remembered and on by default, so it is what a relaunch starts from. As a
    /// disqualifier it would have stopped the snapshot ever being saved.
    private var isDefaultFeedView: Bool {
        page == 1 && genreFilters.isEmpty && languageFilters.isEmpty
            && serviceFilters.isEmpty
            && yearMin.isEmpty && yearMax.isEmpty
            && minRating == nil
            && !watchlistOnly && !streamingWatchlistOnly
    }

    /// Which default view a snapshot belongs to. The feed is specific to the
    /// user's services, sort, media type and whether watched titles are hidden,
    /// so a snapshot captured under one set must never seed another — a feed
    /// showing everything must not open on one that left the watched films out.
    private var feedSignature: String {
        let platforms = app.selectedPlatforms.sorted().joined(separator: ",")
        return "\(platforms)|\(sortBy.isEmpty ? "popularity" : sortBy)|\(mediaType.isEmpty ? "all" : mediaType)|\(hideWatched ? "unseen" : "all")"
    }

    /// Put the last snapshot on screen immediately, before the network answers
    /// — and leave it there if the network never does. A live fetch overwrites
    /// both the view and the snapshot moments later.
    @MainActor func seedFromSnapshot() {
        guard movies.isEmpty, isDefaultFeedView,
              let data = FeedSnapshot.load(signature: feedSignature),
              let cached = try? JSONDecoder().decode(CatalogResponse.self, from: data),
              !cached.catalog.isEmpty else { return }
        movies = cached.catalog
        meta = cached.meta
        totalPages = cached.meta?.totalPages ?? totalPages
    }

    /// Fetches for the current filters, dropping any request still out.
    @MainActor func reload() {
        fetchTask?.cancel()
        fetchTask = Task { await fetch() }
    }

    /// Takes the other type off the grid at once, while the server is asked
    /// for a full page of the one picked.
    @MainActor func narrowShownTitles(to type: String) {
        movies = movies.narrowed(toType: type)
    }

    @MainActor func fetch() async {
        fetchGeneration += 1
        let generation = fetchGeneration
        /// False once a newer request has started or this one was cancelled:
        /// its answer, or its failure, is no longer about what is on screen.
        func stillCurrent() -> Bool { generation == fetchGeneration && !Task.isCancelled }
        isLoading = true; errorMsg = nil
        var params: [String: String] = [
            "page":      String(page),
            "sortBy":    sortBy.isEmpty ? "popularity" : sortBy,
            "mediaType": mediaType.isEmpty ? "all" : mediaType
        ]
        // The narrowed set when the reader has picked one, every service
        // otherwise. The scope the server syncs is built from the *saved*
        // selection either way, so narrowing here filters within a catalog that
        // is already there rather than sending them to a cold one.
        let services = serviceFilters.isEmpty
            ? app.selectedPlatforms
            : app.selectedPlatforms.filter { serviceFilters.contains($0) }
        if !services.isEmpty { params["serviceFilters"] = services.joined(separator: ",") }
        if !genreFilters.isEmpty          { params["genreFilters"]    = genreFilters.joined(separator: ",") }
        if !languageFilters.isEmpty       { params["languageFilters"] = languageFilters.joined(separator: ",") }
        if !yearMin.isEmpty               { params["yearMin"] = yearMin }
        if !yearMax.isEmpty               { params["yearMax"] = yearMax }
        if let minRating {
            params["minRatingSource"] = minRating.source
            params["minRating"] = String(minRating.value)
        }
        // Said explicitly either way. It used to be sent only when the phone's
        // own watched list was non-empty — but a history imported from
        // Letterboxd lives on the server, so a phone that had never marked
        // anything watched sent no filter at all, chip on or not. The server
        // knows the whole history and treats an absent value as off, so an
        // explicit "false" is what lets the reader turn it off.
        params["hideWatched"] = hideWatched ? "true" : "false"
        if watchlistOnly || streamingWatchlistOnly {
            params["watchlistOnly"] = "true"
            if streamingWatchlistOnly { params["streamingOnly"] = "true" }
        }
        do {
            let fetched: (value: CatalogResponse, data: Data) =
                try await APIService.shared.getWithData("/movies", params: params, token: app.token)
            guard stillCurrent() else { return }
            let resp = fetched.value
            let raw = fetched.data
            if let serverError = resp.error, resp.catalog.isEmpty {
                errorMsg = serverError; isLoading = false; return
            }
            movies     = resp.catalog
            meta       = resp.meta
            // An empty shelf because TMDB would not answer is not an empty
            // shelf. Adding a service builds its catalog from nothing, and a
            // refusal partway through used to land as a blank grid that read
            // like "this service has nothing on it".
            if resp.catalog.isEmpty, let syncError = resp.meta?.syncError {
                errorMsg = syncError
            }
            totalPages = resp.meta?.totalPages ?? max(1, Int(ceil(Double(resp.meta?.resultCount ?? 0) / 24.0)))
            // Keep the offline snapshot fresh — only for the default view, and
            // only when it actually returned titles, so a blank page never
            // overwrites a good cache.
            if isDefaultFeedView && !resp.catalog.isEmpty {
                FeedSnapshot.save(raw, signature: feedSignature)
            }
            if meta?.refreshing == true { startPollingIfNeeded() }
        } catch APIError.unauthorized {
            app.logout()
        } catch {
            guard stillCurrent() else { return }
            errorMsg = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
        isLoading = false
    }

    @MainActor func searchCatalog(_ query: String) async {
        do {
            let resp: CatalogResponse = try await APIService.shared.get(
                "/search", params: ["q": query], token: app.token
            )
            // Discard if user has already typed something new
            guard query == searchText else { return }
            searchResults = resp.catalog
        } catch APIError.unauthorized {
            app.logout()
        } catch {
            // Only for the query still on screen — an aborted request for text
            // the reader has already typed past is not a failure they care about.
            guard query == searchText else { return }
            app.report(error: error, whileTrying: "Search")
        }
        isSearchLoading = false
    }

    func startPollingIfNeeded() {
        guard meta?.refreshing == true else { return }
        pollingTask?.cancel()
        pollingTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 8_000_000_000)
                guard !Task.isCancelled else { break }
                await fetch()
                if meta?.refreshing != true { break }
            }
        }
    }
}


extension Array where Element == CatalogItem {
    /// The titles of one type, as the server filters them: "movie", "tv" or
    /// "documentary" (by genre). Anything else keeps them all.
    func narrowed(toType type: String) -> [CatalogItem] {
        switch type {
        case "movie", "tv": return filter { $0.mediaType == type }
        case "documentary": return filter { $0.genres?.contains("Documentary") == true }
        default: return self
        }
    }
}

/// The main screen: the open tab above, the tab bar below.
///
/// The bar is stacked under the tab, not set as a safe-area inset over it. An
/// inset only reaches views that read it, and a tab with a NavigationStack of
/// its own (Profile, Diary) doesn't, so its scrolling ran on under the bar and
/// the last rows, Profile's Save Services button among them, could not be
/// reached. Stacked, no tab can draw under the bar at all. The bar is solid, so
/// nothing was meant to show through it.
struct TabScaffold<Content: View, Bar: View>: View {
    @ViewBuilder var content: Content
    @ViewBuilder var bar: Bar

    var body: some View {
        VStack(spacing: 0) {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            bar
        }
    }
}
