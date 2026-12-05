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
        for open in [false, true] {
            MacSidebarLayout.debugOpenShelves = open ? ["Working"] : []
            for look in ["dark", "light"] {
                try probe(open: open, look: look)
            }
        }
    }

    private func probe(open: Bool, look: String) throws {
        var selected: String? = "dev-lumen-onboarding"
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let root = MacWindowContent(thread: Binding(get: { selected }, set: { selected = $0 }), page: .constant(nil),
                                    newSession: .constant(false), findPending: .constant(false))
            .environmentObject(state).environmentObject(state.appModel)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1400, height: 1000),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: look == "dark" ? .darkAqua : .aqua)
        window.contentView = NSHostingView(rootView: root)
        window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        defer { window.close(); state.inbox?.stop(); state.live?.stop() }
        func spin(_ s: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }
        let deadline = Date().addingTimeInterval(8)
        while state.inbox?.items == nil, Date() < deadline { spin(0.1) }
        spin(1.5)
        print("CHROME open=\(open) look=\(look) before: \(Self.describe(window))")
        let store = try XCTUnwrap(state.inbox)
        store.items = store.items?.map { $0.sessionId == selected ? Self.moved($0, to: .working) : $0 }
        for t in [0.1, 0.5, 1.5] {
            spin(t)
            print("CHROME open=\(open) look=\(look) after+\(t): \(Self.describe(window))")
        }
        window.appearance = NSAppearance(named: look == "dark" ? .aqua : .darkAqua)
        spin(1)
        print("CHROME open=\(open) look=\(look) flipped: \(Self.describe(window))")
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
            out += " list\(n)=\(r(s.convert(s.bounds, to: nil))) insets=(\(Int(s.contentInsets.top)),\(Int(s.contentInsets.bottom))) clipY=\(Int(s.contentView.bounds.origin.y)) doc=\(Int(l.frame.height)) rows=\(l.numberOfRows)"
        }
        return out
    }

    static func r(_ r: NSRect) -> String { "(\(Int(r.minX)),\(Int(r.minY)) \(Int(r.width))x\(Int(r.height)))" }
    static func allViews(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap(allViews) }
}
#endif
