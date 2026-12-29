//
//  TonightView.swift
//  WhatsOn
//
// Tonight: "what should we watch?" answered from the reader's own services.
// A slate of genre, running time, who's watching and mood works with no AI at
// all; "Describe your night" lets Claude Haiku read a sentence into the same
// slate and choose among what it finds.
//

import SwiftUI

struct TonightView: View {
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss

    @State private var slate = TonightSlate()
    @State private var askText = ""
    @State private var aiStatus: AIStatus?
    @State private var isTurningOnAI = false

    @State private var response: TonightResponse?
    @State private var lastWasAsk = false
    @State private var showGems = false
    @State private var isLoading = false
    @State private var errorMessage: String?
    /// Titles turned down or already shown, so "More picks" brings new ones.
    @State private var exclude: Set<String> = []
    @State private var selected: CatalogItem?
    @FocusState private var askFocused: Bool

    /// A short list for a sheet that already has a lot on it; Explore offers
    /// the full set.
    private static let ratingChoices: [RatingFilter] = [
        RatingFilter(source: "imdb", value: 7), RatingFilter(source: "imdb", value: 8),
        RatingFilter(source: "rt", value: 75), RatingFilter(source: "rt", value: 90),
        RatingFilter(source: "metacritic", value: 70),
    ]

    private static let genreChoices: [(key: String, label: String)] = [
        ("Action", "Action"), ("Adventure", "Adventure"), ("Animation", "Animation"),
        ("Comedy", "Comedy"), ("Crime", "Crime"), ("Documentary", "Documentary"),
        ("Drama", "Drama"), ("Family", "Family"), ("Fantasy", "Fantasy"),
        ("Horror", "Horror"), ("Mystery", "Mystery"), ("Romance", "Romance"),
        ("Science Fiction", "Sci-Fi"), ("Thriller", "Thriller"), ("War", "War"),
        ("Western", "Western"),
    ]

    var body: some View {
        NavigationStack {
            ZStack {
                Color.mkBackground.ignoresSafeArea()
                if let response {
                    results(response)
                } else {
                    form
                }
            }
            .navigationTitle("Tonight")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if response != nil {
                        Button {
                            withAnimation { response = nil; errorMessage = nil }
                        } label: {
                            Label("Change", systemImage: "slider.horizontal.3")
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .themedSheet()
        .task { await loadAIStatus() }
        .sheet(item: $selected) { item in
            DetailSheet(movie: item).environment(app)
        }
    }

    // MARK: Form

    private var form: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                askCard

                slateSection("Watching") {
                    chips([("all", "Anything"), ("movie", "A film"), ("tv", "A series")], value: $slate.mediaType)
                }
                slateSection("Running time") {
                    chips([("any", "Any"), ("short", "Short · under 90m"), ("feature", "Feature · ~2h"), ("epic", "Epic · 2½h+")],
                          value: $slate.runtime)
                }
                slateSection("Who's watching") {
                    chips([("any", "Anyone"), ("solo", "Solo"), ("date", "Date"), ("family", "Family"), ("friends", "Friends")],
                          value: $slate.crew)
                }
                slateSection("Mood") {
                    VStack(alignment: .leading, spacing: 10) {
                        chips([("light", "Light-hearted"), ("dark", "Dark")], value: $slate.tone, allowNone: true)
                        chips([("cosy", "Cosy & close"), ("epic", "Big & epic")], value: $slate.scale, allowNone: true)
                    }
                }
                slateSection("Minimum rating") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            Button { slate.minRating = nil } label: {
                                DesignChip(label: "Any", selected: slate.minRating == nil)
                            }
                            .buttonStyle(.plain)
                            ForEach(Self.ratingChoices, id: \.self) { option in
                                Button {
                                    slate.minRating = slate.minRating == option ? nil : option
                                } label: {
                                    DesignChip(label: option.label, selected: slate.minRating == option)
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(slate.minRating == option ? .isSelected : [])
                            }
                        }
                    }
                }
                slateSection("Genre") {
                    FlowChips(
                        items: Self.genreChoices,
                        selected: Set(slate.genres)
                    ) { key in
                        if let i = slate.genres.firstIndex(of: key) { slate.genres.remove(at: i) }
                        else { slate.genres.append(key) }
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundColor(.mkAccent)
                }

                HStack(spacing: 12) {
                    Button { Task { await runSlate(surprise: false) } } label: {
                        Text("Find picks")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(.mkOnAccent)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .background(Color.mkAccentFill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    Button { Task { await runSlate(surprise: true) } } label: {
                        Label("Surprise me", systemImage: "dice")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(.mkText)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .background(Color.mkElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                }
                .buttonStyle(ScaleButtonStyle())
                .disabled(isLoading)
                .overlay { if isLoading { ProgressView().tint(.mkText) } }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    @ViewBuilder
    private var askCard: some View {
        if let status = aiStatus, status.configured {
            VStack(alignment: .leading, spacing: 10) {
                Label("Describe your night", systemImage: "sparkles")
                    .font(.headline)
                    .foregroundColor(.mkText)

                if !status.consented {
                    Text("Type what you're in the mood for and Claude Haiku picks from what's on your services. Only your sentence and the titles are sent — never your account or history.")
                        .font(.footnote)
                        .foregroundColor(.mkMuted)
                    Button {
                        Task { await turnOnAI() }
                    } label: {
                        Text(isTurningOnAI ? "Turning on…" : "Turn on AI picks")
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(.mkOnAccent)
                            .padding(.horizontal, 16)
                            .frame(minHeight: 36)
                            .background(Color.mkAccentFill, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isTurningOnAI)
                } else if status.budgetExhausted {
                    Text("AI picks are paused until next month. The slate below still works.")
                        .font(.footnote)
                        .foregroundColor(.mkMuted)
                } else {
                    HStack(spacing: 8) {
                        TextField("Something tense, not horror, under two hours…", text: $askText, axis: .vertical)
                            .lineLimit(1...3)
                            .focused($askFocused)
                            .submitLabel(.go)
                            .onSubmit { Task { await runAsk() } }
                            .foregroundColor(.mkText)
                        Button {
                            Task { await runAsk() }
                        } label: {
                            Image(systemName: "arrow.up.circle.fill")
                                .font(.title2)
                                .foregroundColor(askText.trimmingCharacters(in: .whitespaces).isEmpty ? .mkMuted : .mkAccent)
                        }
                        .buttonStyle(.plain)
                        .disabled(isLoading || askText.trimmingCharacters(in: .whitespaces).isEmpty)
                        .accessibilityLabel("Ask")
                    }
                    .padding(12)
                    .background(Color.mkBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Color.mkBorder, lineWidth: 1))
                }
            }
            .padding(16)
            .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
    }

    private func slateSection<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title.uppercased())
                .font(.caption.weight(.semibold))
                .tracking(0.6)
                .foregroundColor(.mkMuted)
            content()
        }
    }

    /// One choice from a row. With `allowNone`, tapping the selected chip
    /// clears it back to "any" — mood is optional, the rest always has one.
    private func chips(_ options: [(String, String)], value: Binding<String>, allowNone: Bool = false) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(options, id: \.0) { key, label in
                    Button {
                        if allowNone && value.wrappedValue == key { value.wrappedValue = "any" }
                        else { value.wrappedValue = key }
                    } label: {
                        DesignChip(label: label, selected: value.wrappedValue == key)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(value.wrappedValue == key ? .isSelected : [])
                }
            }
        }
    }

    // MARK: Results

    private func results(_ response: TonightResponse) -> some View {
        let list = showGems ? response.gems : response.picks
        return ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text(headline(response))
                    .font(.footnote)
                    .foregroundColor(.mkMuted)

                HStack(spacing: 8) {
                    Button { showGems = false } label: { DesignChip(label: "All picks", selected: !showGems) }
                    Button { showGems = true } label: {
                        DesignChip(label: "Hidden gems · \(response.gems.count)", selected: showGems)
                    }
                }
                .buttonStyle(.plain)

                if list.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: showGems ? "sparkle.magnifyingglass" : "film.stack")
                            .font(.system(size: 34)).foregroundColor(.mkMuted)
                        Text(showGems ? "No hidden gems in this slate" : "Nothing fits that tonight")
                            .font(.headline).foregroundColor(.mkText)
                        Text("Try loosening the running time or the genres.")
                            .font(.footnote).foregroundColor(.mkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 40)
                } else {
                    ForEach(Array(list.enumerated()), id: \.element.id) { index, pick in
                        PickRow(rank: index + 1, pick: pick) {
                            selected = pick.asCatalogItem
                        } onNotForMe: {
                            Task { await notForMe(pick) }
                        }
                    }
                }

                if !lastWasAsk {
                    Button { Task { await morePicks() } } label: {
                        Label("More picks", systemImage: "arrow.clockwise")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(.mkText)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .background(Color.mkElevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(ScaleButtonStyle())
                    .disabled(isLoading)
                    .padding(.top, 4)
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
        }
        .refreshable { await morePicks() }
    }

    private func headline(_ response: TonightResponse) -> String {
        if let summary = response.summary, !summary.isEmpty { return summary }
        var parts: [String] = []
        let s = response.slate
        if s.tone == "light" { parts.append("Light-hearted") }
        if s.tone == "dark" { parts.append("Dark") }
        if s.scale == "cosy" { parts.append("Cosy") }
        if s.scale == "epic" { parts.append("Epic") }
        switch s.runtime {
        case "short": parts.append("under 90 minutes")
        case "feature": parts.append("about two hours")
        case "epic": parts.append("2½ hours or more")
        default: break
        }
        if s.crew != "any" { parts.append("for \(s.crew)") }
        if !s.genres.isEmpty { parts.append(s.genres.joined(separator: ", ")) }
        let base = parts.isEmpty ? "The best of your services tonight" : parts.joined(separator: " · ")
        return response.loosened == true ? "\(base) — widened, nothing matched exactly" : base
    }

    // MARK: Networking

    @MainActor private func loadAIStatus() async {
        aiStatus = try? await APIService.shared.get("/ai/status", token: app.token)
    }

    @MainActor private func turnOnAI() async {
        isTurningOnAI = true
        do {
            aiStatus = try await APIService.shared.post("/ai/consent", body: [:], token: app.token)
        } catch {
            app.report(error: error, whileTrying: "Turning on AI picks")
        }
        isTurningOnAI = false
    }

    @MainActor private func runSlate(surprise: Bool) async {
        exclude = []
        await fetchSlate(surprise: surprise)
    }

    @MainActor private func fetchSlate(surprise: Bool) async {
        isLoading = true
        errorMessage = nil
        do {
            let result: TonightResponse = try await APIService.shared.post(
                "/tonight",
                body: [
                    "slate": slate.asBody,
                    "surprise": surprise,
                    "hideWatched": app.hideWatched,
                    "exclude": Array(exclude),
                ],
                token: app.token
            )
            lastWasAsk = false
            showGems = false
            withAnimation { response = result }
        } catch APIError.unauthorized {
            app.logout()
        } catch {
            errorMessage = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
        isLoading = false
    }

    @MainActor private func runAsk() async {
        let text = askText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        askFocused = false
        isLoading = true
        errorMessage = nil
        do {
            let result: TonightResponse = try await APIService.shared.post(
                "/tonight/ask",
                body: ["text": text, "hideWatched": app.hideWatched, "exclude": Array(exclude)],
                token: app.token,
                timeout: 60
            )
            // The slate it understood replaces the form, so "Change" shows
            // what was read and the reader can adjust it by hand.
            slate = result.slate
            lastWasAsk = true
            showGems = false
            withAnimation { response = result }
        } catch APIError.unauthorized {
            app.logout()
        } catch {
            errorMessage = "Couldn't answer that just now. The slate below still works."
            await loadAIStatus()
        }
        isLoading = false
    }

    @MainActor private func morePicks() async {
        if let response { exclude.formUnion(response.picks.map(\.itemId)) }
        await fetchSlate(surprise: false)
    }

    /// Off the list now, and remembered: a pass on the swipe deck, so it
    /// stays out of Tonight and teaches For You the same thing.
    @MainActor private func notForMe(_ pick: TonightPick) async {
        exclude.insert(pick.itemId)
        if let current = response {
            withAnimation {
                response = current.removing(pick.itemId)
            }
        }
        do {
            let _: GenericResponse = try await APIService.shared.post(
                "/discovery/swipe",
                body: [
                    "itemId": pick.itemId,
                    "direction": "left",
                    "genres": pick.genres,
                    "mediaType": pick.mediaType ?? "movie",
                    "title": pick.title,
                    "posterUrl": pick.posterUrl ?? "",
                ],
                token: app.token
            )
        } catch {
            app.report(error: error, whileTrying: "Passing on that")
        }
    }
}

private extension TonightResponse {
    func removing(_ itemId: String) -> TonightResponse {
        TonightResponse(
            slate: slate,
            picks: picks.filter { $0.itemId != itemId },
            gems: gems.filter { $0.itemId != itemId },
            summary: summary, aiPicked: aiPicked, loosened: loosened
        )
    }
}

extension TonightResponse {
    init(slate: TonightSlate, picks: [TonightPick], gems: [TonightPick],
         summary: String?, aiPicked: Bool?, loosened: Bool?) {
        self.slate = slate
        self.picks = picks
        self.gems = gems
        self.summary = summary
        self.aiPicked = aiPicked
        self.loosened = loosened
    }
}

// MARK: - Pick row

private struct PickRow: View {
    let rank: Int
    let pick: TonightPick
    let onOpen: () -> Void
    let onNotForMe: () -> Void

    private var whereToWatch: String? {
        if let service = pick.availableOn.first { return "On \(service)" }
        if let offer = pick.purchaseOn?.first { return offer.label }
        return nil
    }

    private var meta: String {
        var parts: [String] = []
        if let year = pick.year { parts.append(String(year)) }
        if let runtime = pick.runtimeText { parts.append(runtime) }
        parts.append(pick.mediaType == "tv" ? "Series" : "Film")
        return parts.joined(separator: " · ")
    }

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Text("\(rank)")
                .font(.title2.weight(.heavy))
                .foregroundColor(rank == 1 ? .mkAccent : .mkMuted)
                .frame(width: 26, alignment: .leading)

            Button(action: onOpen) {
                PosterTile(title: "", posterUrl: pick.posterUrl, tint: .mkElevated, width: 70, height: 104)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open \(pick.title)")

            VStack(alignment: .leading, spacing: 5) {
                Button(action: onOpen) {
                    Text(pick.title)
                        .font(.headline)
                        .foregroundColor(.mkText)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.plain)

                Text(meta)
                    .font(.caption)
                    .foregroundColor(.mkMuted)

                ForEach(Array(pick.why.enumerated()), id: \.offset) { index, line in
                    Text(line)
                        .font(.caption)
                        .foregroundColor(index == 0 ? .mkText : .mkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                HStack(spacing: 8) {
                    if let whereToWatch {
                        Text(whereToWatch)
                            .font(.caption.weight(.semibold))
                            .foregroundColor(.mkTeal)
                    }
                    if pick.hiddenGem {
                        Text("Hidden gem")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(.mkGold)
                    }
                    Spacer(minLength: 0)
                    Button(action: onNotForMe) {
                        Label("Not for me", systemImage: "hand.thumbsdown")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(.mkMuted)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.top, 2)
            }
        }
        .padding(14)
        .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

// MARK: - Wrapping chips

/// Multi-select chips that wrap onto as many lines as they need.
private struct FlowChips: View {
    let items: [(key: String, label: String)]
    let selected: Set<String>
    let toggle: (String) -> Void

    var body: some View {
        WrapLayout(spacing: 8, lineSpacing: 0) {
            ForEach(items, id: \.key) { item in
                Button { toggle(item.key) } label: {
                    DesignChip(label: item.label, selected: selected.contains(item.key))
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(selected.contains(item.key) ? .isSelected : [])
            }
        }
    }
}

/// Lays children out left to right, starting a new line when one is full.
private struct WrapLayout: Layout {
    var spacing: CGFloat = 8
    var lineSpacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, lineHeight: CGFloat = 0, maxX: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width {
                y += lineHeight + lineSpacing
                x = 0
                lineHeight = 0
            }
            x += size.width + spacing
            maxX = max(maxX, x - spacing)
            lineHeight = max(lineHeight, size.height)
        }
        return CGSize(width: proposal.width ?? maxX, height: y + lineHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, lineHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                y += lineHeight + lineSpacing
                x = bounds.minX
                lineHeight = 0
            }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            lineHeight = max(lineHeight, size.height)
        }
    }
}
