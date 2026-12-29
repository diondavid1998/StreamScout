//
//  SettingsView.swift
//  WhatsOn
//
// Settings, and the five tabs inside it: services, appearance, profile, and the
// watched and watchlist views.
//

import SwiftUI
import WidgetKit
import PhotosUI
import UIKit

// MARK: - Settings View

struct SettingsView: View {
    enum Tab: String { case services, appearance, profile, watched, watchlistTab }
    /// True when this is the Profile tab rather than a sheet: no Done button,
    /// a large title, sign-out on the bar, and no Watched/Watchlist tabs,
    /// which live under My List there.
    var embedded = false
    @Environment(AppState.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var tab: Tab = .services
    @State private var confirmSignOut = false
    @Namespace private var tabGlass

    var body: some View {
        NavigationStack {
            ZStack {
                Color.mkBackground.ignoresSafeArea()
                VStack(spacing: 0) {
                    tabPicker.padding(.horizontal, 16).padding(.vertical, 10)
                    Divider().overlay(Color.mkBorder)
                    Group {
                        switch tab {
                        case .services:    ServicesTabView().environment(app)
                        case .appearance:  AppearanceTabView().environment(app)
                        case .profile:     ProfileTabView().environment(app)
                        case .watched:     WatchedOnlyTabView().environment(app)
                        case .watchlistTab: WatchlistOnlyTabView().environment(app)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .animation(.easeInOut(duration: 0.2), value: tab)
                }
            }
            .navigationTitle(embedded ? "Profile" : "Settings")
            .navigationBarTitleDisplayMode(embedded ? .large : .inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    if embedded {
                        Button("Sign out") { confirmSignOut = true }
                            .fontWeight(.semibold).foregroundColor(.mkAccent)
                    } else {
                        Button("Done") { dismiss() }.fontWeight(.semibold).foregroundColor(.mkAccent)
                    }
                }
            }
        }
        .themedSheet()
        .alert("Sign out?", isPresented: $confirmSignOut) {
            Button("Sign out", role: .destructive) { app.logout() }
            Button("Cancel", role: .cancel) {}
        }
    }

    private var tabChoices: [(Tab, String, String)] {
        let all: [(Tab, String, String)] = [
            (.services, "play.rectangle.on.rectangle", "Services"),
            (.appearance, "paintpalette", "Color"),
            (.profile, "person.crop.circle", "Account"),
            (.watched, "checkmark.circle", "Watched"),
            (.watchlistTab, "bookmark.circle", "Watchlist"),
        ]
        return embedded ? all.filter { $0.0 != .watched && $0.0 != .watchlistTab } : all
    }

    var tabPicker: some View {
        GlassEffectContainer {
            HStack(spacing: 4) {
                ForEach(tabChoices, id: \.0.rawValue) { t, icon, label in
                    let isSelected = tab == t
                    Button {
                        withAnimation(.easeInOut(duration: 0.2)) { tab = t }
                    } label: {
                        VStack(spacing: 4) {
                            Image(systemName: icon).font(.callout)
                            Text(label).font(.caption.weight(.semibold))
                        }
                        .foregroundColor(isSelected ? .mkOnAccent : .mkMuted)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .glassEffect(
                        isSelected ? .regular.tint(.mkAccentFill).interactive() : .clear,
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
                    .glassEffectID(t.rawValue, in: tabGlass)
                }
            }
        }
        .padding(4)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

// MARK: Appearance Tab

struct AppearanceTabView: View {
    @Environment(AppState.self) private var app

    private let columns = [
        GridItem(.flexible(), spacing: 12),
        GridItem(.flexible(), spacing: 12)
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Color").font(.title3).bold().foregroundColor(.mkText).padding(.top, 4)
                Text("Choose a color theme for WhatsOn.")
                    .font(.subheadline)
                    .foregroundColor(.mkMuted)

                LazyVGrid(columns: columns, spacing: 12) {
                    ForEach(AppTheme.all) { theme in
                        Button {
                            app.saveTheme(theme.id)
                        } label: {
                            VStack(alignment: .leading, spacing: 10) {
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(
                                        LinearGradient(
                                            colors: [theme.accent, theme.accentAlt],
                                            startPoint: .topLeading,
                                            endPoint: .bottomTrailing
                                        )
                                    )
                                    .frame(height: 56)
                                    .overlay(alignment: .topTrailing) {
                                        if app.selectedThemeId == theme.id {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.title3)
                                                .foregroundColor(theme.onAccent)
                                                .padding(8)
                                        }
                                    }

                                HStack(spacing: 8) {
                                    // Ringed, because a light theme's background
                                    // dot is invisible on a light surface.
                                    Circle()
                                        .fill(theme.background)
                                        .overlay(Circle().stroke(Color.mkHairline, lineWidth: 1))
                                        .frame(width: 10, height: 10)
                                    Text(theme.name)
                                        .font(.footnote.weight(.semibold))
                                        .foregroundColor(app.selectedThemeId == theme.id ? .mkAccent : .mkText)
                                        .lineLimit(2)
                                }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.mkSurface)
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(app.selectedThemeId == theme.id ? Color.mkAccent.opacity(0.6) : Color.mkBorder, lineWidth: 1)
                            )
                        }
                        .buttonStyle(ScaleButtonStyle())
                    }
                }
                .padding(.bottom, 24)
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
        }
    }
}

// MARK: Services Tab

struct ServicesTabView: View {
    @Environment(AppState.self) private var app
    @State private var isSaving = false
    @State private var savedMsg = ""

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Text("Streaming Services").font(.title3).bold().foregroundColor(.mkText).padding(.top, 4)
                Text("Select every service you subscribe to.").font(.subheadline).foregroundColor(.mkMuted)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 3), spacing: 12) {
                    ForEach(allPlatforms) { platform in
                        PlatformToggle(platform: platform, isSelected: app.selectedPlatforms.contains(platform.key)) {
                            let updated = app.selectedPlatforms.contains(platform.key)
                                ? app.selectedPlatforms.filter { $0 != platform.key }
                                : app.selectedPlatforms + [platform.key]
                            app.savePlatforms(updated)
                        }
                    }
                }
                .padding(.horizontal, 2)
                Text("Content Languages").font(.title3).bold().foregroundColor(.mkText)
                Text("Filter catalog by language preference.").font(.subheadline).foregroundColor(.mkMuted)
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 3), spacing: 12) {
                    ForEach(allLanguages) { lang in
                        LanguageToggle(language: lang, isSelected: app.selectedLanguages.contains(lang.key)) {
                            let updated = app.selectedLanguages.contains(lang.key)
                                ? app.selectedLanguages.filter { $0 != lang.key }
                                : app.selectedLanguages + [lang.key]
                            app.saveLanguages(updated)
                        }
                    }
                }
                .padding(.horizontal, 2)
                if !savedMsg.isEmpty {
                    Text(savedMsg).font(.subheadline).foregroundColor(.green).frame(maxWidth: .infinity)
                }
                MKButton(label: "Save Services", icon: "checkmark.circle.fill", isLoading: isSaving) {
                    Task { await saveServices() }
                }
                .padding(.bottom, 24)
            }
            .padding(.horizontal, 16).padding(.top, 12)
        }
    }

    @MainActor func saveServices() async {
        isSaving = true
        do {
            let body: [String: Any] = [
                "platforms": app.selectedPlatforms,
                "languages": app.selectedLanguages
            ]
            let _: GenericResponse = try await APIService.shared.put("/platforms", body: body, token: app.token)
            savedMsg = "Saved ✓"
            // The widgets list what is on these services: redraw them now.
            WidgetCenter.shared.reloadAllTimelines()
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { savedMsg = "" }
        } catch { savedMsg = "Save failed" }
        isSaving = false
    }
}

struct PlatformToggle: View {
    let platform: StreamingPlatform
    let isSelected: Bool
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                PlatformArtwork(platform: platform, size: 44, cornerRadius: 10)
                    .overlay(RoundedRectangle(cornerRadius: 10)
                        .stroke(isSelected ? Color.mkAccent.opacity(0.9) : Color.clear, lineWidth: 2))
                Text(platform.name).font(.caption2.weight(.semibold))
                    .foregroundColor(isSelected ? .mkText : .mkMuted)
                    .lineLimit(1).minimumScaleFactor(0.7)
                    .frame(maxWidth: .infinity)
            }
            .padding(10)
            .frame(maxWidth: .infinity, minHeight: 80)
            .background(
                isSelected ? Color.mkAccent.opacity(0.22) : Color.mkCard,
                in: RoundedRectangle(cornerRadius: 14, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(isSelected ? Color.mkAccent.opacity(0.85) : Color.mkBorder,
                            lineWidth: isSelected ? 1.5 : 1)
            )
        }
        .buttonStyle(ScaleButtonStyle())
    }
}

struct LanguageToggle: View {
    let language: AppLanguage
    let isSelected: Bool
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Text(language.label)
                .font(.footnote.weight(.semibold))
                .foregroundColor(isSelected ? .mkText : .mkMuted)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(
                    isSelected ? Color.mkAccent.opacity(0.22) : Color.mkCard,
                    in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(isSelected ? Color.mkAccent.opacity(0.85) : Color.mkBorder,
                                lineWidth: isSelected ? 1.5 : 1)
                )
        }
        .buttonStyle(ScaleButtonStyle())
    }
}

// MARK: Profile Tab

struct ProfileTabView: View {
    @Environment(AppState.self) private var app
    @State private var username = ""
    @State private var email = ""
    @State private var currentPassword = ""
    @State private var newPassword = ""
    @State private var isSaving = false
    @State private var message = ""
    @State private var messageIsError = false
    @State private var avatarItem: PhotosPickerItem?
    @State private var avatarUIImage: UIImage?
    @State private var profilePicBase64: String?
    @State private var isLoadingAccount = true
    // Letterboxd import
    @State private var showFileImporter = false
    @State private var lbxIntendedType = "watched"
    @State private var lbxImportType = ""
    @State private var lbxItems: [[String: Any]] = []
    @State private var showLbxConfirm = false
    @State private var showLbxMismatch = false
    @State private var lbxImportProgress: String? = nil
    @State private var lbxImportDone: String? = nil
    /// The rows the last import could not resolve, named.
    ///
    /// The summary line can only ever say "4 not found", which tells a reader
    /// that a gap exists and gives them no way to find it in a list of three
    /// hundred. These are the four.
    @State private var lbxUnresolved: [LetterboxdUnresolvedTitle] = []
    // Catalog refresh
    @State private var showRefreshConfirm = false
    @State private var isRefreshing = false
    // Account deletion
    @State private var confirmDelete = false
    @State private var deletePassword = ""
    @State private var isDeleting = false

    var body: some View {
        ScrollView {
            if isLoadingAccount {
                ProgressView().padding(.top, 60).frame(maxWidth: .infinity)
            } else {
            VStack(spacing: 20) {
                avatarSection
                VStack(spacing: 14) {
                    MKTextField(placeholder: "Username", text: $username, icon: "person")
                    MKTextField(placeholder: "Email address", text: $email, icon: "envelope")
                    Divider().overlay(Color.mkBorder)
                    Text("Change Password").font(.subheadline).foregroundColor(.mkMuted).frame(maxWidth: .infinity, alignment: .leading)
                    MKTextField(placeholder: "Current password", text: $currentPassword, icon: "lock", isSecure: true)
                    MKTextField(placeholder: "New password", text: $newPassword, icon: "lock.open", isSecure: true)
                }
                if !message.isEmpty {
                    Text(message)
                        .font(.subheadline)
                        .foregroundColor(messageIsError ? .red : .green)
                        .frame(maxWidth: .infinity)
                }
                MKButton(label: "Save Changes", icon: "checkmark.circle.fill", isLoading: isSaving) {
                    Task { await saveProfile() }
                }

                Divider().overlay(Color.mkBorder)

                // ── Letterboxd Import ──────────────────────────────────────
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Image(systemName: "square.and.arrow.down")
                            .foregroundColor(.mkAccent)
                        Text("Letterboxd Import")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(.mkText)
                    }
                    Text("Export your watched.csv or watchlist.csv from Letterboxd (letterboxd.com/settings/data) and use the matching button above.")
                        .font(.caption)
                        .foregroundColor(.mkMuted)
                        .fixedSize(horizontal: false, vertical: true)

                    if let progress = lbxImportProgress {
                        HStack(spacing: 8) {
                            ProgressView().tint(.mkAccent).scaleEffect(0.8)
                            Text(progress).font(.caption).foregroundColor(.mkMuted)
                        }
                    } else if let done = lbxImportDone {
                        Text(done).font(.caption).foregroundColor(.green)
                        if !lbxUnresolved.isEmpty { unresolvedList }
                    }

                    HStack(spacing: 10) {
                        MKButton(label: "Import Watched", icon: "eye.fill",
                                 isLoading: lbxImportProgress != nil && lbxIntendedType == "watched",
                                 isDisabled: lbxImportProgress != nil) {
                            lbxIntendedType = "watched"
                            showFileImporter = true
                        }
                        MKButton(label: "Import Watchlist", icon: "bookmark.fill",
                                 isLoading: lbxImportProgress != nil && lbxIntendedType == "watchlist",
                                 isDisabled: lbxImportProgress != nil) {
                            lbxIntendedType = "watchlist"
                            showFileImporter = true
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 8)

                Divider().overlay(Color.mkBorder)

                // ── Catalog Refresh ────────────────────────────────────────
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.clockwise.circle")
                            .foregroundColor(.mkAccent)
                        Text("Catalog Refresh")
                            .font(.subheadline.weight(.semibold))
                            .foregroundColor(.mkText)
                    }
                    Text("Re-fetch all streaming content from the API. This happens by itself about once a day. It may take a few minutes.")
                        .font(.caption)
                        .foregroundColor(.mkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                    MKButton(
                        label: isRefreshing ? "Starting…" : "Refresh Catalog",
                        icon: "arrow.clockwise.circle.fill",
                        isLoading: isRefreshing
                    ) {
                        showRefreshConfirm = true
                    }
                    .disabled(app.selectedPlatforms.isEmpty)
                    if app.selectedPlatforms.isEmpty {
                        Text("Add streaming services first.")
                            .font(.caption).foregroundColor(.mkMuted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 8)

                Divider().overlay(Color.mkBorder)

                // ── Delete Account ─────────────────────────────────────────
                VStack(alignment: .leading, spacing: 10) {
                    Text("Delete Account")
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(.mkText)
                    Text("Deletes your account and everything saved in it: watchlist, watched history, imported diary and services.")
                        .font(.caption)
                        .foregroundColor(.mkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                    Button(role: .destructive) {
                        deletePassword = ""
                        confirmDelete = true
                    } label: {
                        Text(isDeleting ? "Deleting…" : "Delete Account…")
                            .font(.callout.weight(.semibold))
                            .foregroundColor(.red)
                            .frame(maxWidth: .infinity, minHeight: 46)
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(Color.red.opacity(0.6), lineWidth: 1)
                            )
                            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isDeleting)
                    .accessibilityIdentifier("settings.deleteAccount")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 24)
            }
            .padding(.horizontal, 16).padding(.top, 12)
            } // end else
        }
        .task { await loadAccount() }
        .onChange(of: avatarItem) { _, item in
            Task { await loadAvatar(from: item) }
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.commaSeparatedText, .plainText, .data],
            allowsMultipleSelection: false
        ) { result in
            guard let url = try? result.get().first else { return }
            Task { await handleLetterboxdFile(url: url) }
        }
        .alert(
            lbxImportType == "watched"
                ? "Import \(lbxItems.count) Watched Movies?"
                : "Import \(lbxItems.count) Watchlist Movies?",
            isPresented: $showLbxConfirm
        ) {
            Button("Import") { Task { await runLetterboxdImport() } }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text(lbxImportType == "watched"
                ? "These will be added to your watched history."
                : "These will be saved to your watchlist.")
        }
        .alert("CSV Type Mismatch", isPresented: $showLbxMismatch) {
            Button("Import as \(lbxImportType == "watched" ? "Watched" : "Watchlist")") { showLbxConfirm = true }
            Button("Cancel", role: .cancel) { lbxItems = [] }
        } message: {
            Text("This file looks like a \(lbxImportType == "watched" ? "watchlist" : "watched history") CSV. Are you sure you want to import it as \(lbxImportType == "watched" ? "watched movies" : "your watchlist")?")
        }
        .alert("Refresh Catalog?", isPresented: $showRefreshConfirm) {
            Button("Refresh", role: .destructive) { Task { await refreshCatalog() } }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("This will re-fetch all streaming content from the API. It may take a few minutes.")
        }
        .alert("Delete your account?", isPresented: $confirmDelete) {
            SecureField("Password", text: $deletePassword)
            Button("Delete", role: .destructive) { Task { await deleteAccount() } }
            Button("Cancel", role: .cancel) { deletePassword = "" }
        } message: {
            Text("This can't be undone. Enter your password to delete your account and everything saved in it.")
        }
    }

    @MainActor func deleteAccount() async {
        let password = deletePassword
        deletePassword = ""
        guard !password.isEmpty else {
            app.report(failure: "Enter your password to delete your account.")
            return
        }
        isDeleting = true
        defer { isDeleting = false }
        do {
            let _: SimpleResponse = try await APIService.shared.post(
                "/account/delete", body: ["password": password], token: app.token
            )
            app.logout()
            app.report(success: "Your account was deleted.")
        } catch {
            app.report(error: error, whileTrying: "Deleting your account")
        }
    }

    @MainActor func handleLetterboxdFile(url: URL) async {
        lbxImportDone = nil
        // Cleared with the summary it belongs to, or the previous import's
        // failures would sit under the next one's result.
        lbxUnresolved = []
        lbxImportProgress = "Reading file…"
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let text = try? String(contentsOf: url, encoding: .utf8) else {
            lbxImportProgress = nil
            lbxImportDone = "⚠ Could not read file"
            return
        }
        lbxImportProgress = "Parsing CSV…"
        do {
            let resp: LetterboxdPreviewResult = try await APIService.shared.post(
                "/import/letterboxd/preview",
                body: ["csvText": text, "fileName": url.lastPathComponent],
                token: app.token
            )
            let detectedType = resp.importType ?? "watched"
            lbxImportType = lbxIntendedType  // always use the button the user pressed
            // The year key is omitted rather than set to nil: a film with no
            // release date yet is still a film the user meant to save.
            lbxItems = resp.items.map { item -> [String: Any] in
                var row: [String: Any] = ["name": item.name]
                if let year = item.year { row["year"] = year }
                return row
            }
            lbxImportProgress = nil
            if lbxItems.isEmpty {
                lbxImportDone = "No valid rows found in CSV"
            } else if detectedType != lbxIntendedType {
                showLbxMismatch = true  // warn before confirming
            } else {
                showLbxConfirm = true
            }
        } catch {
            lbxImportProgress = nil
            lbxImportDone = "⚠ \((error as? APIError)?.errorDescription ?? "Preview failed")"
        }
    }

    /// The unresolved rows, named and capped.
    ///
    /// Capped because the point is to be actionable, not exhaustive: a dozen
    /// names is something a reader can scan and add by hand, and a hundred is
    /// a wall that says no more than the count already did. With the title
    /// matcher fixed this list is normally short — a long one is itself worth
    /// noticing.
    private var unresolvedList: some View {
        let shown = lbxUnresolved.prefix(12)
        let extra = lbxUnresolved.count - shown.count
        return VStack(alignment: .leading, spacing: 2) {
            Text("Could not be matched:")
                .font(.caption2).foregroundColor(.mkMuted)
            ForEach(Array(shown), id: \.self) { title in
                Text("• \(title.label)")
                    .font(.caption2)
                    .foregroundColor(.mkMuted)
                    .lineLimit(1)
            }
            if extra > 0 {
                Text("+ \(extra) more").font(.caption2).foregroundColor(.mkMuted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 2)
    }

    @MainActor func runLetterboxdImport() async {
        // Matches MAX_IMPORT_BATCH on the server.
        let batchSize = 100
        var offset = 0
        var totalMatched = 0
        var totalNotFound = 0
        var totalUnavailable = 0
        var totalSkipped = 0
        var unresolved: [LetterboxdUnresolvedTitle] = []
        var failure: String?
        // A previous run's list must not survive into this one's summary.
        lbxUnresolved = []

        // One token for the whole upload. A replacing watchlist import stamps
        // every row it writes with this and deletes the rows carrying anything
        // else only on the final batch — so an upload that dies half way leaves
        // the old watchlist plus whatever arrived, rather than a fraction of it.
        let importToken = UUID().uuidString
        let replacing = lbxImportType == "watchlist"

        while offset < lbxItems.count {
            let chunk = Array(lbxItems[offset..<min(offset + batchSize, lbxItems.count)])
            lbxImportProgress = "Importing \(offset + chunk.count) of \(lbxItems.count)…"

            let encodableChunk: [[String: Any]] = chunk.compactMap { item in
                guard let name = item["name"] as? String else { return nil }
                // The year is optional: Letterboxd leaves it blank for a film
                // with no release date yet, and dropping the row here would
                // lose exactly the titles a watchlist is most likely to hold.
                if let year = item["year"] as? Int { return ["name": name, "year": year] }
                return ["name": name]
            }

            let isLastBatch = offset + batchSize >= lbxItems.count

            do {
                var body: [String: Any] = ["items": encodableChunk, "importType": lbxImportType]
                if replacing {
                    body["replaceExisting"] = true
                    body["importToken"] = importToken
                    // Only the last batch asks for the swap.
                    if isLastBatch { body["finalise"] = true }
                }
                let resp: LetterboxdImportResponse = try await APIService.shared.post(
                    "/import/letterboxd",
                    body: body,
                    token: app.token
                )
                totalMatched     += resp.matched ?? 0
                totalNotFound    += resp.notFound ?? 0
                totalUnavailable += resp.unavailable ?? 0
                totalSkipped     += resp.skippedAlreadyWatched ?? 0
                // Accumulated the same way the counters are, so the list covers
                // the whole upload rather than whichever batch finished last.
                unresolved += resp.notFoundTitles ?? []
                unresolved += resp.unavailableTitles ?? []
            } catch {
                // Reported, not swallowed. This used to `break` in silence, so a
                // network blip mid-import looked exactly like a finished one.
                failure = (error as? APIError)?.errorDescription ?? "the connection dropped"
                break
            }

            offset += batchSize
        }

        // Update local watchlist IDs so filter chip appears immediately
        if lbxImportType == "watchlist" {
            // Reload watchlist IDs by fetching from server
            if let resp = try? await APIService.shared.get("/watchlist", token: app.token) as WatchlistResponse {
                for item in resp.items ?? [] { app.setWatchlisted(item.itemId, on: true) }
            }
        } else {
            // Reload watched IDs
            if let resp = try? await APIService.shared.get("/watched", token: app.token) as WatchedListResponse {
                for item in resp.items ?? [] { app.setWatched(item.itemId, watched: true) }
            }
        }

        lbxImportProgress = nil
        // Deduplicated, in the order they were met. One export can list the
        // same film twice — a diary holds a row per viewing — and `ForEach`
        // identifies these by value, so a repeat would be a duplicate id as
        // well as a line the reader has already read.
        var seen = Set<LetterboxdUnresolvedTitle>()
        lbxUnresolved = unresolved.filter { seen.insert($0).inserted }
        if let failure {
            let kept = replacing ? " Your existing watchlist was left alone." : ""
            lbxImportDone = "⚠ Stopped after \(totalMatched) of \(lbxItems.count) — \(failure).\(kept) Try again."
        } else {
            var notes: [String] = []
            if totalNotFound > 0 { notes.append("\(totalNotFound) not found") }
            if totalUnavailable > 0 { notes.append("\(totalUnavailable) could not be looked up") }
            if totalSkipped > 0 { notes.append("\(totalSkipped) already watched") }
            let detail = notes.isEmpty ? "" : " (\(notes.joined(separator: ", ")))"
            lbxImportDone = "✓ Imported \(totalMatched) of \(lbxItems.count) movies\(detail)"
        }
        lbxItems = []
    }

    var avatarSection: some View {
        VStack(spacing: 10) {
            ZStack {
                if let img = avatarUIImage {
                    Image(uiImage: img).resizable().scaledToFill()
                } else {
                    Image(systemName: "person.circle.fill")
                        .resizable().foregroundColor(.mkMuted.opacity(0.5))
                }
            }
            .frame(width: 88, height: 88)
            .clipShape(Circle())
            .overlay(Circle().stroke(Color.mkAccent.opacity(0.4), lineWidth: 2))
            PhotosPicker(selection: $avatarItem, matching: .images) {
                Label("Change Photo", systemImage: "camera.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundColor(.mkAccent)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 8)
    }

    @MainActor func loadAccount() async {
        isLoadingAccount = true
        do {
            let info: AccountInfo = try await APIService.shared.get("/account", token: app.token)
            username = info.username ?? ""
            email = info.email ?? ""
            if let pic = info.profilePic, pic.hasPrefix("data:image/"),
               let data = Data(base64Encoded: pic.components(separatedBy: ",").last ?? ""),
               let img = UIImage(data: data) {
                avatarUIImage = img
            }
        } catch {
            // Worth saying: without it the profile tab shows empty fields and
            // looks like an account with nothing in it.
            app.report(error: error, whileTrying: "Loading your profile")
        }
        isLoadingAccount = false
    }

    @MainActor func loadAvatar(from item: PhotosPickerItem?) async {
        guard let item else { return }
        guard let data = try? await item.loadTransferable(type: Data.self),
              let srcImg = UIImage(data: data) else { return }
        let size = CGSize(width: 256, height: 256)
        let renderer = UIGraphicsImageRenderer(size: size)
        let resized = renderer.image { _ in srcImg.draw(in: CGRect(origin: .zero, size: size)) }
        avatarUIImage = resized
        if let jpegData = resized.jpegData(compressionQuality: 0.8) {
            profilePicBase64 = "data:image/jpeg;base64," + jpegData.base64EncodedString()
        }
    }

    @MainActor func saveProfile() async {
        isSaving = true; message = ""; messageIsError = false
        var body: [String: String] = [:]
        let trimUser = username.trimmingCharacters(in: .whitespaces)
        let trimEmail = email.trimmingCharacters(in: .whitespaces)
        if !trimUser.isEmpty  { body["username"] = trimUser }
        if !trimEmail.isEmpty { body["email"] = trimEmail }
        if !newPassword.isEmpty {
            if currentPassword.isEmpty {
                message = "Enter your current password to change it"; messageIsError = true
                isSaving = false; return
            }
            body["currentPassword"] = currentPassword
            body["newPassword"] = newPassword
        }
        if let pic = profilePicBase64 { body["profilePic"] = pic }
        do {
            let resp: UpdateAccountResponse = try await APIService.shared.put("/account", body: body, token: app.token)
            if let newToken = resp.token { app.updateToken(newToken) }
            if let newUser = body["username"] { app.updateUsername(newUser) }
            message = "Saved ✓"; messageIsError = false
            currentPassword = ""; newPassword = ""
        } catch {
            message = (error as? APIError)?.errorDescription ?? "Update failed"
            messageIsError = true
        }
        isSaving = false
    }

    /// Kick off a catalog rebuild.
    ///
    /// Reported through the app-wide banner rather than this screen's own
    /// message line. The job outlives the screen — it runs on the server for
    /// minutes — so someone who starts it and goes back to browsing would
    /// otherwise never learn whether it even began.
    @MainActor func refreshCatalog() async {
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            let _: SimpleResponse = try await APIService.shared.post("/catalog/refresh", body: [:], token: app.token)
            app.report(success: "Catalog refresh started. It may take a few minutes.")
        } catch {
            app.report(error: error, whileTrying: "Catalog refresh")
        }
    }
}

// MARK: Watched Tab

struct WatchedOnlyTabView: View {
    @Environment(AppState.self) private var app
    @State private var items: [WatchedItem] = []
    @State private var isLoading = true
    @State private var isClearing = false
    @State private var confirmClear = false

    var body: some View {
        VStack(spacing: 0) {
            if !items.isEmpty {
                ClearListBar(
                    count: items.count,
                    label: "watched",
                    isClearing: isClearing,
                    action: { confirmClear = true }
                )
            }
            content
        }
        .confirmationDialog(
            "Clear your watched list?",
            isPresented: $confirmClear,
            titleVisibility: .visible
        ) {
            Button("Remove all \(items.count) titles", role: .destructive) {
                Task { await clearAll() }
            }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("This cannot be undone.")
        }
    }

    var content: some View {
        Group {
            if isLoading {
                VStack { Spacer(); ProgressView().tint(.mkAccent); Spacer() }
            } else if items.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    // A decorative glyph standing in for a missing screenful, not copy — the
                    // sentence beside it is what carries the meaning and scales. Sized to hold
                    // the empty state together rather than to be read.
                    Image(systemName: "checkmark.circle").font(.system(size: 44)).foregroundColor(.mkMuted)
                    Text("Nothing watched yet").font(.title3).bold().foregroundColor(.mkMuted)
                    Text("Mark titles as watched from the catalog, or import your Letterboxd watched.csv in Profile.")
                        .font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                        .multilineTextAlignment(.center).padding(.horizontal, 40)
                    Spacer()
                }
            } else {
                List {
                    ForEach(items) { item in
                        watchRow(item.itemId, title: item.title, mediaType: item.mediaType)
                    }
                    .onDelete { offsets in Task { await removeItem(at: offsets) } }
                }
                .listStyle(.plain)
                .background(Color.mkBackground)
            }
        }
        .task { await load() }
    }

    @MainActor func clearAll() async {
        isClearing = true
        // Optimistic: the list empties immediately and is reloaded from the
        // server if the call fails, so a slow network never looks like a no-op.
        let previous = items
        items = []
        do {
            let _: ToggleWatchedResponse = try await APIService.shared.delete("/watched", token: app.token)
            app.replaceWatchedIds([])
        } catch let err as APIError {
            items = previous
            if case .unauthorized = err { app.logout() }
        } catch {
            items = previous
        }
        isClearing = false
    }

    @ViewBuilder
    func watchRow(_ itemId: String, title: String?, mediaType: String?) -> some View {
        HStack(spacing: 12) {
            Image(systemName: (mediaType ?? "movie") == "tv" ? "tv" : "film")
                .foregroundColor(.mkAccent).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title ?? "Unknown Title").font(.subheadline.weight(.semibold)).foregroundColor(.mkText)
                Text((mediaType ?? "movie") == "tv" ? "TV Show" : "Movie")
                    .font(.caption).foregroundColor(.mkMuted)
            }
            Spacer()
            Image(systemName: "checkmark.circle.fill").foregroundColor(.green)
        }
        .listRowBackground(Color.mkSurface)
    }

    @MainActor func load() async {
        isLoading = true
        if let resp: WatchedListResponse = try? await APIService.shared.get("/watched", token: app.token) {
            let loaded = resp.items ?? []
            items = loaded
            app.replaceWatchedIds(loaded.map { $0.itemId })
        }
        isLoading = false
    }

    @MainActor func removeItem(at offsets: IndexSet) async {
        for i in offsets {
            let item = items[i]
            _ = try? await APIService.shared.delete("/watched/\(item.itemId)", token: app.token) as ToggleWatchedResponse
            app.setWatched(item.itemId, watched: false)
        }
        items.remove(atOffsets: offsets)
    }
}

/// Header bar above a saved list, carrying the count and a destructive clear.
/// Solid, not glass: it sits in the content column, not the floating layer.
struct ClearListBar: View {
    let count: Int
    let label: String
    let isClearing: Bool
    let action: () -> Void

    var body: some View {
        HStack {
            Text("\(count) \(count == 1 ? "title" : "titles")")
                .font(.footnote.weight(.semibold))
                .foregroundColor(.mkMuted)
            Spacer()
            Button(action: action) {
                HStack(spacing: 6) {
                    if isClearing {
                        ProgressView().scaleEffect(0.7).tint(.red)
                    } else {
                        Image(systemName: "trash").font(.caption.weight(.semibold))
                    }
                    Text(isClearing ? "Clearing…" : "Clear all")
                        .font(.footnote.weight(.semibold))
                }
                .foregroundColor(.red)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(Color.red.opacity(0.12), in: Capsule())
                .overlay(Capsule().stroke(Color.red.opacity(0.3), lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(isClearing)
            .accessibilityLabel("Clear entire \(label)")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }
}

// MARK: Watchlist Tab

/// Currently Watching — the third list.
///
/// It differs from the other two lists in one way: each row carries a sentence
/// about the show's schedule, and a dot when something has aired since the user
/// last said they were caught up. Both come from the server, which composes the
/// copy once so this app and the web app never say different things about the
/// same show.
struct CurrentlyWatchingTabView: View {
    @Environment(AppState.self) private var app
    @State private var items: [CurrentlyWatchingItem] = []
    @State private var isLoading = true
    @State private var isClearing = false
    @State private var confirmClear = false
    @State private var newEpisodesOnly = false
    /// Why the last load failed, when it did. Shown instead of the empty state:
    /// a list that could not be fetched is not a list with nothing in it.
    @State private var loadError: String?

    /// Filtered locally: the server already sorts new-first, and a round trip
    /// for a toggle the user may flip twice is not worth the latency.
    var visible: [CurrentlyWatchingItem] {
        newEpisodesOnly ? items.filter { $0.hasNewEpisode == true } : items
    }

    var newCount: Int { items.filter { $0.hasNewEpisode == true }.count }

    var body: some View {
        VStack(spacing: 0) {
            if !items.isEmpty {
                filterBar
                ClearListBar(
                    count: items.count,
                    label: "currently watching list",
                    isClearing: isClearing,
                    action: { confirmClear = true }
                )
            }
            content
        }
        .confirmationDialog(
            "Clear Currently Watching?",
            isPresented: $confirmClear,
            titleVisibility: .visible
        ) {
            Button("Remove all \(items.count) shows", role: .destructive) {
                Task { await clearAll() }
            }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("This cannot be undone.")
        }
    }

    var filterBar: some View {
        HStack {
            Button {
                withAnimation(.easeInOut(duration: 0.2)) { newEpisodesOnly.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: newEpisodesOnly ? "largecircle.fill.circle" : "circle")
                        .font(.caption.weight(.semibold))
                    Text("New episodes only")
                        .font(.footnote.weight(.semibold))
                }
                .foregroundColor(newEpisodesOnly ? .orange : .mkMuted)
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(
                    (newEpisodesOnly ? Color.orange.opacity(0.14) : Color.mkSubtleFill),
                    in: Capsule()
                )
                .overlay(
                    Capsule().stroke(
                        newEpisodesOnly ? Color.orange.opacity(0.4) : Color.mkBorder,
                        lineWidth: 1
                    )
                )
            }
            .buttonStyle(.plain)
            Spacer()
            if newCount > 0 {
                Text("\(newCount) with new episodes")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(.orange)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
    }

    var content: some View {
        Group {
            if isLoading && items.isEmpty {
                VStack { Spacer(); ProgressView().tint(.mkAccent); Spacer() }
            } else if items.isEmpty, let loadError {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "wifi.exclamationmark").font(.system(size: 44)).foregroundColor(.mkMuted)
                    Text("Couldn't load your shows").font(.title3).bold().foregroundColor(.mkMuted)
                    Text(loadError)
                        .font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                        .multilineTextAlignment(.center).padding(.horizontal, 40)
                    Button("Try again") { Task { await load() } }
                        .buttonStyle(.borderedProminent)
                        .tint(.mkAccent)
                    Spacer()
                }
            } else if items.isEmpty {
                emptyState(
                    icon: "play.tv",
                    title: "Nothing in progress",
                    detail: "Add a series from the catalog and this list will tell you what day new episodes land."
                )
            } else if visible.isEmpty {
                emptyState(
                    icon: "checkmark.circle",
                    title: "All caught up",
                    detail: "Nothing has aired since you last marked these shows as caught up."
                )
            } else {
                List {
                    if loadError != nil {
                        // The saved copy is on screen; say it may be out of date.
                        Label("Showing your saved list. Couldn't reach the server; pull to retry.",
                              systemImage: "wifi.exclamationmark")
                            .font(.caption)
                            .foregroundColor(.orange)
                            .listRowBackground(Color.orange.opacity(0.08))
                    }
                    ForEach(visible) { item in
                        showRow(item)
                    }
                    .onDelete { offsets in Task { await removeItem(at: offsets) } }
                }
                .listStyle(.plain)
                .background(Color.mkBackground)
                .refreshable { await load() }
            }
        }
        .task { await load() }
    }

    @ViewBuilder
    func emptyState(icon: String, title: String, detail: String) -> some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: icon).font(.system(size: 44)).foregroundColor(.mkMuted)
            Text(title).font(.title3).bold().foregroundColor(.mkMuted)
            Text(detail)
                .font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                .multilineTextAlignment(.center).padding(.horizontal, 40)
            Spacer()
        }
    }

    @ViewBuilder
    func showRow(_ item: CurrentlyWatchingItem) -> some View {
        let isNew = item.hasNewEpisode == true
        HStack(spacing: 12) {
            Image(systemName: isNew ? "play.tv.fill" : "play.tv")
                .foregroundColor(isNew ? .orange : .mkAccent)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title ?? "Unknown Title")
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(.mkText)
                HStack(spacing: 5) {
                    if isNew {
                        Circle().fill(Color.orange).frame(width: 6, height: 6)
                    }
                    Text(item.scheduleMessage ?? "Schedule not loaded yet")
                        .font(.caption)
                        .foregroundColor(isNew ? .orange : .mkMuted)
                }
            }
            Spacer()
            if isNew {
                Button {
                    Task { await markCaughtUp(item) }
                } label: {
                    Text("Caught up")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(.mkAccent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.mkAccent.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Mark \(item.title ?? "show") caught up")
            }
        }
        .listRowBackground(Color.mkSurface)
    }

    @MainActor func load() async {
        isLoading = true
        // The saved copy first, so the tab is never blank while the request is
        // out, and still has something on it if the request fails.
        if items.isEmpty,
           let data = CurrentlyWatchingSnapshot.load(),
           let saved = try? JSONDecoder().decode(CurrentlyWatchingResponse.self, from: data) {
            items = saved.items ?? []
        }
        do {
            let result: (value: CurrentlyWatchingResponse, data: Data) =
                try await APIService.shared.getWithData("/currently-watching", token: app.token)
            let loaded = result.value.items ?? []
            items = loaded
            loadError = nil
            CurrentlyWatchingSnapshot.save(result.data)
            app.replaceCurrentlyWatchingIds(loaded.map { $0.itemId })
        } catch APIError.unauthorized {
            app.logout()
        } catch {
            // This used to be `try?`, which turned every failure (no network, a
            // host that would not resolve, a server error) into an empty list
            // with "Nothing in progress" on it.
            // Leaving the tab cancels the request; that is not a failure.
            if Task.isCancelled { isLoading = false; return }
            loadError = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
        isLoading = false
    }

    @MainActor func markCaughtUp(_ item: CurrentlyWatchingItem) async {
        // Optimistic: the dot is the whole point of the row, so it should clear
        // the moment it is tapped rather than after a round trip.
        items = items.map { row in
            row.itemId == item.itemId ? row.markedCaughtUp() : row
        }
        do {
            let _: SimpleResponse = try await APIService.shared.post(
                "/currently-watching/\(item.itemId)/caught-up", body: [:], token: app.token
            )
        } catch {
            await load()
        }
    }

    @MainActor func clearAll() async {
        isClearing = true
        let previous = items
        items = []
        do {
            let _: ToggleWatchedResponse = try await APIService.shared.delete(
                "/currently-watching", token: app.token
            )
            app.replaceCurrentlyWatchingIds([])
            CurrentlyWatchingSnapshot.clear()
        } catch let err as APIError {
            items = previous
            if case .unauthorized = err { app.logout() }
        } catch {
            items = previous
        }
        isClearing = false
    }

    @MainActor func removeItem(at offsets: IndexSet) async {
        // `visible` is what the list is showing, so offsets index into it, not
        // into `items` — with the filter on those are different arrays.
        let doomed = offsets.map { visible[$0] }
        for item in doomed {
            _ = try? await APIService.shared.delete(
                "/currently-watching/\(item.itemId)", token: app.token
            ) as SimpleResponse
            app.setCurrentlyWatching(item.itemId, on: false)
        }
        let removedIds = Set(doomed.map { $0.itemId })
        items.removeAll { removedIds.contains($0.itemId) }
    }
}

struct WatchlistOnlyTabView: View {
    @Environment(AppState.self) private var app
    @State private var items: [WatchlistItem] = []
    @State private var isLoading = true
    @State private var isClearing = false
    @State private var confirmClear = false

    var body: some View {
        VStack(spacing: 0) {
            if !items.isEmpty {
                ClearListBar(
                    count: items.count,
                    label: "watchlist",
                    isClearing: isClearing,
                    action: { confirmClear = true }
                )
            }
            content
        }
        .confirmationDialog(
            "Clear your watchlist?",
            isPresented: $confirmClear,
            titleVisibility: .visible
        ) {
            Button("Remove all \(items.count) titles", role: .destructive) {
                Task { await clearAll() }
            }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("This cannot be undone.")
        }
    }

    var content: some View {
        Group {
            if isLoading {
                VStack { Spacer(); ProgressView().tint(.mkAccent); Spacer() }
            } else if items.isEmpty {
                VStack(spacing: 12) {
                    Spacer()
                    Image(systemName: "bookmark.circle").font(.system(size: 44)).foregroundColor(.mkMuted)
                    Text("Watchlist is empty").font(.title3).bold().foregroundColor(.mkMuted)
                    Text("Import your Letterboxd watchlist.csv in Profile, or add titles from the catalog.")
                        .font(.subheadline).foregroundColor(.mkMuted.opacity(0.7))
                        .multilineTextAlignment(.center).padding(.horizontal, 40)
                    Spacer()
                }
            } else {
                List {
                    ForEach(items) { item in
                        watchRow(item.itemId, title: item.title, mediaType: item.mediaType)
                    }
                    .onDelete { offsets in Task { await removeItem(at: offsets) } }
                }
                .listStyle(.plain)
                .background(Color.mkBackground)
            }
        }
        .task { await load() }
    }

    @MainActor func clearAll() async {
        isClearing = true
        let previous = items
        items = []
        do {
            let _: ToggleWatchedResponse = try await APIService.shared.delete("/watchlist", token: app.token)
            app.replaceWatchlistIds([])
        } catch let err as APIError {
            items = previous
            if case .unauthorized = err { app.logout() }
        } catch {
            items = previous
        }
        isClearing = false
    }

    @ViewBuilder
    func watchRow(_ itemId: String, title: String?, mediaType: String?) -> some View {
        HStack(spacing: 12) {
            Image(systemName: (mediaType ?? "movie") == "tv" ? "tv" : "film")
                .foregroundColor(.mkAccent).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                Text(title ?? "Unknown Title").font(.subheadline.weight(.semibold)).foregroundColor(.mkText)
                Text((mediaType ?? "movie") == "tv" ? "TV Show" : "Movie")
                    .font(.caption).foregroundColor(.mkMuted)
            }
            Spacer()
            Image(systemName: "bookmark.fill").foregroundColor(.mkAccent)
        }
        .listRowBackground(Color.mkSurface)
    }

    @MainActor func load() async {
        isLoading = true
        if let resp: WatchlistResponse = try? await APIService.shared.get("/watchlist", token: app.token) {
            let loaded = resp.items ?? []
            items = loaded
            app.replaceWatchlistIds(loaded.map { $0.itemId })
        }
        isLoading = false
    }

    @MainActor func removeItem(at offsets: IndexSet) async {
        for i in offsets {
            let item = items[i]
            _ = try? await APIService.shared.delete("/watchlist/\(item.itemId)", token: app.token) as SimpleResponse
            app.setWatchlisted(item.itemId, on: false)
        }
        items.remove(atOffsets: offsets)
    }
}
