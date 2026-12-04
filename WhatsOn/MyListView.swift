//
//  MyListView.swift
//  WhatsOn
//
// My List, from the redesign's "04 — My List" frame: one place for the three
// lists the app keeps, switched by chips rather than spread across tabs.
//

import SwiftUI

struct MyListView: View {
    enum Section: String, CaseIterable, Identifiable {
        case watchlist, watching, watched
        var id: String { rawValue }
        var label: String {
            switch self {
            case .watchlist: return "Watchlist"
            case .watching: return "Watching"
            case .watched: return "Watched"
            }
        }
    }

    @Environment(AppState.self) private var app
    @State private var section: Section = .watchlist

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Your collection")
                    .font(.title.weight(.bold))
                    .foregroundColor(.mkText)
                Text("Everything you want to watch, all in one place.")
                    .font(.caption)
                    .foregroundColor(.mkMuted)
            }
            .padding(.horizontal, 22)
            .padding(.top, 8)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Section.allCases) { item in
                        Button {
                            withAnimation(.easeInOut(duration: 0.2)) { section = item }
                        } label: {
                            DesignChip(label: item.label, selected: section == item)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(section == item ? .isSelected : [])
                    }
                }
                .padding(.horizontal, 18)
            }
            .padding(.top, 18)
            .padding(.bottom, 8)

            Group {
                switch section {
                case .watchlist: WatchlistOnlyTabView().environment(app)
                case .watching: CurrentlyWatchingTabView().environment(app)
                case .watched: WatchedOnlyTabView().environment(app)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .sensoryFeedback(.selection, trigger: section)
    }
}
