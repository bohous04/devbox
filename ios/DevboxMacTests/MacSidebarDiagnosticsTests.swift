import AppKit
import SwiftUI
import XCTest
@testable import DevboxApp

/// The sidebar's layout diagnostics: what counts as inconsistent, one snapshot per gap, and silence in normal use.
@MainActor
final class MacSidebarDiagnosticsTests: XCTestCase {
    /// A whole sidebar as measured on a 900 pt column: the search 36, the list 678, the shelves 140, the footer 46;
    /// the list's insets are the toolbar plus the search on top and the shelves plus the footer below.
    private let whole = MacSidebarDiagnostics.Geometry(
        sidebar: 900, tools: 36, footer: 46, shelf: 140, mainList: 678, window: 1000,
        scroll: .init(offset: -80, content: 678, container: 944, insetTop: 80, insetBottom: 186))

    func testAWholeSidebarHasNoProblems() {
        XCTAssertEqual(MacSidebarDiagnostics.problems(whole), [])
        var scrolled = whole
        scrolled.scroll = .init(offset: 1594, content: 2352, container: 944, insetTop: 80, insetBottom: 186) // at the end
        XCTAssertEqual(MacSidebarDiagnostics.problems(scrolled), [])
        XCTAssertEqual(MacSidebarDiagnostics.problems(.init()), [], "nothing measured yet")
    }

    func testEachInconsistencyIsNamed() {
        func found(_ change: (inout MacSidebarDiagnostics.Geometry) -> Void) -> [String] {
            var g = whole
            change(&g)
            return MacSidebarDiagnostics.problems(g)
        }
        XCTAssertTrue(found { $0.mainList = 400 }.contains { $0.hasPrefix("parts") }, "the parts do not fill the column")
        XCTAssertTrue(found { $0.sidebar = 1200; $0.mainList = 978 }.contains { $0.hasPrefix("sidebar 1200 > window") })
        XCTAssertTrue(found { $0.shelf = 600; $0.mainList = 218 }.contains { $0.hasPrefix("shelf 600 > cap") })
        XCTAssertTrue(found { $0.scroll?.insetTop = 0 }.contains { $0.hasPrefix("top inset") }, "the search's inset is gone")
        XCTAssertTrue(found { $0.scroll?.insetBottom = 0 }.contains { $0.hasPrefix("bottom inset") }, "the shelves' inset is gone")
        XCTAssertTrue(found { $0.scroll?.insetBottom = 140; $0.safeBottom = 140 }.contains { $0.hasPrefix("bottom inset 140") },
                      "the safe area is short as well: a real gap under the list")
        XCTAssertTrue(found { $0.safeBottom = 140 }.contains { $0.hasPrefix("bottom inset 140") },
                      "the safe area AppKit insets by is short, whatever the scroll geometry says")
        XCTAssertTrue(found { $0.scroll?.offset = 900 }.contains { $0.hasPrefix("scrolled to") }, "past the end")
        XCTAssertTrue(found { $0.scroll?.offset = -300 }.contains { $0.hasPrefix("scrolled to") }, "above the top")
    }

    /// A short window keeps the shelves' headers whole past the share cap (MacSidebarLayout.shelfBlock): judged by the
    /// same rule, that is no problem, and a block past the strip still is.
    func testHeadersKeptWholeInAShortWindowAreNoProblem() {
        // 400 pt column, 82 pt of tools and footer: the share cap is 180, the list's minimum leaves 198.
        let short = MacSidebarDiagnostics.Geometry(sidebar: 400, tools: 36, footer: 46, shelf: 190, strip: 190, mainList: 128, window: 450)
        XCTAssertEqual(MacSidebarDiagnostics.problems(short), [])
        var unmeasured = short
        unmeasured.strip = 0
        XCTAssertTrue(MacSidebarDiagnostics.problems(unmeasured).contains { $0.hasPrefix("shelf 190 > cap 180") }, "no strip to keep")
        var over = short
        over.shelf = 199
        over.mainList = 119
        XCTAssertTrue(MacSidebarDiagnostics.problems(over).contains { $0.hasPrefix("shelf 199 > cap 190") }, "rows past the strip")
    }

    /// The scroll geometry's bottom inset lags when only the shelves grew (the usage bars arriving late); the safe area
    /// AppKit insets by has the new height, so that alone is no problem, nor is a scroll position within the real end.
    func testAStaleScrollInsetWithAWholeSafeAreaIsNoProblem() {
        var g = whole
        g.scroll?.insetBottom = 140
        g.safeBottom = 186
        XCTAssertEqual(MacSidebarDiagnostics.problems(g), [])
        g.scroll = .init(offset: 1594, content: 2352, container: 944, insetTop: 80, insetBottom: 140) // at the real end
        XCTAssertEqual(MacSidebarDiagnostics.problems(g), [], "46 pt past the stale end, at the real one")
        g.safeBottom = nil
        XCTAssertTrue(MacSidebarDiagnostics.problems(g).contains { $0.hasPrefix("scrolled to") }, "without the safe area, as before")
    }

    /// One snapshot per gap, with the recent events, and only when the layout is inconsistent.
    func testLogsOncePerGapWithTheRecentEvents() {
        var logged: [String] = []
        let sink = MacSidebarDiagnostics.sink
        MacSidebarDiagnostics.sink = { logged.append($0) }
        defer { MacSidebarDiagnostics.sink = sink }
        let d = MacSidebarDiagnostics(rest: 60, gap: 5)
        d.geometry = whole
        d.check()
        XCTAssertEqual(logged, [], "a whole sidebar logs nothing")
        for n in 0..<12 { d.record("select dev-a-\(n)") }
        XCTAssertEqual(d.recent.count, MacSidebarDiagnostics.recentLimit)
        XCTAssertTrue(d.recent.last?.hasSuffix("select dev-a-11") == true)
        d.geometry.scroll?.insetTop = 0
        let now = Date()
        d.check(now: now)
        d.check(now: now.addingTimeInterval(2))
        XCTAssertEqual(logged.count, 1, "rate limited")
        XCTAssertTrue(logged[0].contains("top inset") && logged[0].contains("select dev-a-11") && !logged[0].contains("dev-a-1,"))
        d.check(now: now.addingTimeInterval(6))
        XCTAssertEqual(logged.count, 2)
        for part in ["safe area", "window n/a", "heading none", "chip false"] { XCTAssertTrue(logged[1].contains(part), part) }
    }

    /// The heading's state goes into the events as a kind, so "Finished 3m ago" turning "4m" is no event; the chip
    /// appearing and going is one.
    func testHeadingAndChipChangesAreRecorded() {
        XCTAssertEqual(MacSidebarDiagnostics.headingKind("Working…"), "working")
        XCTAssertEqual(MacSidebarDiagnostics.headingKind("Needs you"), "needs you")
        XCTAssertEqual(MacSidebarDiagnostics.headingKind("Finished 3m ago"), "other")
        XCTAssertEqual(MacSidebarDiagnostics.headingKind(nil), "none")
        let d = MacSidebarDiagnostics(rest: 60)
        d.heading = "other"
        d.heading = "other"
        d.heading = "working"
        d.chipShown = true
        d.chipShown = false
        XCTAssertEqual(d.recent.map { $0.split(separator: " ", maxSplits: 1).last.map(String.init) ?? "" },
                       ["heading other", "heading working", "changes chip shown", "changes chip gone"])
    }

    /// Normal use logs nothing: the real sidebar through the owner's sequence (a row picked as it moves into the
    /// Working shelf, dark mode, a resize, the row back in the list), with Settled holding 53 rows.
    func testNormalUseLogsNothing() throws {
        var logged: [String] = []
        let sink = MacSidebarDiagnostics.sink
        MacSidebarDiagnostics.sink = { logged.append($0) }
        defer { MacSidebarDiagnostics.sink = sink; FixtureMode.requested = nil; NSApp.appearance = nil }
        FixtureMode.requested = "demo"
        NSApp.appearance = NSAppearance(named: .aqua)
        var selected: String? = "dev-acme-billing"
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let root = MacWindowContent(thread: Binding(get: { selected }, set: { selected = $0 }), page: .constant(nil),
                                    newSession: .constant(false), findPending: .constant(false))
            .environmentObject(state).environmentObject(state.appModel)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1290, height: 830),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: root)
        window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        defer { window.close(); state.inbox?.stop(); state.live?.stop() }
        func spin(_ s: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }
        let deadline = Date().addingTimeInterval(8)
        while state.inbox?.items == nil, Date() < deadline { spin(0.1) }
        let store = try XCTUnwrap(state.inbox)
        let base = try XCTUnwrap(store.items?.first { $0.sessionId == "dev-orchard-api-3" })
        func row(_ id: String, _ section: InboxSection, ago minutes: Int) -> InboxItem {
            InboxItem(sessionId: id, runtime: .tmux, title: base.title, project: base.project, repo: base.repo, agent: base.agent,
                      branch: nil, attention: Attention(section: section, reason: section == .working ? .running : .completed,
                                                        since: Int(Date().timeIntervalSince1970 * 1000) - minutes * 60_000, until: nil),
                      lastText: nil, topic: nil)
        }
        store.items = (store.items ?? []) + (0..<2).map { row("dev-work-\($0)", .working, ago: $0 + 1) }
            + (0..<51).map { row("dev-done-\($0)", .settled, ago: 600 + $0) }
        spin(1.5)
        selected = base.sessionId
        store.items = store.items?.map { $0.sessionId == base.sessionId ? row(base.sessionId, .working, ago: 0) : $0 }
        spin(1.5)
        NSApp.appearance = NSAppearance(named: .darkAqua)
        spin(1.5)
        window.setContentSize(NSSize(width: 1100, height: 600))
        spin(1.5)
        store.items = store.items?.map { $0.sessionId == base.sessionId ? row(base.sessionId, .needsYou, ago: 0) : $0 }
        spin(1.5)
        XCTAssertEqual(logged, [], "normal use logged a snapshot")
    }
}
