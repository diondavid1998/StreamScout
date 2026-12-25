import SwiftUI
import Charts

/// The overview's answers, drawn from the server's `insights` block.
///
/// The old overview was counts and top lists, and left the reader to work out
/// what they meant. Each card here answers one question instead — which genres
/// you rate above your own average, where you part from the crowd, what on your
/// watchlist fits — and the server has already done the arithmetic, so a card
/// only lays it out. Every card is optional: the server leaves out any block the
/// history is too thin to support, and the card goes with it.
struct InsightsSections: View {
    let insights: AnalyticsInsights
    let summary: AnalyticsSummary
    /// Narrow the page to one value of a filter, as tapping a lens row does.
    let onFilter: (_ key: String, _ value: String) -> Void
    /// Open a person's work, as tapping a name in a people lens does.
    let onPerson: (PersonRef) -> Void
    /// Open a watchlist film's detail sheet.
    let onFilm: (CatalogItem) -> Void

    // See AnalyticsView: reading the manager is what redraws the charts when
    // the palette changes.
    @State private var theme = ThemeManager.shared
    /// Whether "What to watch next" shows only what is on the reader's
    /// services, which is the question on a given evening.
    @State private var onServicesOnly = true
    /// Which taste sentence is showing. Nil until tapped: the card then starts
    /// on today's, so it reads differently from one day to the next.
    @State private var tasteIndex: Int?

    private var palette: AppTheme { theme.current }
    private static let over = Color(hex: "#2E9E6B")
    private static let under = Color(hex: "#C4562F")

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            // In the order the questions were ranked: the core answers first,
            // then the ones worth a look, then the ones for fun.
            Group {
                if let lines = insights.tasteLines, !lines.isEmpty {
                    tasteLineCard(lines)
                } else if let line = insights.tasteLine {
                    tasteLineCard([line])
                }
                if let genres = insights.genres, !genres.genres.isEmpty { genreScorecard(genres) }
                if let crowd = insights.crowd { crowdCard(crowd) }
                if let sure = insights.sureThings, !sure.people.isEmpty { sureThingsCard(sure) }
                if let picks = insights.picks, !picks.films.isEmpty { picksCard(picks) }
                if let spots = insights.blindSpots, !spots.isEmpty { blindSpotsCard(spots) }
                if let style = insights.ratingStyle { ratingStyleCard(style) }
            }
            Group {
                if let facts = insights.facts, !facts.isEmpty { factsCard(facts) }
                if let pairs = insights.genrePairs { pairsCard(pairs) }
                if let threads = insights.hiddenThreads, !threads.people.isEmpty { threadsCard(threads) }
                if let services = insights.services, !services.services.isEmpty { servicesCard(services) }
                if let saved = insights.savedVsWatched { savedCard(saved) }
            }
            Group {
                if let bests = insights.genreBests, !bests.isEmpty { bestsCard(bests) }
                if let surprises = insights.surprises { surprisesCard(surprises) }
                if let likes = insights.likesVsStars { likesCard(likes) }
                if let sequels = insights.sequels { sequelsCard(sequels) }
                if let themes = insights.themes, !themes.isEmpty { themesCard(themes) }
                if let discover = insights.discover, !discover.genres.isEmpty { discoverCard(discover) }
            }
        }
    }

    // MARK: Taste in a sentence

    private func tasteLineCard(_ lines: [String]) -> some View {
        let count = lines.count
        let today = Calendar.current.ordinality(of: .day, in: .year, for: Date()) ?? 0
        let index = ((tasteIndex ?? today) % count + count) % count
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("YOUR TASTE IN A SENTENCE")
                    .font(.caption2.weight(.bold)).tracking(0.7)
                    .foregroundColor(.mkMuted)
                Spacer()
                if count > 1 {
                    Label("\(index + 1) of \(count)", systemImage: "arrow.right")
                        .labelStyle(.titleAndIcon)
                        .font(.caption2.weight(.semibold))
                        .foregroundColor(palette.accent)
                }
            }
            Text(lines[index])
                .font(.body.weight(.medium))
                .foregroundColor(.mkText)
                .fixedSize(horizontal: false, vertical: true)
                .id(index)
                .transition(.opacity)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            guard count > 1 else { return }
            withAnimation(.easeInOut(duration: 0.2)) { tasteIndex = index + 1 }
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint(count > 1 ? "Tap for another" : "")
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(palette.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(palette.accent.opacity(0.35), lineWidth: 1)
        )
    }

    // MARK: Genre scorecard

    private func genreScorecard(_ card: InsightGenreScorecard) -> some View {
        let scale = max(card.genres.compactMap { genre in genre.delta.map { abs($0) } }.max() ?? 1, 0.5)
        return VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Your genres", note: summary.meanRating.map { "vs your \(stars($0)) average" })
            rowsCard(card.genres) { genre in
                Button { onFilter("genre", genre.name) } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(genre.name).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                            Text(genreDetail(genre)).font(.caption).foregroundColor(.mkMuted).lineLimit(1)
                        }
                        Spacer(minLength: 8)
                        deltaBar(genre.delta, scale: scale)
                        deltaText(genre.delta)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            caption("Each bar is that genre's average against your overall one. Tap a genre to narrow the page to it.")
        }
    }

    private func genreDetail(_ genre: InsightGenre) -> String {
        var parts = ["\(genre.films) film\(genre.films == 1 ? "" : "s")"]
        if let mean = genre.meanRating { parts.append(stars(mean)) }
        switch genre.pattern {
        case "split": parts.append("splits you")
        case "steady": parts.append("steady")
        default: break
        }
        return parts.joined(separator: " · ")
    }

    // MARK: You vs the crowd

    private func crowdCard(_ crowd: InsightCrowd) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("You vs the crowd", note: crowd.offset.map { "usually \(signedStars($0))" })
            if !crowd.above.isEmpty {
                subheader("You rate higher")
                rowsCard(crowd.above) { crowdRow($0) }
            }
            if !crowd.below.isEmpty {
                subheader("You rate lower")
                rowsCard(crowd.below) { crowdRow($0) }
            }
            caption("Your average against the crowd's for the same films, over \(crowd.comparedOn) films with a crowd score.")
        }
    }

    private func crowdRow(_ entry: InsightCrowdEntry) -> some View {
        Button {
            if PERSON_LENSES.contains(entry.filterKey) {
                onPerson(PersonRef(reference: entry.value, name: entry.label, role: entry.filterKey))
            } else {
                onFilter(entry.filterKey, entry.value)
            }
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.label).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                    Text(crowdDetail(entry)).font(.caption).foregroundColor(.mkMuted).lineLimit(1)
                }
                Spacer(minLength: 8)
                deltaText(entry.delta)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func crowdDetail(_ entry: InsightCrowdEntry) -> String {
        var parts = [kindLabel(entry.kind), "\(entry.films) films"]
        if let you = entry.meanRating, let them = entry.crowdMean {
            parts.append("you \(stars(you)), crowd \(stars(them))")
        }
        return parts.joined(separator: " · ")
    }

    // MARK: Sure things

    private func sureThingsCard(_ sure: InsightSureThings) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Sure things", note: "\(stars(sure.hitLine)) or more")
            rowsCard(sure.people) { person in
                Button {
                    onPerson(PersonRef(reference: person.value, name: person.label, role: person.filterKey))
                } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(person.label).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                            Text(roleLabel(person.role)).font(.caption).foregroundColor(.mkMuted)
                        }
                        Spacer(minLength: 8)
                        VStack(alignment: .trailing, spacing: 2) {
                            Text("\(person.hits) of \(person.films)")
                                .font(.subheadline.weight(.semibold).monospacedDigit())
                                .foregroundColor(Self.over)
                            if let mean = person.meanRating {
                                Text("avg \(stars(mean))").font(.caption).foregroundColor(.mkMuted).monospacedDigit()
                            }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            caption("Directors and actors with three or more rated films, at least three in four of them at \(stars(sure.hitLine)) or more.")
        }
    }

    // MARK: What to watch next

    private func picksCard(_ picks: InsightPicks) -> some View {
        let shown = onServicesOnly ? picks.onYourServices : picks.films
        return VStack(alignment: .leading, spacing: 10) {
            sectionHeader("What to watch next", note: "from your watchlist")
            Picker("Which films", selection: $onServicesOnly) {
                Text("On my services").tag(true)
                Text("Whole watchlist").tag(false)
            }
            .pickerStyle(.segmented)
            if shown.isEmpty {
                Text(picks.checked == 0
                     ? "Open My List once so WhatsOn can check where your watchlist streams."
                     : "Nothing on your watchlist is on your services right now.")
                    .font(.subheadline).foregroundColor(.mkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 12) {
                        ForEach(shown) { pick in pickTile(pick) }
                    }
                }
            }
            caption(modelCaption(picks))
        }
    }

    private func pickTile(_ pick: InsightPick) -> some View {
        Button {
            onFilm(CatalogItem(
                id: pick.itemId,
                title: pick.name,
                mediaType: "movie",
                year: pick.year,
                overview: nil,
                posterUrl: pick.posterUrl,
                genres: pick.genres,
                availableOn: pick.streamingOn,
                purchaseOn: nil
            ))
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                PosterTile(title: pick.name, posterUrl: pick.posterUrl, width: 124, height: 176)
                Text("\(stars(pick.predicted)) likely")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundColor(.mkAccent)
                if let reason = pick.reasons.first {
                    Text(reason).font(.caption).foregroundColor(.mkMuted).lineLimit(2)
                }
                if !pick.streamingOn.isEmpty {
                    Text(pick.streamingOn.joined(separator: ", "))
                        .font(.caption2.weight(.semibold)).foregroundColor(.mkText).lineLimit(1)
                }
            }
            .frame(width: 124, alignment: .leading)
        }
        .buttonStyle(.plain)
    }

    private func modelCaption(_ picks: InsightPicks) -> String {
        var text = "Each guess starts from the crowd's score plus your usual gap from it, then moves for the genres, directors, leads, language and decade you rate above or below that."
        if let error = picks.model.error, let baseline = picks.model.baselineError {
            if error < baseline - 0.02 {
                text += " Tested on your \(picks.model.films) rated films, guesses land within \(plain(error))★ on average; the crowd's score alone, \(plain(baseline))★."
            } else {
                text += " On your history the taste part doesn't beat the crowd's score yet, so these lean on it."
            }
        }
        if picks.checked < picks.saved {
            text += " Streaming is known for \(picks.checked) of \(picks.saved) watchlist films, as of your last My List refresh."
        }
        return text
    }

    // MARK: Blind spots

    private func blindSpotsCard(_ spots: [InsightBlindSpot]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Blind spots", note: "rated high, rarely watched")
            rowsCard(spots) { spot in
                Button { onFilter(spot.filterKey, spot.value) } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(spot.label).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                            Text(kindLabel(spot.kind)).font(.caption).foregroundColor(.mkMuted)
                            Spacer(minLength: 8)
                            deltaText(spot.delta)
                        }
                        Text(blindSpotDetail(spot))
                            .font(.caption).foregroundColor(.mkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func blindSpotDetail(_ spot: InsightBlindSpot) -> String {
        var text = "\(spot.films) film\(spot.films == 1 ? "" : "s")"
        if let mean = spot.meanRating { text += ", averaging \(stars(mean))" }
        if spot.onWatchlist > 0 {
            text += ". On your watchlist: \(spot.suggestions.joined(separator: ", "))"
            if spot.onWatchlist > spot.suggestions.count { text += " and \(spot.onWatchlist - spot.suggestions.count) more" }
        } else {
            text += ". Nothing like it on your watchlist yet."
        }
        return text
    }

    // MARK: How you rate

    private func ratingStyleCard(_ style: InsightRatingStyle) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            sectionHeader("How you rate", note: "\(style.rated) rated films")
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 148), spacing: 10)], spacing: 10) {
                if let high = style.highShare { tile("4★ or more", "\(high)%", detail: "of your ratings") }
                if let low = style.lowShare { tile("2★ or less", "\(low)%", detail: "of your ratings") }
                if let above = style.aboveCrowd { tile("Above the crowd", "\(above)%", detail: "by ½★ or more") }
                if let below = style.belowCrowd { tile("Below the crowd", "\(below)%", detail: "by ½★ or more") }
            }
            if let leaning = leaningText(style.leaning) { caption(leaning) }
            if style.byDecade.count >= 2 { decadeChart(style.byDecade) }
            if !style.byRuntime.isEmpty { runtimeBars(style.byRuntime) }
        }
    }

    private func leaningText(_ leaning: String?) -> String? {
        switch leaning {
        case "generous": return "You're a generous rater: on average you score films above the crowd."
        case "tough": return "You're a tough rater: on average you score films below the crowd."
        case "level": return "On average you rate close to the crowd. The splits above are where that changes."
        default: return nil
        }
    }

    private func decadeChart(_ decades: [InsightDecade]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            subheader("Your average by decade")
            Chart(decades) { decade in
                LineMark(x: .value("Decade", decade.decade), y: .value("Average", decade.meanRating ?? 0))
                    .foregroundStyle(palette.accent)
                    .lineStyle(StrokeStyle(lineWidth: 2))
                PointMark(x: .value("Decade", decade.decade), y: .value("Average", decade.meanRating ?? 0))
                    .foregroundStyle(palette.accent)
                    .symbolSize(48)
            }
            .chartYScale(domain: 0.0...5.0)
            .chartXAxis { AxisMarks { _ in AxisValueLabel() } }
            .chartYAxis { AxisMarks(position: .leading, values: [1.0, 2.0, 3.0, 4.0, 5.0]) { _ in
                AxisGridLine().foregroundStyle(palette.hairline)
                AxisValueLabel()
            } }
            .frame(height: 140)
            .accessibilityLabel("Your average rating by release decade")
        }
    }

    private func runtimeBars(_ buckets: [ProfileBucket]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            subheader("Your average by running time")
            rowsCard(buckets) { bucket in
                HStack(spacing: 10) {
                    Text(bucket.label).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                    Spacer(minLength: 8)
                    Text("\(bucket.films) films").font(.caption).foregroundColor(.mkMuted).monospacedDigit()
                    if let mean = bucket.meanRating {
                        meanBar(mean)
                        Text(stars(mean)).font(.subheadline.weight(.semibold).monospacedDigit()).foregroundColor(.mkText)
                    }
                }
            }
        }
    }

    // MARK: Quick facts

    private func factsCard(_ facts: [InsightFact]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Quick facts")
            VStack(alignment: .leading, spacing: 10) {
                ForEach(facts) { fact in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "sparkle").font(.caption).foregroundColor(.mkAccent)
                        Text(fact.text).font(.subheadline).foregroundColor(.mkText)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(13)
            .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
    }

    // MARK: Genre pairs

    private func pairsCard(_ pairs: InsightGenrePairs) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Genre pairs", note: "four or more films each")
            if !pairs.best.isEmpty {
                subheader("Your best combinations")
                rowsCard(pairs.best) { pairRow($0) }
            }
            if !pairs.worst.isEmpty {
                subheader("Combinations that miss")
                rowsCard(pairs.worst) { pairRow($0) }
            }
        }
    }

    private func pairRow(_ pair: InsightGenrePair) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(pair.label).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                Text(countAndMean(pair.films, pair.meanRating))
                    .font(.caption).foregroundColor(.mkMuted)
            }
            Spacer(minLength: 8)
            deltaText(pair.delta)
        }
    }

    // MARK: Hidden threads

    private func threadsCard(_ threads: InsightHiddenThreads) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Behind your favourites", note: "\(threads.favourites) films at \(stars(threads.line))+")
            rowsCard(threads.people) { person in
                Button {
                    onPerson(PersonRef(reference: person.value, name: person.label, role: person.filterKey))
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(person.label).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                            Text(roleLabel(person.role)).font(.caption).foregroundColor(.mkMuted)
                            Spacer(minLength: 8)
                            Text("\(person.favourites) of \(person.films)")
                                .font(.subheadline.weight(.semibold).monospacedDigit())
                                .foregroundColor(.mkAccent)
                        }
                        Text(person.titles.joined(separator: ", "))
                            .font(.caption).foregroundColor(.mkMuted).lineLimit(1)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            caption("The writers, composers, cinematographers and actors who turn up most in the films you rated highest — \"6 of 8\" is six favourites out of the eight of theirs you've seen.")
        }
    }

    // MARK: Services

    private func servicesCard(_ services: InsightServices) -> some View {
        let largest = max(services.services.map(\.watchlist).max() ?? 1, 1)
        return VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Your services", note: "\(services.checked) watchlist films checked")
            rowsCard(services.services) { service in
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(service.name).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                        Spacer(minLength: 8)
                        Text("\(service.watchlist) saved · \(service.strong) likely favourites")
                            .font(.caption).foregroundColor(.mkMuted).monospacedDigit()
                    }
                    proportionBar(Double(service.watchlist) / Double(largest), color: palette.accent)
                }
            }
            if services.nowhere > 0 {
                caption("\(services.nowhere) of the films checked aren't on any of your services.")
            }
        }
    }

    // MARK: Saved vs watched

    private func savedCard(_ saved: InsightSavedVsWatched) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("What you save vs what you watch")
            if let line = saved.line { caption(line) }
            rowsCard(saved.more + saved.less) { share in
                VStack(alignment: .leading, spacing: 5) {
                    Text(share.genre).font(.subheadline).foregroundColor(.mkText)
                    shareBar("Saved", share.savedShare, color: palette.accent)
                    shareBar("Watched", share.watchedShare, color: palette.text.opacity(0.35))
                }
            }
            caption("Share of your \(saved.saved) watchlist films and your \(saved.watched) watched films in each genre.")
        }
    }

    private func shareBar(_ label: String, _ share: Int, color: Color) -> some View {
        HStack(spacing: 8) {
            Text(label).font(.caption2).foregroundColor(.mkMuted).frame(width: 52, alignment: .leading)
            proportionBar(Double(share) / 100, color: color)
            Text("\(share)%").font(.caption2.monospacedDigit()).foregroundColor(.mkMuted).frame(width: 34, alignment: .trailing)
        }
    }

    // MARK: Best in each genre

    private func bestsCard(_ bests: [InsightGenreBest]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Your #1 in each genre")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(bests) { best in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(best.genre.uppercased())
                                .font(.caption2.weight(.bold)).tracking(0.6)
                                .foregroundColor(.mkMuted).lineLimit(1)
                            PosterTile(title: best.name, posterUrl: best.posterUrl, width: 112, height: 160)
                            Text(stars(best.rating))
                                .font(.caption.weight(.semibold).monospacedDigit()).foregroundColor(.mkText)
                        }
                        .frame(width: 112, alignment: .leading)
                    }
                }
            }
        }
    }

    // MARK: Surprises

    private func surprisesCard(_ surprises: InsightSurprises) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Surprises", note: "against what your taste predicted")
            if !surprises.above.isEmpty {
                subheader("Better than expected")
                rowsCard(surprises.above) { surpriseRow($0, positive: true) }
            }
            if !surprises.below.isEmpty {
                subheader("Worse than expected")
                rowsCard(surprises.below) { surpriseRow($0, positive: false) }
            }
            caption("Each film's expected score is worked out from the rest of your history, with that film left out.")
        }
    }

    private func surpriseRow(_ film: InsightFilm, positive: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: positive ? "arrow.up" : "arrow.down")
                .font(.caption2.weight(.bold))
                .foregroundColor(positive ? Self.over : Self.under)
            Text(filmTitle(film)).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
            Spacer(minLength: 8)
            Text(surpriseScores(film))
                .font(.caption.monospacedDigit()).foregroundColor(.mkMuted)
        }
    }

    // MARK: Hearts vs stars

    private func likesCard(_ likes: InsightLikesVsStars) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Hearts vs stars")
            if !likes.guilty.isEmpty {
                subheader("Liked, but rated low")
                rowsCard(likes.guilty) { filmRow($0) }
            }
            if !likes.unloved.isEmpty {
                subheader("Top marks, no heart")
                rowsCard(likes.unloved) { filmRow($0) }
            }
        }
    }

    private func filmRow(_ film: InsightFilm) -> some View {
        HStack {
            Text(filmTitle(film)).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
            Spacer(minLength: 8)
            Text(stars(film.rating)).font(.subheadline.weight(.semibold).monospacedDigit()).foregroundColor(.mkText)
        }
    }

    // MARK: Sequels

    private func sequelsCard(_ sequels: InsightSequels) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Originals vs sequels", note: "\(sequels.collections) franchises")
            HStack(spacing: 10) {
                tile("Originals", sequels.originalMean.map { stars($0) } ?? "—", detail: "first film")
                tile("Sequels", sequels.sequelMean.map { stars($0) } ?? "—", detail: "everything after")
            }
            caption("A sequel beat the original in \(sequels.sequelsWon) of \(sequels.collections) franchises you've rated two or more of.")
            if !sequels.examples.isEmpty {
                rowsCard(sequels.examples) { example in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(example.name).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                        Text(sequelDetail(example))
                            .font(.caption).foregroundColor(.mkMuted).lineLimit(1)
                    }
                }
            }
        }
    }

    // MARK: Themes

    private func themesCard(_ themes: [InsightTheme]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("Themes you rate highest")
            rowsCard(themes) { item in
                Button { onFilter(item.filterKey, item.value) } label: {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.label.capitalized).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                            Text(countAndMean(item.films, item.meanRating))
                                .font(.caption).foregroundColor(.mkMuted)
                        }
                        Spacer(minLength: 8)
                        deltaText(item.delta)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
    }

    // MARK: Discover

    private func discoverCard(_ discover: InsightDiscover) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader("What you pass on in Discover", note: "\(discover.swipes) swipes")
            rowsCard(discover.genres) { genre in
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(genre.genre).font(.subheadline).foregroundColor(.mkText).lineLimit(1)
                        Spacer(minLength: 8)
                        Text("\(genre.passRate ?? 0)% passed of \(genre.swipes)")
                            .font(.caption).foregroundColor(.mkMuted).monospacedDigit()
                    }
                    proportionBar(Double(genre.passRate ?? 0) / 100, color: Self.under.opacity(0.8))
                }
            }
            if let rate = discover.passRate {
                caption("You pass on \(rate)% of everything Discover shows you.")
            }
        }
    }

    // MARK: Pieces

    /// A list of rows in one surface card, with hairlines between them.
    private func rowsCard<Item: Identifiable, Row: View>(
        _ items: [Item],
        @ViewBuilder row: @escaping (Item) -> Row
    ) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                row(item)
                    .padding(.vertical, 9).padding(.horizontal, 13)
                if index < items.count - 1 {
                    Divider().overlay(Color.mkBorder).padding(.leading, 13)
                }
            }
        }
        .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func sectionHeader(_ title: String, note: String? = nil) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.headline).foregroundColor(.mkText)
            Spacer()
            if let note {
                Text(note).font(.caption).foregroundColor(.mkMuted).lineLimit(1)
            }
        }
    }

    private func subheader(_ title: String) -> some View {
        Text(title.uppercased())
            .font(.caption2.weight(.bold)).tracking(0.6)
            .foregroundColor(.mkMuted)
            .padding(.top, 2)
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.caption).foregroundColor(.mkMuted)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func tile(_ label: String, _ value: String, detail: String?) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label.uppercased())
                .font(.caption2.weight(.bold)).tracking(0.7)
                .foregroundColor(.mkMuted)
            Text(value)
                .font(.system(.title2, design: .rounded, weight: .bold))
                .foregroundColor(.mkText)
                .minimumScaleFactor(0.6).lineLimit(1)
            if let detail {
                Text(detail).font(.caption2).foregroundColor(.mkMuted).lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(13)
        .background(Color.mkSurface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    /// A bar from a centre line: right and green above your average, left and
    /// orange below. Direction is carried by the signed number beside it too.
    private func deltaBar(_ delta: Double?, scale: Double) -> some View {
        let value = delta ?? 0
        return GeometryReader { geo in
            let half = geo.size.width / 2
            let length = min(abs(value) / scale, 1) * half
            ZStack(alignment: .leading) {
                Rectangle()
                    .fill(Color.mkBorder)
                    .frame(width: 1, height: geo.size.height)
                    .offset(x: half)
                Capsule()
                    .fill(value >= 0 ? Self.over : Self.under)
                    .frame(width: max(length, 2), height: 6)
                    .offset(x: value >= 0 ? half : half - length)
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
        .frame(width: 70, height: 14)
        .accessibilityHidden(true)
    }

    private func deltaText(_ delta: Double?) -> some View {
        Text(delta.map { signedStars($0) } ?? "—")
            .font(.subheadline.weight(.semibold).monospacedDigit())
            .foregroundColor((delta ?? 0) >= 0 ? Self.over : Self.under)
            .frame(minWidth: 52, alignment: .trailing)
    }

    /// A mean on the five-star scale as a short bar.
    private func meanBar(_ mean: Double) -> some View {
        proportionBar(mean / 5, color: palette.accent)
            .frame(width: 60)
    }

    private func proportionBar(_ fraction: Double, color: Color) -> some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.mkBorder.opacity(0.5))
                Capsule()
                    .fill(color)
                    .frame(width: max(geo.size.width * min(max(fraction, 0), 1), 3))
            }
        }
        .frame(height: 6)
        .accessibilityHidden(true)
    }

    private func kindLabel(_ kind: String) -> String {
        switch kind {
        case "genre": return "Genre"
        case "director": return "Director"
        case "decade": return "Decade"
        case "language": return "Language"
        case "country": return "Country"
        default: return kind.capitalized
        }
    }

    private func roleLabel(_ role: String) -> String {
        switch role {
        case "director": return "Director"
        case "actor": return "Actor"
        case "writer": return "Writer"
        case "composer": return "Composer"
        case "cinematographer": return "Cinematographer"
        default: return role.capitalized
        }
    }

    private func countAndMean(_ films: Int, _ mean: Double?) -> String {
        let count = "\(films) film\(films == 1 ? "" : "s")"
        guard let mean else { return count }
        return "\(count) · \(stars(mean))"
    }

    private func surpriseScores(_ film: InsightFilm) -> String {
        guard let expected = film.expected else { return stars(film.rating) }
        return "you \(stars(film.rating)), expected \(stars(expected))"
    }

    private func sequelDetail(_ example: InsightSequel) -> String {
        let after = example.sequelRating.map { stars($0) } ?? "—"
        let noun = example.sequels == 1 ? "sequel" : "sequels"
        return "\(example.original) \(stars(example.originalRating)) → \(noun) \(after)"
    }

    private func filmTitle(_ film: InsightFilm) -> String {
        film.year.map { "\(film.name) (\(String($0)))" } ?? film.name
    }

    private func stars(_ value: Double) -> String { String(format: "%.1f★", value) }
    private func signedStars(_ value: Double) -> String { String(format: "%+.1f★", value) }
    private func plain(_ value: Double) -> String { String(format: "%.1f", value) }
}
