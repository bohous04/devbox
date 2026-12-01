import SwiftUI

/// Design tokens following the web (`dashboard/src/index.css` zinc palette, `primitives.tsx`,
/// `ui/card.tsx`/`ui/button.tsx`/`ui/badge.tsx`). Hex values are in
/// the internal design notes appendix A — the colours themselves live
/// in the asset catalog (`Assets.xcassets/Theme/*.colorset`, light/dark), this enum is only
/// typed access to them + dimensions/typography that the web keeps in Tailwind classes.
enum Theme {
    /// Colours — each name corresponds 1:1 to a colorset in `Assets.xcassets/Theme/`.
    enum C {
        static let background = Color("background")
        static let foreground = Color("foreground")
        static let card = Color("card")
        static let primary = Color("primary")
        static let primaryForeground = Color("primaryForeground")
        static let muted = Color("muted")
        static let mutedForeground = Color("mutedForeground")
        static let border = Color("border")
        static let destructive = Color("destructive")

        // Status (dots/bars/gauge) — fixed shades, the same in light and dark (emerald-500 etc.).
        static let ok = Color("ok")
        static let warn = Color("warn")
        static let danger = Color("danger")
        static let idle = Color("idle")

        // Text variants of the same states (emerald-600/400, amber-600/400, red-600/400).
        static let okText = Color("okText")
        static let warnText = Color("warnText")
        static let dangerText = Color("dangerText")
        /// Links in chat answers (the web's sky-700 / sky-400).
        static let link = Color("link")

        /// `--chart-1`…`--chart-5`, in the order from the web.
        static let chart: [Color] = (1...5).map { Color("chart\($0)") }
        /// Account palette (`accountsView`/Stats page) — fixed, independent of the colour scheme.
        static let accounts: [Color] = (1...5).map { Color("account\($0)") }
    }

    /// `--radius-sm/md/lg/xl` (the web's `rounded-*`).
    enum R {
        static let sm: CGFloat = 6
        static let md: CGFloat = 8
        static let lg: CGFloat = 10
        static let xl: CGFloat = 14
    }

    /// Typography — size/weight following the web; uppercase and tracking (sectionLabel/statLabel/badge)
    /// are set by the caller via `.textCase`/`.tracking`, Font itself cannot do tracking.
    enum F {
        static let pageTitle = Font.system(size: 24, weight: .semibold)
        static let sectionLabel = Font.system(size: 12, weight: .medium)
        static let statValue = Font.system(size: 24, weight: .semibold, design: .monospaced)
        static let statLabel = Font.system(size: 12, weight: .medium)
        static let body = Font.system(size: 14)
        static let meta = Font.system(size: 12)
        static let badge = Font.system(size: 12, weight: .medium)
    }

    /// Spacing — `p-4` (cards), `gap-3`ish grids, sections, screen margin.
    enum S {
        static let cardPadding: CGFloat = 16
        static let gridGap: CGFloat = 12
        static let sectionGap: CGFloat = 20
        static let screenPadding: CGFloat = 16
    }
}

/// The chat's type and layout per platform. The iPhone sizes read like a zoomed-in page on a Mac window, so the Mac
/// takes desktop sizes (14 pt body) and a centred reading column; the iPhone keeps its own (`s` returns the size given).
enum ChatType {
    /// The chat's font size for the iPhone size `ios`.
    static func s(_ ios: CGFloat) -> CGFloat {
        #if os(macOS)
        switch ios {
        case 18...: return ios - 2
        case 16..<18: return 14
        case 13..<16: return ios - 1
        default: return max(ios - 1, 10)
        }
        #else
        return ios
        #endif
    }
}

enum ChatLayout {
    #if os(macOS)
    /// The thread's reading column, centred in the window. Wide enough that a wide window is not mostly margin and a
    /// table has room for its columns; the composer keeps the same width.
    static let column: CGFloat = 1200
    /// The user's bubble: at most ~70% of the column.
    static let bubble: CGFloat = 840
    /// Room between the header and the first message.
    static let top: CGFloat = 24
    /// A long prompt folds to this many lines.
    static let bubbleLines = 3
    /// The user's bubble text, a step below the answer's.
    static let bubbleText: CGFloat = 13
    /// Extra room above a prompt, where a turn starts (the web's).
    static let turnGap: CGFloat = 12
    /// The composer keeps the field over its controls (the web's layout); the iPhone starts on one row.
    static let composerTwoRows = true
    /// Resting at the thread's end, no row shows cut at the header (ThreadEdge).
    static let trimTopEdge = true
    #else
    static let column: CGFloat = .infinity
    static let bubble: CGFloat = .infinity
    /// The header's fade (ChatScreen) over the thread's start: the first message begins below it.
    static let top: CGFloat = 20
    static let bubbleLines = 6
    static let bubbleText: CGFloat = 16
    static let composerTwoRows = false
    static let turnGap: CGFloat = 0
    static let trimTopEdge = false
    #endif
}

extension Color {
    /// Dynamic light/dark color from hex, for one-off tones outside the theme palette (asset catalog): the stats
    /// `MetricCard` tones and the inbox's status and project-badge tints.
    init(light: UInt32, dark: UInt32) {
        func ui(_ hex: UInt32) -> PlatformColor {
            PlatformColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255,
                green: CGFloat((hex >> 8) & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255,
                alpha: 1
            )
        }
        #if os(iOS)
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? ui(dark) : ui(light) })
        #else
        self.init(nsColor: NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? ui(dark) : ui(light) })
        #endif
    }
}
