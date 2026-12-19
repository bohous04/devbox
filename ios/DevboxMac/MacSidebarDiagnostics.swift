import AppKit
import SwiftUI
import os

/// Watches the inbox sidebar's layout for a state it should never rest in (the owner saw it once, on 2026-12-02: the
/// search, the shelves and the footer gone and the list under the title bar until the window closed; no scripted
/// input reproduces it). When the layout rests inconsistent, one snapshot goes to the unified log (category
/// "Sidebar", notice level so it persists) with the last few things that happened in the sidebar. A consistent
/// sidebar logs nothing.
@MainActor
final class MacSidebarDiagnostics {
    /// The sidebar's measures, in points. `shelf` is 0 while no shelf shows; `strip` is its headers' part.
    struct Geometry: Equatable {
        var sidebar: CGFloat = 0
        var tools: CGFloat = 0
        var footer: CGFloat = 0
        var shelf: CGFloat = 0
        var strip: CGFloat = 0
        var mainList: CGFloat = 0
        /// The window's content view, the whole height the column can have.
        var window: CGFloat?
        /// The main list's scroll view (macOS 15 and later).
        var scroll: Scroll?
        /// The bottom of the main list's safe area (`listSafeArea`), what AppKit insets the list by.
        var safeBottom: CGFloat?
    }

    struct Scroll: Equatable {
        var offset: CGFloat
        var content: CGFloat
        var container: CGFloat
        var insetTop: CGFloat
        var insetBottom: CGFloat
    }

    /// What the check finds wrong with `g`; empty when the layout is whole. Measures not taken yet (0) are not judged.
    static func problems(_ g: Geometry, slack: CGFloat = 4) -> [String] {
        guard g.sidebar > 0, g.tools > 0, g.footer > 0, g.mainList > 0 else { return [] }
        var out: [String] = []
        let parts = g.tools + g.mainList + g.shelf + g.footer
        if abs(parts - g.sidebar) > slack { out.append("parts \(Int(parts)) != sidebar \(Int(g.sidebar))") }
        if let window = g.window, g.sidebar > window + slack { out.append("sidebar \(Int(g.sidebar)) > window \(Int(window))") }
        // The layout's own rule: the share cap, or the headers whole in a short window (MacSidebarLayout.shelfBlock).
        let cap = MacSidebarLayout.shelfBlock(strip: g.strip, rows: .greatestFiniteMagnitude, sidebar: g.sidebar, chrome: g.tools + g.footer).block
        if g.shelf > cap + slack { out.append("shelf \(Int(g.shelf)) > cap \(Int(cap))") }
        if let s = g.scroll {
            if s.insetTop < g.tools - slack { out.append("top inset \(Int(s.insetTop)) < tools \(Int(g.tools))") }
            // The scroll geometry's bottom inset can be stale: content that grows the shelves late (the usage bars
            // arriving after the inbox) changes only the inset, and SwiftUI does not call onScrollGeometryChange again
            // until the list itself changes. The safe area follows at once, and AppKit insets by it, so it is the one
            // judged when known.
            let bottom = g.safeBottom ?? s.insetBottom
            if bottom < g.shelf + g.footer - slack {
                out.append("bottom inset \(Int(bottom)) < shelves+footer \(Int(g.shelf + g.footer))")
            }
            let top = -s.insetTop, end = max(top, s.content - s.container + bottom)
            if s.offset < top - slack || s.offset > end + slack { out.append("scrolled to \(Int(s.offset)) outside \(Int(top))…\(Int(end))") }
        }
        return out
    }

    /// The recent things that happened, oldest first: session ids, sections and sizes only, never titles or text.
    private(set) var recent: [String] = []
    static let recentLimit = 10

    func record(_ event: String) {
        recent.append("\(Self.clock()) \(event)")
        if recent.count > Self.recentLimit { recent.removeFirst(recent.count - Self.recentLimit) }
        schedule()
    }

    var geometry = Geometry() {
        didSet { if geometry != oldValue { schedule() } }
    }
    /// The main list's safe area as SwiftUI gives it (the toolbar and the insets over and under it).
    var listSafeArea: EdgeInsets?
    /// What the thread's toolbar heading says the agent does (`headingKind`), and whether the changes chip shows:
    /// the detail's toolbar items that change at runtime.
    var heading = "none" {
        didSet { if heading != oldValue { record("heading \(heading)") } }
    }
    var chipShown = false {
        didSet { if chipShown != oldValue { record(chipShown ? "changes chip shown" : "changes chip gone") } }
    }
    weak var window: NSWindow? {
        didSet { if window !== oldValue { watch(window) } }
    }
    private var observations: [NSKeyValueObservation] = []
    private var notifications: [NSObjectProtocol] = []
    /// The selection and the part of the sidebar showing it ("list", "shelves", "none").
    var selection: (id: String?, part: String) = (nil, "none")

    private static let logger = Logger(subsystem: "com.example.devbox", category: "Sidebar")
    private var pending: DispatchWorkItem?
    private var lastLog: Date?
    /// How long the layout must rest before it is judged (it passes through inconsistent states while it settles).
    private let rest: TimeInterval
    private let gap: TimeInterval
    /// Where the snapshots go: the unified log; a test reads them instead.
    static var sink: (String) -> Void = { logger.notice("\($0, privacy: .public)") }

    init(rest: TimeInterval = 0.6, gap: TimeInterval = 5) {
        self.rest = rest
        self.gap = gap
    }

    private func schedule() {
        pending?.cancel()
        let work = DispatchWorkItem { [weak self] in MainActor.assumeIsolated { self?.check() } }
        pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + rest, execute: work)
    }

    /// The heading's state as a kind, without its changing minutes ("Finished 3m ago" is "other").
    nonisolated static func headingKind(_ state: String?) -> String {
        guard let state else { return "none" }
        if state.hasPrefix("Working") { return "working" }
        if state == "Needs you" { return "needs you" }
        return "other"
    }

    /// The window's appearance as AppKit resolves it (the system's automatic switch included), and its key and main
    /// status, into the recent events.
    private func watch(_ window: NSWindow?) {
        observations = []
        notifications.forEach(NotificationCenter.default.removeObserver)
        notifications = []
        guard let window else { return }
        observations.append(window.observe(\.effectiveAppearance, options: [.new]) { [weak self] w, _ in
            let name = Self.appearanceName(w.effectiveAppearance)
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.record("appearance \(name)") } }
        })
        let events: [(NSNotification.Name, String)] = [
            (NSWindow.didBecomeKeyNotification, "became key"), (NSWindow.didResignKeyNotification, "resigned key"),
            (NSWindow.didBecomeMainNotification, "became main"), (NSWindow.didResignMainNotification, "resigned main"),
        ]
        for (name, label) in events {
            notifications.append(NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.record(label) }
            })
        }
    }

    nonisolated private static func appearanceName(_ a: NSAppearance) -> String {
        a.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? "dark" : "light"
    }

    /// The window's side of the snapshot: its title bar, key and main status, appearance and whether the sidebar
    /// column is collapsed.
    private func windowState() -> String {
        guard let window else { return "window n/a" }
        func splits(_ v: NSView) -> NSSplitView? { (v as? NSSplitView) ?? v.subviews.lazy.compactMap(splits).first }
        let split = window.contentView.flatMap(splits)
        let collapsed = split.flatMap { s in s.arrangedSubviews.first.map { s.isSubviewCollapsed($0) } }
        return "titlebar \(Int(window.frame.height - window.contentLayoutRect.height)) key \(window.isKeyWindow) main \(window.isMainWindow) "
            + "appearance \(Self.appearanceName(window.effectiveAppearance)) sidebar collapsed \(collapsed.map { "\($0)" } ?? "n/a")"
    }

    /// Judges the rested layout; logs one snapshot at most every `gap` seconds.
    func check(now: Date = Date()) {
        var g = geometry
        g.window = window?.contentView?.bounds.height
        g.safeBottom = listSafeArea?.bottom
        let found = Self.problems(g)
        guard !found.isEmpty else { return }
        if let lastLog, now.timeIntervalSince(lastLog) < gap { return }
        lastLog = now
        let scroll = g.scroll.map { "offset \(Int($0.offset)) content \(Int($0.content)) container \(Int($0.container)) insets \(Int($0.insetTop))/\(Int($0.insetBottom))" } ?? "n/a"
        Self.sink("""
            sidebar layout inconsistent: \(found.joined(separator: "; ")) | sidebar \(Int(g.sidebar)) tools \(Int(g.tools)) \
            mainList \(Int(g.mainList)) shelf \(Int(g.shelf)) footer \(Int(g.footer)) window \(g.window.map { "\(Int($0))" } ?? "n/a") \
            scroll \(scroll) safe area \(listSafeArea.map { "\(Int($0.top))/\(Int($0.bottom))" } ?? "n/a") | \(windowState()) \
            heading \(heading) chip \(chipShown) | selected \(selection.id ?? "none") in \(selection.part) | recent: \(recent.joined(separator: ", "))
            """)
    }

    deinit {
        notifications.forEach(NotificationCenter.default.removeObserver)
    }

    private static let clockFormat: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss.SSS"
        return f
    }()

    private static func clock() -> String { clockFormat.string(from: Date()) }
}

private struct MacSidebarDiagnosticsKey: EnvironmentKey {
    static let defaultValue: MacSidebarDiagnostics? = nil
}

extension EnvironmentValues {
    /// The window's layout diagnostics, for the views that report to it (the sidebar, the thread's toolbar).
    var macSidebarDiagnostics: MacSidebarDiagnostics? {
        get { self[MacSidebarDiagnosticsKey.self] }
        set { self[MacSidebarDiagnosticsKey.self] = newValue }
    }
}
