#if DEBUG
import AppKit
import SwiftUI
import XCTest
@testable import DevboxApp

/// The sidebar keeps its chrome whatever its rows do: the search field under the title bar, the main list showing its
/// rows, the shelves and the footer at the bottom.
@MainActor
final class MacSidebarChromeTests: XCTestCase {
    override func setUp() {
        super.setUp()
        FixtureMode.requested = "demo"
    }

    override func tearDown() {
        FixtureMode.requested = nil
        MacSidebarLayout.debugOpenShelves = []
        super.tearDown()
    }

    func testProbeSelectedRowMovesIntoWorking() throws {
        guard ProcessInfo.processInfo.environment["CHROME_PROBE"] != nil else { throw XCTSkip("probe off") }
        for extra in [0, 40] {
            for open in [false, true] {
                MacSidebarLayout.debugOpenShelves = open ? ["Working"] : []
                try probe(open: open, extra: extra)
            }
        }
    }

    /// `extra`: idle tmux rows added under the fixture's, the list then scrolled to its end, as the owner's was.
    private func probe(open: Bool, extra: Int) throws {
        var selected: String? = nil
        MacSidebarLayout.debugMeasure = { name, value in print("CHROME measure \(name)=\(Int(value))") }
        defer { MacSidebarLayout.debugMeasure = nil }
        NSApp.appearance = NSAppearance(named: .aqua)
        defer { NSApp.appearance = nil }
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let root = MacWindowContent(thread: Binding(get: { selected }, set: { selected = $0 }), page: .constant(nil),
                                    newSession: .constant(false), findPending: .constant(false))
            .environmentObject(state).environmentObject(state.appModel)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1400, height: 1000),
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
        if extra > 0, let store = state.inbox, let base = store.items?.first(where: { $0.sessionId == "dev-lumen-onboarding" }) {
            store.items = (store.items ?? []) + (0..<extra).map { n in
                InboxItem(sessionId: "dev-extra-\(n)", runtime: .tmux, title: "Extra \(n)", project: base.project, repo: base.repo,
                          agent: base.agent, branch: nil,
                          attention: Attention(section: .idle, reason: nil, since: base.attention.since + (n + 1) * 60_000, until: nil),
                          lastText: nil, topic: nil)
            }
            spin(1)
            if let list = Self.lists(window).first { list.scrollRowToVisible(list.numberOfRows - 1) }
        }
        spin(1.5)
        let tag = "extra=\(extra) open=\(open)"
        print("CHROME \(tag) start: \(Self.describe(window))")
        let lists = Self.lists(window)
        print("CHROME \(tag) chain: \(Self.chain(from: lists.last!, to: lists.first!))")
        // The owner's click on a main-list row, as AppKit takes it, then the row turning Working at about once.
        let target = "dev-lumen-onboarding"
        let store = try XCTUnwrap(state.inbox)
        let row = lists[0].numberOfRows - 1 // the onboarding row: the list's last (the oldest idle one)
        window.makeFirstResponder(lists[0])
        lists[0].selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        spin(0.05)
        print("CHROME \(tag) clicked row \(row): selected=\(selected ?? "nil")")
        store.items = store.items?.map { $0.sessionId == target ? Self.moved($0, to: .working) : $0 }
        for t in [0.1, 0.5, 1.5] {
            spin(t)
            print("CHROME \(tag) moved+\(t): \(Self.describe(window))")
        }
        NSApp.appearance = NSAppearance(named: .darkAqua)
        spin(1.5)
        print("CHROME \(tag) dark: \(Self.describe(window))")
        // The mechanism suspect, directly: the shelves' table scrolling its selected row into view.
        let after = Self.lists(window)
        if after.count == 2 {
            let sel = after[1].selectedRow
            if sel >= 0 { after[1].scrollRowToVisible(sel) } else { after[1].scrollRowToVisible(after[1].numberOfRows - 1) }
            spin(0.5)
            print("CHROME \(tag) shelfScroll sel=\(sel): \(Self.describe(window))")
        }
        window.setContentSize(NSSize(width: 1400, height: 700))
        spin(1)
        print("CHROME \(tag) resized: \(Self.describe(window))")
    }

    /// The owner's inbox on 2026-12-02: about 9 list rows, Working 5, Settled 53 (shut). The selected list row turns
    /// Working in the same runloop turn as it is picked (a click on a row that is moving), then dark mode.
    func testProbeOwnersInbox() throws {
        guard ProcessInfo.processInfo.environment["CHROME_PROBE"] != nil else { throw XCTSkip("probe off") }
        for open in [[], ["Working"], ["Settled"]] as [Set<String>] {
            MacSidebarLayout.debugOpenShelves = open
            try ownersInbox(open: open, size: NSSize(width: 1400, height: 1000), sidebar: nil)
            // The owner's window: about 1290x830 with the sidebar dragged to about 255 pt.
            try ownersInbox(open: open, size: NSSize(width: 1290, height: 830), sidebar: 255)
        }
    }

    private func ownersInbox(open: Set<String>, size: NSSize, sidebar: CGFloat?) throws {
        var selected: String? = "dev-acme-billing"
        MacSidebarLayout.debugMeasure = { name, value in print("CHROME measure \(name)=\(Int(value))") }
        defer { MacSidebarLayout.debugMeasure = nil }
        NSApp.appearance = NSAppearance(named: .aqua)
        defer { NSApp.appearance = nil }
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let root = MacWindowContent(thread: Binding(get: { selected }, set: { selected = $0 }), page: .constant(nil),
                                    newSession: .constant(false), findPending: .constant(false))
            .environmentObject(state).environmentObject(state.appModel)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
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
        if let sidebar, let split = Self.allViews(window.contentView!).compactMap({ $0 as? NSSplitView }).first {
            split.setPosition(sidebar, ofDividerAt: 0)
            spin(0.5)
        }
        let store = try XCTUnwrap(state.inbox)
        let base = try XCTUnwrap(store.items?.first { $0.sessionId == "dev-orchard-api-3" })
        func extra(_ id: String, _ section: InboxSection, _ reason: AttentionReason?, ago minutes: Int) -> InboxItem {
            InboxItem(sessionId: id, runtime: .tmux, title: id, project: base.project, repo: base.repo, agent: base.agent, branch: nil,
                      attention: Attention(section: section, reason: reason,
                                           since: Int(Date().timeIntervalSince1970 * 1000) - minutes * 60_000, until: nil),
                      lastText: nil, topic: nil)
        }
        store.items = (store.items ?? []) + (0..<2).map { extra("dev-work-\($0)", .working, .running, ago: $0 + 1) }
            + (0..<51).map { extra("dev-done-\($0)", .settled, .completed, ago: 600 + $0) }
        spin(1.5)
        let tag = "owners \(Int(size.width))x\(Int(size.height))/\(Int(sidebar ?? 0)) open=\(open.sorted())"
        print("CHROME \(tag) start: \(Self.describe(window))")
        // The pick and the move in one turn.
        let target = "dev-orchard-api-3"
        selected = target
        store.items = store.items?.map { $0.sessionId == target ? Self.moved($0, to: .working) : $0 }
        for t in [0.05, 0.5, 1.5] {
            spin(t)
            print("CHROME \(tag) picked+moved+\(t): \(Self.describe(window)) selected=\(selected ?? "nil")")
        }
        NSApp.appearance = NSAppearance(named: .darkAqua)
        spin(1.5)
        print("CHROME \(tag) dark: \(Self.describe(window))")
        // And back: the row finishes and returns to the list while still selected.
        store.items = store.items?.map { $0.sessionId == target ? Self.moved($0, to: .needsYou) : $0 }
        spin(1.5)
        print("CHROME \(tag) back: \(Self.describe(window))")
    }

    static func lists(_ window: NSWindow) -> [NSTableView] {
        let all = allViews(window.contentView!)
        func top(_ l: NSView) -> CGFloat { let v = l.enclosingScrollView ?? l; return v.convert(v.bounds, to: nil).maxY }
        return all.filter { String(describing: type(of: $0)).contains("SwiftUIOutlineListView") }.compactMap { $0 as? NSTableView }
            .sorted { top($0) > top($1) }
    }

    /// The superviews from the shelves' table up, marking the main list's scroll and clip views if they are among them.
    static func chain(from inner: NSView, to outer: NSTableView) -> String {
        var out: [String] = []
        var v: NSView? = inner.enclosingScrollView?.superview
        while let cur = v {
            var name = String(describing: type(of: cur))
            if cur === outer.enclosingScrollView { name = "OUTER-SCROLL" }
            if cur === outer.enclosingScrollView?.contentView { name = "OUTER-CLIP" }
            if cur === outer { name = "OUTER-TABLE" }
            out.append(name)
            v = cur.superview
        }
        return out.joined(separator: " > ")
    }

    static func moved(_ i: InboxItem, to section: InboxSection) -> InboxItem {
        InboxItem(sessionId: i.sessionId, runtime: i.runtime, title: i.title, project: i.project, repo: i.repo, agent: i.agent,
                  branch: i.branch, attention: Attention(section: section, reason: section == .working ? .running : i.attention.reason,
                                                         since: Int(Date().timeIntervalSince1970 * 1000), until: nil),
                  lastText: i.lastText, topic: i.topic)
    }

    static func describe(_ window: NSWindow) -> String {
        let root = window.contentView!.superview ?? window.contentView!
        let all = allViews(root)
        let content = window.contentLayoutRect
        var out = "content=\(Self.r(content))"
        if let search = all.first(where: { ($0 as? NSTextField)?.placeholderString == "Search" }) {
            out += " search=\(r(search.convert(search.bounds, to: nil)))"
        } else { out += " search=none" }
        let lists = all.filter { String(describing: type(of: $0)).contains("SwiftUIOutlineListView") }.compactMap { $0 as? NSTableView }
        for (n, l) in lists.enumerated() {
            guard let s = l.enclosingScrollView else { continue }
            out += " list\(n)=\(r(s.convert(s.bounds, to: nil))) insets=(\(Int(s.contentInsets.top)),\(Int(s.contentInsets.bottom))) clipY=\(Int(s.contentView.bounds.origin.y)) sel=\(l.selectedRow) doc=\(Int(l.frame.height)) rows=\(l.numberOfRows)"
        }
        return out
    }

    static func r(_ r: NSRect) -> String { "(\(Int(r.minX)),\(Int(r.minY)) \(Int(r.width))x\(Int(r.height)))" }
    static func allViews(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap(allViews) }
}
#endif
