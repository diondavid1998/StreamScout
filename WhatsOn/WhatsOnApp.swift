//
//  WhatsOnApp.swift
//  WhatsOn
//
//  Created by Dion David on 4/7/26.
//

import SwiftUI
import UserNotifications
import Observation
import CoreImage
import CoreImage.CIFilterBuiltins
import UIKit
import CryptoKit

@main
struct WhatsOnApp: App {
    @State private var themeManager = ThemeManager.shared

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environment(themeManager)
                // Follows the palette, not the device. Pinning this to .dark left the
                // light theme drawing dark system controls on a near-white page.
                .preferredColorScheme(themeManager.colorScheme)
        }
    }
}

// MARK: - Brand

enum Brand {
    static let wordmark = "WhatsOn"
    static let displayName = "WhatsOn"
}

// MARK: - Themes

/// WCAG relative luminance, 0 (black) to 1 (white).
///
/// Used to decide whether an overlay, a divider or a glyph should be drawn in
/// white or in black. Hardcoding white made every hairline and monogram vanish
/// on the light palettes and on bright brand colours like Pluto's yellow.
func relativeLuminance(_ color: Color) -> Double {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a)
    func channel(_ c: CGFloat) -> Double {
        let v = Double(c)
        return v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/// White and black text contrast equally against this luminance at 0.179, so
/// anything above it wants dark ink on top.
private let inkFlipLuminance = 0.179

struct AppTheme: Identifiable, Equatable {
    let id: String
    let name: String
    let background: Color
    let surface: Color
    let card: Color
    let accent: Color
    let accentAlt: Color
    let onAccent: Color
    /// The accent as a filled button, where `onAccent` text sits on it. Only a
    /// theme whose accent is too light for its own text needs a deeper one.
    var accentFill: Color? = nil
    let text: Color
    let muted: Color
    let border: Color
    let tv: Color
    let meshTopLeading: Color
    let meshTop: Color
    let meshTopTrailing: Color
    let meshLeading: Color
    let meshCenter: Color
    let meshTrailing: Color
    let meshBottomLeading: Color
    let meshBottom: Color
    let meshBottomTrailing: Color

    // MARK: Derived tokens
    //
    // Separators, translucent fills and placeholder blocks used to be painted
    // as a fixed `Color.white.opacity(...)`. On a light palette that is white
    // on near-white: the score strip lost its surface, its dividers and its
    // border all at once. These flip with the background instead.

    /// True when the page is bright enough that white overlays disappear.
    var isLight: Bool { relativeLuminance(background) > inkFlipLuminance }

    /// The ink that reads against `background`.
    var overlayInk: Color { isLight ? .black : .white }

    /// Hairline separators and 1pt strokes.
    var hairline: Color { overlayInk.opacity(isLight ? 0.14 : 0.07) }

    /// A stroke that has to hold its own against artwork, e.g. a poster edge.
    var strongHairline: Color { overlayInk.opacity(isLight ? 0.18 : 0.14) }

    /// The wash behind grouped content such as the score strip.
    var subtleFill: Color { overlayInk.opacity(isLight ? 0.06 : 0.045) }

    /// Stand-in block for a service with neither logo nor resolvable brand.
    var placeholderFill: Color { overlayInk.opacity(isLight ? 0.20 : 0.28) }

    /// Keeps system chrome — sheets, keyboards, spinners — in step with the palette.
    var colorScheme: ColorScheme { isLight ? .light : .dark }

    /// The redesign's palette, taken from the Figma design system page:
    /// Canvas #09090E, Surface #16161F, Elevated #1F1D29, Accent #E83D66,
    /// Violet #8266E8, Text #F7F5FA, muted #9E96AB, border #302E3D. Flat rather
    /// than meshed: the design has no gradient behind its screens, so every
    /// mesh point sits on the canvas colour.
    static let whatsOn = AppTheme(
        id: "whatson",
        name: "WhatsOn",
        background: Color(hex: "#09090E"),
        surface: Color(hex: "#16161F"),
        card: Color(hex: "#1F1D29"),
        accent: Color(hex: "#E83D66"),
        accentAlt: Color(hex: "#8266E8"),
        onAccent: Color(hex: "#F7F5FA"),
        // #E83D66 leaves white text at 3.7:1; this is 4.8:1. The accent itself
        // stays for text and icons, which need the lighter shade on this canvas.
        accentFill: Color(hex: "#CF2850"),
        text: Color(hex: "#F7F5FA"),
        muted: Color(hex: "#9E96AB"),
        border: Color(hex: "#302E3D"),
        tv: Color(hex: "#F5AD4D"),
        meshTopLeading:     Color(hex: "#09090E"),
        meshTop:            Color(hex: "#09090E"),
        meshTopTrailing:    Color(hex: "#09090E"),
        meshLeading:        Color(hex: "#09090E"),
        meshCenter:         Color(hex: "#09090E"),
        meshTrailing:       Color(hex: "#09090E"),
        meshBottomLeading:  Color(hex: "#09090E"),
        meshBottom:         Color(hex: "#09090E"),
        meshBottomTrailing: Color(hex: "#09090E")
    )

    static let signatureViolet = AppTheme(
        id: "signature_violet",
        name: "Signature Violet",
        background: Color(hex: "#0A0B14"),
        surface: Color(hex: "#121525"),
        card: Color(hex: "#171B2E"),
        accent: Color(hex: "#8C7BFF"),
        accentAlt: Color(hex: "#5B8CFF"),
        onAccent: Color(hex: "#1F1B38"),
        text: Color(hex: "#EEF1FF"),
        muted: Color(hex: "#8F98B5"),
        border: Color.white.opacity(0.09),
        tv: Color(hex: "#FFB259"),
        meshTopLeading:     Color(hex: "#1A1440"),
        meshTop:            Color(hex: "#141B4A"),
        meshTopTrailing:    Color(hex: "#0F1638"),
        meshLeading:        Color(hex: "#14103A"),
        meshCenter:         Color(hex: "#191540"),
        meshTrailing:       Color(hex: "#121A44"),
        meshBottomLeading:  Color(hex: "#0E0C2A"),
        meshBottom:         Color(hex: "#110F30"),
        meshBottomTrailing: Color(hex: "#0C0A24")
    )

    static let midnightBlue = AppTheme(
        id: "midnight_blue",
        name: "Midnight Blue",
        background: Color(hex: "#06080F"),
        surface: Color(hex: "#0E1322"),
        card: Color(hex: "#151B2E"),
        accent: Color(hex: "#5B8CFF"),
        accentAlt: Color(hex: "#3B5BDB"),
        onAccent: Color(hex: "#15203B"),
        text: Color(hex: "#EAF0FF"),
        muted: Color(hex: "#8997B8"),
        border: Color.white.opacity(0.1),
        tv: Color(hex: "#FF9E4D"),
        meshTopLeading:     Color(hex: "#111828"),
        meshTop:            Color(hex: "#0D1A30"),
        meshTopTrailing:    Color(hex: "#0A1522"),
        meshLeading:        Color(hex: "#0C1220"),
        meshCenter:         Color(hex: "#101828"),
        meshTrailing:       Color(hex: "#0B1626"),
        meshBottomLeading:  Color(hex: "#080C18"),
        meshBottom:         Color(hex: "#090E1C"),
        meshBottomTrailing: Color(hex: "#060810")
    )

    static let sunsetAmber = AppTheme(
        id: "sunset_amber",
        name: "Sunset Amber",
        background: Color(hex: "#120C0A"),
        surface: Color(hex: "#1D1512"),
        card: Color(hex: "#281D1A"),
        accent: Color(hex: "#FF8A5B"),
        accentAlt: Color(hex: "#FF5E9E"),
        onAccent: Color(hex: "#542E1E"),
        text: Color(hex: "#FFF0EA"),
        muted: Color(hex: "#C7A093"),
        border: Color.white.opacity(0.1),
        tv: Color(hex: "#5EA6FF"),
        meshTopLeading:     Color(hex: "#271812"),
        meshTop:            Color(hex: "#221410"),
        meshTopTrailing:    Color(hex: "#1E1210"),
        meshLeading:        Color(hex: "#1C100E"),
        meshCenter:         Color(hex: "#201410"),
        meshTrailing:       Color(hex: "#1A1210"),
        meshBottomLeading:  Color(hex: "#160E0C"),
        meshBottom:         Color(hex: "#140C0A"),
        meshBottomTrailing: Color(hex: "#120C0A")
    )

    static let oceanTeal = AppTheme(
        id: "ocean_teal",
        name: "Ocean Teal",
        background: Color(hex: "#05100F"),
        surface: Color(hex: "#0D1B1A"),
        card: Color(hex: "#132523"),
        accent: Color(hex: "#2FD9C4"),
        accentAlt: Color(hex: "#3E9BFF"),
        onAccent: Color(hex: "#12524A"),
        text: Color(hex: "#E8FFF9"),
        muted: Color(hex: "#8FBDB7"),
        border: Color.white.opacity(0.1),
        tv: Color(hex: "#FF7EA8"),
        meshTopLeading:     Color(hex: "#112220"),
        meshTop:            Color(hex: "#0E201E"),
        meshTopTrailing:    Color(hex: "#0C1C1A"),
        meshLeading:        Color(hex: "#0A1816"),
        meshCenter:         Color(hex: "#0F1E1C"),
        meshTrailing:       Color(hex: "#0B1C1A"),
        meshBottomLeading:  Color(hex: "#071412"),
        meshBottom:         Color(hex: "#081614"),
        meshBottomTrailing: Color(hex: "#05100F")
    )

    static let crimsonNoir = AppTheme(
        id: "crimson_noir",
        name: "Crimson Noir",
        background: Color(hex: "#0B0B0B"),
        surface: Color(hex: "#151214"),
        card: Color(hex: "#1F171B"),
        accent: Color(hex: "#E23A55"),
        accentAlt: Color(hex: "#8C1024"),
        onAccent: Color(hex: "#170309"),
        text: Color(hex: "#F9EEF1"),
        muted: Color(hex: "#B48D97"),
        border: Color.white.opacity(0.1),
        tv: Color(hex: "#5EA6FF"),
        meshTopLeading:     Color(hex: "#211418"),
        meshTop:            Color(hex: "#1C1214"),
        meshTopTrailing:    Color(hex: "#181012"),
        meshLeading:        Color(hex: "#160E10"),
        meshCenter:         Color(hex: "#1A1014"),
        meshTrailing:       Color(hex: "#160E12"),
        meshBottomLeading:  Color(hex: "#100A0C"),
        meshBottom:         Color(hex: "#0E0A0C"),
        meshBottomTrailing: Color(hex: "#0B0B0B")
    )

    static let graphiteMinimal = AppTheme(
        id: "graphite_minimal",
        name: "Graphite Minimal",
        background: Color(hex: "#0C0D10"),
        surface: Color(hex: "#15171C"),
        card: Color(hex: "#1D2027"),
        accent: Color(hex: "#7DA2FF"),
        accentAlt: Color(hex: "#4A6BB8"),
        onAccent: Color(hex: "#27324F"),
        text: Color(hex: "#F0F2F7"),
        muted: Color(hex: "#868D9E"),
        border: Color.white.opacity(0.1),
        tv: Color(hex: "#FF9A62"),
        meshTopLeading:     Color(hex: "#1C1E24"),
        meshTop:            Color(hex: "#181A20"),
        meshTopTrailing:    Color(hex: "#15171C"),
        meshLeading:        Color(hex: "#131518"),
        meshCenter:         Color(hex: "#171920"),
        meshTrailing:       Color(hex: "#14161C"),
        meshBottomLeading:  Color(hex: "#0F1014"),
        meshBottom:         Color(hex: "#0D0E12"),
        meshBottomTrailing: Color(hex: "#0C0D10")
    )

    static let monochrome = AppTheme(
        id: "monochrome",
        name: "Monochrome",
        background: Color(hex: "#000000"),
        surface: Color(hex: "#101010"),
        card: Color(hex: "#181818"),
        accent: Color(hex: "#FFFFFF"),
        accentAlt: Color(hex: "#B0B0B0"),
        onAccent: .black,
        text: Color(hex: "#F2F2F2"),
        muted: Color(hex: "#9A9A9A"),
        border: Color.white.opacity(0.18),
        tv: Color(hex: "#6CAEFF"),
        meshTopLeading:     Color(hex: "#181818"),
        meshTop:            Color(hex: "#161616"),
        meshTopTrailing:    Color(hex: "#141414"),
        meshLeading:        Color(hex: "#121212"),
        meshCenter:         Color(hex: "#161616"),
        meshTrailing:       Color(hex: "#121212"),
        meshBottomLeading:  Color(hex: "#0A0A0A"),
        meshBottom:         Color(hex: "#080808"),
        meshBottomTrailing: Color(hex: "#000000")
    )

    static let vibrantNeon = AppTheme(
        id: "vibrant_neon",
        name: "Vibrant Neon",
        background: Color(hex: "#0A0512"),
        surface: Color(hex: "#151025"),
        card: Color(hex: "#201632"),
        accent: Color(hex: "#B24BFF"),
        accentAlt: Color(hex: "#3EE0FF"),
        onAccent: Color(hex: "#180A22"),
        text: Color(hex: "#F7EEFF"),
        muted: Color(hex: "#B59BC9"),
        border: Color.white.opacity(0.1),
        tv: Color(hex: "#3EE0FF"),
        meshTopLeading:     Color(hex: "#1C1230"),
        meshTop:            Color(hex: "#181030"),
        meshTopTrailing:    Color(hex: "#130E28"),
        meshLeading:        Color(hex: "#120A22"),
        meshCenter:         Color(hex: "#181030"),
        meshTrailing:       Color(hex: "#130E2A"),
        meshBottomLeading:  Color(hex: "#0D0818"),
        meshBottom:         Color(hex: "#0C0718"),
        meshBottomTrailing: Color(hex: "#0A0512")
    )

    /// The one light theme. A cinema programme: cool paper, ink text, seat red.
    /// Its `border` is a black hairline — a white one is invisible on paper.
    static let projection = AppTheme(
        id: "projection",
        name: "Projection",
        background: Color(hex: "#EEF0F4"),
        surface: Color(hex: "#F7F8FA"),
        card: Color(hex: "#FFFFFF"),
        accent: Color(hex: "#C0263C"),
        accentAlt: Color(hex: "#7A1628"),
        onAccent: Color(hex: "#FFFFFF"),
        text: Color(hex: "#14161B"),
        muted: Color(hex: "#5C6371"),
        border: Color.black.opacity(0.10),
        tv: Color(hex: "#1F6FB8"),
        meshTopLeading: Color(hex: "#E9DCE2"),
        meshTop: Color(hex: "#E6E1E6"),
        meshTopTrailing: Color(hex: "#ECE6EB"),
        meshLeading: Color(hex: "#E5DFE4"),
        meshCenter: Color(hex: "#EBE4E9"),
        meshTrailing: Color(hex: "#E8E5EA"),
        meshBottomLeading: Color(hex: "#ECE8ED"),
        meshBottom: Color(hex: "#EBE9EE"),
        meshBottomTrailing: Color(hex: "#EDECF0")
    )

    /// Warm film stock. `onAccent` is near-black — white type on this gold would
    /// sit at 1.9:1 and vanish.
    static let kodachrome = AppTheme(
        id: "kodachrome",
        name: "Kodachrome",
        background: Color(hex: "#14110B"),
        surface: Color(hex: "#1F1A11"),
        card: Color(hex: "#292217"),
        accent: Color(hex: "#F2B32C"),
        accentAlt: Color(hex: "#E2762B"),
        onAccent: Color(hex: "#241A06"),
        text: Color(hex: "#FFF6E4"),
        muted: Color(hex: "#B3A183"),
        border: Color.white.opacity(0.10),
        tv: Color(hex: "#35A7E8"),
        meshTopLeading: Color(hex: "#382A0E"),
        meshTop: Color(hex: "#2F1C0D"),
        meshTopTrailing: Color(hex: "#281F0C"),
        meshLeading: Color(hex: "#2C1B0C"),
        meshCenter: Color(hex: "#35280E"),
        meshTrailing: Color(hex: "#29190C"),
        meshBottomLeading: Color(hex: "#1E180A"),
        meshBottom: Color(hex: "#20150B"),
        meshBottomTrailing: Color(hex: "#1A1409")
    )

    /// The only green accent in the set; coral marks series against it.
    static let cascade = AppTheme(
        id: "cascade",
        name: "Cascade",
        background: Color(hex: "#07120D"),
        surface: Color(hex: "#0E1F17"),
        card: Color(hex: "#142B20"),
        accent: Color(hex: "#34C86A"),
        accentAlt: Color(hex: "#1E9E7F"),
        onAccent: Color(hex: "#04180D"),
        text: Color(hex: "#E9FFF2"),
        muted: Color(hex: "#8AB49B"),
        border: Color.white.opacity(0.09),
        tv: Color(hex: "#FF8A5B"),
        meshTopLeading: Color(hex: "#0E2F1B"),
        meshTop: Color(hex: "#09231B"),
        meshTopTrailing: Color(hex: "#0A2214"),
        meshLeading: Color(hex: "#09211A"),
        meshCenter: Color(hex: "#0D2D19"),
        meshTrailing: Color(hex: "#081F18"),
        meshBottomLeading: Color(hex: "#091A10"),
        meshBottom: Color(hex: "#071913"),
        meshBottomTrailing: Color(hex: "#07160E")
    )

    /// Theatre marquee at night — the loudest option, and the only magenta.
    static let marquee = AppTheme(
        id: "marquee",
        name: "Marquee",
        background: Color(hex: "#0B0910"),
        surface: Color(hex: "#16111D"),
        card: Color(hex: "#1F1829"),
        accent: Color(hex: "#FF3D8B"),
        accentAlt: Color(hex: "#A020C4"),
        onAccent: Color(hex: "#2A0413"),
        text: Color(hex: "#FFEBF4"),
        muted: Color(hex: "#B294AA"),
        border: Color.white.opacity(0.10),
        tv: Color(hex: "#FFC24D"),
        meshTopLeading: Color(hex: "#351123"),
        meshTop: Color(hex: "#200A28"),
        meshTopTrailing: Color(hex: "#240C1A"),
        meshLeading: Color(hex: "#1E0A25"),
        meshCenter: Color(hex: "#320F21"),
        meshTrailing: Color(hex: "#1B0923"),
        meshBottomLeading: Color(hex: "#190A14"),
        meshBottom: Color(hex: "#15091B"),
        meshBottomTrailing: Color(hex: "#140912")
    )

    /// Graphite’s restraint with an accent that actually outranks body text.
    /// Second light option, warmer than Projection: paper rather than screen.
    static let broadsheet = AppTheme(
        id: "broadsheet",
        name: "Broadsheet",
        background: Color(hex: "#F2EFE7"),
        surface: Color(hex: "#FAF8F2"),
        card: Color(hex: "#FFFFFF"),
        accent: Color(hex: "#1F5FA8"),
        accentAlt: Color(hex: "#123C6B"),
        onAccent: Color(hex: "#FFFFFF"),
        text: Color(hex: "#1A1814"),
        muted: Color(hex: "#5E5849"),
        border: Color.black.opacity(0.10),
        tv: Color(hex: "#B0532A"),
        meshTopLeading:     Color(hex: "#EFE7D8"),
        meshTop:            Color(hex: "#F2ECE0"),
        meshTopTrailing:    Color(hex: "#EDE9DE"),
        meshLeading:        Color(hex: "#F0EADC"),
        meshCenter:         Color(hex: "#F4F0E6"),
        meshTrailing:       Color(hex: "#EFECE3"),
        meshBottomLeading:  Color(hex: "#F2EFE7"),
        meshBottom:         Color(hex: "#F5F2EA"),
        meshBottomTrailing: Color(hex: "#F3F1E9")
    )

    static let all: [AppTheme] = [
        .whatsOn,
        .signatureViolet,
        .midnightBlue,
        .kodachrome,
        .cascade,
        .marquee,
        .sunsetAmber,
        .oceanTeal,
        .crimsonNoir,
        .graphiteMinimal,
        .monochrome,
        .vibrantNeon,
        .projection,
        .broadsheet
    ]

    static let defaultTheme: AppTheme = .whatsOn

    static func theme(with id: String) -> AppTheme {
        all.first(where: { $0.id == id }) ?? defaultTheme
    }
}

@Observable
final class ThemeManager {
    static let shared = ThemeManager()
    private(set) var current: AppTheme = .defaultTheme

    // Derived once per theme change rather than on every read. Working out
    // whether a palette is light costs a UIColor conversion, and a scrolling
    // feed reads these tokens on every hairline of every card.
    private(set) var isLight: Bool = AppTheme.defaultTheme.isLight
    private(set) var hairline: Color = AppTheme.defaultTheme.hairline
    private(set) var strongHairline: Color = AppTheme.defaultTheme.strongHairline
    private(set) var subtleFill: Color = AppTheme.defaultTheme.subtleFill
    private(set) var placeholderFill: Color = AppTheme.defaultTheme.placeholderFill
    private(set) var colorScheme: ColorScheme = AppTheme.defaultTheme.colorScheme

    private init() {}

    func applyTheme(id: String) {
        applyTheme(AppTheme.theme(with: id))
    }

    func applyTheme(_ theme: AppTheme) {
        current = theme
        isLight = theme.isLight
        hairline = theme.hairline
        strongHairline = theme.strongHairline
        subtleFill = theme.subtleFill
        placeholderFill = theme.placeholderFill
        colorScheme = theme.colorScheme
    }
}

// MARK: - Design Tokens

extension Color {
    init(hex: String) {
        var hex = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        if hex.count == 3 {
            hex = hex.map { "\($0)\($0)" }.joined()
        }
        var int: UInt64 = 0
        Scanner(string: hex).scanHexInt64(&int)
        self.init(
            red: Double((int >> 16) & 0xFF) / 255.0,
            green: Double((int >> 8) & 0xFF) / 255.0,
            blue: Double(int & 0xFF) / 255.0
        )
    }

    static var mkBackground: Color { ThemeManager.shared.current.background }
    static var mkSurface: Color { ThemeManager.shared.current.surface }
    static var mkCard: Color { ThemeManager.shared.current.card }
    static var mkAccent: Color { ThemeManager.shared.current.accent }
    /// Behind `mkOnAccent` text: filled buttons and selected chips.
    static var mkAccentFill: Color { ThemeManager.shared.current.accentFill ?? .mkAccent }
    static var mkAccentAlt: Color { ThemeManager.shared.current.accentAlt }
    static var mkOnAccent: Color { ThemeManager.shared.current.onAccent }
    static var mkText: Color { ThemeManager.shared.current.text }
    static var mkMuted: Color { ThemeManager.shared.current.muted }
    static var mkBorder: Color { ThemeManager.shared.current.border }
    static var mkTV: Color { ThemeManager.shared.current.tv }
    static var mkHairline: Color { ThemeManager.shared.hairline }
    static var mkStrongHairline: Color { ThemeManager.shared.strongHairline }
    static var mkSubtleFill: Color { ThemeManager.shared.subtleFill }
    static var mkPlaceholderFill: Color { ThemeManager.shared.placeholderFill }
    // The redesign's supporting colours. Fixed rather than per theme: they
    // tell series apart in charts and give poster tiles and service chips
    // their tint, and those meanings should not move when the palette does.
    static let mkViolet = Color(hex: "#8266E8")
    static let mkTeal = Color(hex: "#33B3A8")
    static let mkGold = Color(hex: "#F5AD4D")
    static let mkBlue = Color(hex: "#478AE8")
    static var mkElevated: Color { ThemeManager.shared.current.card }

    static var mkMeshTopLeading: Color { ThemeManager.shared.current.meshTopLeading }
    static var mkMeshTop: Color { ThemeManager.shared.current.meshTop }
    static var mkMeshTopTrailing: Color { ThemeManager.shared.current.meshTopTrailing }
    static var mkMeshLeading: Color { ThemeManager.shared.current.meshLeading }
    static var mkMeshCenter: Color { ThemeManager.shared.current.meshCenter }
    static var mkMeshTrailing: Color { ThemeManager.shared.current.meshTrailing }
    static var mkMeshBottomLeading: Color { ThemeManager.shared.current.meshBottomLeading }
    static var mkMeshBottom: Color { ThemeManager.shared.current.meshBottom }
    static var mkMeshBottomTrailing: Color { ThemeManager.shared.current.meshBottomTrailing }
}

// MARK: - Streaming Platforms

struct StreamingPlatform: Identifiable {
    let id: String
    let key: String
    let name: String
    /// Must match an image set in Assets.xcassets. `nil` for services with no
    /// bundled artwork — the UI draws `monogram` instead.
    let logoAsset: String?
    let accentColor: Color

    /// Black or white, whichever stays legible on `accentColor`. A fixed white
    /// monogram was invisible on Pluto TV's yellow and Apple's silver.
    ///
    /// Resolved in `init` so the list below reads the same as before and the
    /// luminance is worked out once per service, not once per drawn tile.
    let onAccentColor: Color

    init(id: String, key: String, name: String, logoAsset: String?, accentColor: Color) {
        self.id = id
        self.key = key
        self.name = name
        self.logoAsset = logoAsset
        self.accentColor = accentColor
        self.onAccentColor = relativeLuminance(accentColor) > inkFlipLuminance ? .black : .white
    }

    /// First letters of the service name, for tiles with no logo asset.
    var monogram: String {
        let words = name.split(whereSeparator: { $0 == " " || $0 == "+" })
        if words.count == 1 { return String(words[0].prefix(2)).uppercased() }
        return words.prefix(2).map { String($0.prefix(1)) }.joined().uppercased()
    }
}

// MARK: - Languages

struct AppLanguage: Identifiable {
    let id: String
    let key: String
    let label: String
}

let allLanguages: [AppLanguage] = [
    .init(id: "en", key: "en", label: "English"),
    .init(id: "es", key: "es", label: "Spanish"),
    .init(id: "fr", key: "fr", label: "French"),
    .init(id: "de", key: "de", label: "German"),
    .init(id: "it", key: "it", label: "Italian"),
    .init(id: "pt", key: "pt", label: "Portuguese"),
    .init(id: "ja", key: "ja", label: "Japanese"),
    .init(id: "ko", key: "ko", label: "Korean"),
    .init(id: "hi", key: "hi", label: "Hindi"),
    .init(id: "zh", key: "zh", label: "Mandarin"),
    .init(id: "cn", key: "cn", label: "Cantonese"),
    .init(id: "ta", key: "ta", label: "Tamil"),
    .init(id: "te", key: "te", label: "Telugu"),
    .init(id: "ml", key: "ml", label: "Malayalam"),
]

// MARK: - Streaming Platforms

// Keys and names must match PLATFORM_CONFIG in backend/movieService.js — the key
// is what the API stores, and availability chips are matched on the name.
let allPlatforms: [StreamingPlatform] = [
    .init(id: "netflix",     key: "netflix",     name: "Netflix",             logoAsset: "netflix",       accentColor: Color(red: 0.898, green: 0.031, blue: 0.078)),
    .init(id: "hulu",        key: "hulu",        name: "Hulu",                logoAsset: "hulu",          accentColor: Color(red: 0.110, green: 0.910, blue: 0.514)),
    .init(id: "prime",       key: "prime",       name: "Prime Video",         logoAsset: "prime",         accentColor: Color(red: 0.000, green: 0.659, blue: 0.882)),
    .init(id: "disney",      key: "disney",      name: "Disney+",             logoAsset: "disneyplus",    accentColor: Color(red: 0.067, green: 0.235, blue: 0.812)),
    .init(id: "apple",       key: "apple",       name: "Apple TV+",           logoAsset: "appletv",       accentColor: Color(red: 0.800, green: 0.800, blue: 0.800)),
    .init(id: "max",         key: "max",         name: "Max",                 logoAsset: "max",           accentColor: Color(red: 0.000, green: 0.169, blue: 0.906)),
    .init(id: "peacock",     key: "peacock",     name: "Peacock",             logoAsset: "peacock",       accentColor: Color(red: 0.000, green: 0.784, blue: 1.000)),
    .init(id: "paramount",   key: "paramount",   name: "Paramount+",          logoAsset: "paramountplus", accentColor: Color(red: 0.000, green: 0.392, blue: 1.000)),
    .init(id: "crunchyroll", key: "crunchyroll", name: "Crunchyroll",         logoAsset: "crunchyroll",   accentColor: Color(red: 0.957, green: 0.459, blue: 0.129)),
    .init(id: "tubi",        key: "tubi",        name: "Tubi",                logoAsset: "tubi",          accentColor: Color(red: 0.949, green: 0.318, blue: 0.071)),
    .init(id: "starz",       key: "starz",       name: "Starz",               logoAsset: nil,             accentColor: Color(red: 0.145, green: 0.145, blue: 0.145)),
    .init(id: "showtime",    key: "showtime",    name: "Showtime",            logoAsset: nil,             accentColor: Color(red: 0.800, green: 0.000, blue: 0.000)),
    .init(id: "amc",         key: "amc",         name: "AMC+",                logoAsset: nil,             accentColor: Color(red: 0.000, green: 0.600, blue: 0.800)),
    .init(id: "pluto",       key: "pluto",       name: "Pluto TV",            logoAsset: nil,             accentColor: Color(red: 0.996, green: 0.882, blue: 0.000)),
    .init(id: "mubi",        key: "mubi",        name: "MUBI",                logoAsset: nil,             accentColor: Color(red: 0.055, green: 0.063, blue: 0.129)),
    // Not a subscription — a tier. Picking it says "also show me what I could
    // rent right now", and the card then names the storefronts. Last in
    // the list because it is the one entry that is not a service you already
    // pay for.
    //
    // Rentals only, and never Fandango — the server applies both rules.
    //
    // VOD, not PVOD: PVOD means the premium window specifically, and nothing in
    // the data distinguishes a twenty-pound new release from a four-pound
    // catalogue rental. This tile answers "can I rent it right now".
    .init(id: "vod",         key: "vod",         name: "VOD",                 logoAsset: nil,             accentColor: Color(red: 1.000, green: 0.761, blue: 0.302)),
]

/// Keys that shipped under an older name, mapped to what they are called now.
///
/// A stored selection is pruned against `knownPlatformKeys` on launch, so a
/// rename without this entry would quietly un-pick the tile for anyone who had
/// chosen it — no error, no empty state, just a setting that reverted. The
/// server runs the matching one-off migration on its own copy.
let renamedPlatformKeys: [String: String] = ["pvod": "vod"]

/// The rent-or-buy tier's key. Named because it is the one entry that is not a
/// subscription, so several places have to treat it differently — it is worded
/// "Rent" in the catalog's service filter, and it is the only key whose
/// titles carry `purchaseOn` rather than `availableOn`.
let vodPlatformKey = "vod"

/// The keys `allPlatforms` covers, for pruning a stored selection.
let knownPlatformKeys: Set<String> = Set(allPlatforms.map(\.key))

/// The canonical form of a service selection, whatever it came from.
///
/// A key is not a label: it is stored on the device, stored on the server, sent
/// as the catalog's service filter, and part of the cache scope. A stale one is
/// not a cosmetic problem — it is absent from the settings screen while still
/// being sent on every request, and it matches nothing.
///
/// Applied wherever a selection enters the app, which has to include the
/// server's answer. Migrating only the copy read from disk at launch meant the
/// next `GET /platforms` wrote the old key straight back over it.
func canonicalPlatformKeys(_ keys: [String]) -> [String] {
    var seen = Set<String>()
    return keys
        .map { renamedPlatformKeys[$0] ?? $0 }
        .filter { knownPlatformKeys.contains($0) && seen.insert($0).inserted }
}

// MARK: - Local Notifications

/// A system notification for work that finished while the app was not on screen.
///
/// The in-app banner covers the case where someone is still in the app — it
/// follows them between screens, which is what most of this is for. What it
/// cannot do is reach someone who switched to another app or locked the phone,
/// and a Letterboxd import is exactly the job someone starts and walks away
/// from. That is the gap this fills, and the only gap: if the app is on screen
/// when the work finishes, nothing is posted, because the banner has already
/// said it and two notices for one event is noise.
///
/// Permission is asked for at the first import rather than at launch. A prompt
/// on first run, before anyone has seen what the app does, is the one most
/// likely to be refused — and a refusal is permanent unless the reader goes to
/// Settings. Asked at the moment it is about to be useful, the request explains
/// itself.
@MainActor
enum LocalNotifier {
    /// Whether we have already asked this install. Not a record of the answer —
    /// the system owns that — only of whether the prompt has been shown, so a
    /// reader who said no is not asked again on every import.
    private static let askedKey = "mk_notifications_requested"

    /// Ask, if this install has never been asked.
    ///
    /// Returns whether notifications can actually be posted, so a caller can
    /// decide not to bother with the rest of the work.
    /// True when running under XCTest.
    ///
    /// The unit tests are hosted in the app, so anything that reaches
    /// `UNUserNotificationCenter` from a test reaches the real one — and a test
    /// that exercises the import would put a system permission alert on the
    /// simulator, where it sits unanswered and takes the rest of the run with
    /// it. Nothing about the prompt is worth testing; that it is *not* shown
    /// during a test very much is.
    private static var isRunningTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }

    @discardableResult
    static func requestPermissionIfNeeded(
        defaults: UserDefaults = .standard
    ) async -> Bool {
        guard !isRunningTests else { return false }
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()

        switch settings.authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            return true
        case .denied:
            // Answered already, and the answer was no. Asking again does
            // nothing — iOS will not show the prompt a second time.
            return false
        default:
            guard !defaults.bool(forKey: askedKey) else { return false }
            defaults.set(true, forKey: askedKey)
            return (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
        }
    }

    /// Post a notification, but only if the app is not on screen.
    ///
    /// The foreground check is the point: it is what stops this doubling up on
    /// the banner. `.active` means the reader is looking at us and has already
    /// been told.
    static func postIfBackgrounded(title: String, body: String) async {
        guard !isRunningTests else { return }
        guard UIApplication.shared.applicationState != .active else { return }
        guard await requestPermissionIfNeeded() else { return }

        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default

        // nil trigger delivers immediately.
        let request = UNNotificationRequest(
            identifier: UUID().uuidString, content: content, trigger: nil
        )
        try? await UNUserNotificationCenter.current().add(request)
    }
}

// MARK: - Background Task

/// Keep the app running a little longer after it leaves the screen.
///
/// Without this a backgrounded app is suspended within seconds and an upload in
/// flight simply stops — so the notification this pairs with would never fire,
/// because the work never finished. iOS grants a bounded amount of extra time,
/// not an unlimited amount: enough for a Letterboxd export, which is a few
/// hundred kilobytes of JSON, and not enough for something genuinely long. A
/// job that must survive being suspended outright needs a background
/// `URLSession`, which is a different and much larger mechanism.
///
/// The expiry handler is not optional. iOS kills the app outright if the task
/// is still open when the time runs out, so it has to be ended from there too.
@MainActor
func withBackgroundTime<T>(
    named name: String,
    _ work: () async -> T
) async -> T {
    var identifier: UIBackgroundTaskIdentifier = .invalid
    identifier = UIApplication.shared.beginBackgroundTask(withName: name) {
        if identifier != .invalid {
            UIApplication.shared.endBackgroundTask(identifier)
            identifier = .invalid
        }
    }
    let result = await work()
    if identifier != .invalid {
        UIApplication.shared.endBackgroundTask(identifier)
        identifier = .invalid
    }
    return result
}

// MARK: - Image Cache

@Observable
@MainActor
final class ImageCache {
    static let shared = ImageCache()

    private let imageCache = NSCache<NSString, UIImage>()
    private let dataCache = NSCache<NSString, NSData>()
    private var dataTasks: [String: Task<Data?, Never>] = [:]
    private var imageTasks: [String: Task<UIImage?, Never>] = [:]

    private init() {}

    // Posters live on disk as well as in memory. NSCache is wiped the moment
    // iOS suspends and kills the app, so without this every relaunch re-fetched
    // every visible poster over the network. The store sits in Caches — the
    // system may purge it under pressure, which is correct: it is all
    // re-fetchable, and a purge just costs one more download.
    // nonisolated: read by the nonisolated disk helpers below, which run inside
    // the detached fetch task rather than on the main actor.
    private nonisolated static let diskDir: URL? = {
        guard let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return nil }
        let dir = base.appendingPathComponent("WhatsOnPosters", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    // A stable filename for a URL. `String.hashValue` is seeded per process and
    // would miss across launches — exactly the case this cache exists for — so
    // the key is a SHA-256 of the URL instead.
    private nonisolated static func diskURL(for urlString: String) -> URL? {
        guard let dir = diskDir else { return nil }
        let digest = SHA256.hash(data: Data(urlString.utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return dir.appendingPathComponent(name)
    }

    private nonisolated static func readDisk(_ urlString: String) -> Data? {
        guard let url = diskURL(for: urlString) else { return nil }
        return try? Data(contentsOf: url)
    }

    private nonisolated static func writeDisk(_ data: Data, for urlString: String) {
        guard let url = diskURL(for: urlString) else { return }
        try? data.write(to: url, options: .atomic)
    }

    func cachedImage(for urlString: String) -> UIImage? {
        imageCache.object(forKey: urlString as NSString)
    }

    func imageData(for urlString: String) async -> Data? {
        let key = urlString as NSString
        if let cached = dataCache.object(forKey: key) { return cached as Data }
        if let task = dataTasks[urlString] { return await task.value }
        guard let url = URL(string: urlString) else { return nil }

        let task = Task<Data?, Never> {
            await Task.detached(priority: .utility) {
                // Disk before network: a poster seen in a previous session is
                // already here, so a cold launch paints without a round-trip.
                if let disk = Self.readDisk(urlString) { return disk }
                guard let (data, response) = try? await URLSession.shared.data(from: url),
                      let http = response as? HTTPURLResponse,
                      (200...299).contains(http.statusCode) else { return nil }
                Self.writeDisk(data, for: urlString)
                return data
            }.value
        }

        dataTasks[urlString] = task
        let data = await task.value
        dataTasks.removeValue(forKey: urlString)
        if let data { dataCache.setObject(data as NSData, forKey: key) }
        return data
    }

    func image(for urlString: String) async -> UIImage? {
        let key = urlString as NSString
        if let cached = imageCache.object(forKey: key) { return cached }
        if let task = imageTasks[urlString] { return await task.value }

        let task = Task<UIImage?, Never> {
            guard let data = await self.imageData(for: urlString) else { return nil }
            return await Task.detached(priority: .utility) {
                guard let decoded = UIImage(data: data) else { return nil }
                return decoded.preparingForDisplay() ?? decoded
            }.value
        }

        imageTasks[urlString] = task
        let image = await task.value
        imageTasks.removeValue(forKey: urlString)
        if let image { imageCache.setObject(image, forKey: key) }
        return image
    }
}

enum CachedAsyncImagePhase {
    case empty
    case success(Image)
    case failure
}

struct CachedAsyncImage<Content: View>: View {
    let url: URL?
    @ViewBuilder let content: (CachedAsyncImagePhase) -> Content

    @State private var phase: CachedAsyncImagePhase = .empty

    var body: some View {
        content(phase)
            .task(id: url?.absoluteString) {
                guard let url else {
                    phase = .failure
                    return
                }
                phase = .empty
                if let image = await ImageCache.shared.image(for: url.absoluteString) {
                    phase = .success(Image(uiImage: image))
                } else {
                    phase = .failure
                }
            }
    }
}

// MARK: - Dominant Color Cache

/// Extracts and caches the average/dominant color from poster images.
/// Results are keyed by poster URL string and held for the lifetime of the session.
@Observable
@MainActor
final class ColorCache {
    static let shared = ColorCache()
    private init() {}

    private var cache: [String: Color] = [:]
    private var inFlight: [String: Task<Color?, Never>] = [:]

    func cachedColor(for urlString: String) -> Color? {
        cache[urlString]
    }

    func fetchColor(for urlString: String) async -> Color? {
        if let cached = cache[urlString] { return cached }
        if let task = inFlight[urlString] { return await task.value }

        let task = Task<Color?, Never> {
            guard let data = await ImageCache.shared.imageData(for: urlString) else { return nil }
            return await Task.detached(priority: .utility) {
                Self.averageColor(from: data)
            }.value
        }

        inFlight[urlString] = task
        let color = await task.value
        inFlight.removeValue(forKey: urlString)
        if let color { cache[urlString] = color }
        return color
    }

    private nonisolated static func averageColor(from data: Data) -> Color? {
        guard var image = CIImage(data: data), !image.extent.isEmpty else { return nil }

        let maxDimension = max(image.extent.width, image.extent.height)
        if maxDimension > 16 {
            let scaleFilter = CIFilter.lanczosScaleTransform()
            scaleFilter.inputImage = image
            scaleFilter.scale = Float(16.0 / maxDimension)
            scaleFilter.aspectRatio = 1
            if let scaled = scaleFilter.outputImage {
                image = scaled
            }
        }

        let filter = CIFilter.areaAverage()
        filter.inputImage = image
        filter.extent = image.extent
        guard let output = filter.outputImage else { return nil }

        var bitmap = [UInt8](repeating: 0, count: 4)
        let context = CIContext(options: [.workingColorSpace: NSNull()])
        context.render(
            output,
            toBitmap: &bitmap,
            rowBytes: 4,
            bounds: CGRect(x: 0, y: 0, width: 1, height: 1),
            format: .RGBA8,
            colorSpace: CGColorSpaceCreateDeviceRGB()
        )

        let r = Double(bitmap[0]) / 255.0
        let g = Double(bitmap[1]) / 255.0
        let b = Double(bitmap[2]) / 255.0

        let avg = (r + g + b) / 3.0
        let boost = 1.6
        let br = min(1.0, max(0, avg + (r - avg) * boost))
        let bg = min(1.0, max(0, avg + (g - avg) * boost))
        let bb = min(1.0, max(0, avg + (b - avg) * boost))

        return Color(.sRGB, red: br, green: bg, blue: bb, opacity: 1)
    }
}
