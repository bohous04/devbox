import AppKit
import Combine
import XCTest
@testable import DevboxApp

/// The test bundle is hosted by the app: its startup must not touch the real app's state.
@MainActor
final class MacAppTests: XCTestCase {
    func testHostedTestRunSkipsTheAppsStartup() throws {
        let delegate = try XCTUnwrap(MacAppDelegate.current)
        XCTAssertTrue(delegate.state.isTestRun)
        XCTAssertFalse(delegate.state.startedLoginItem, "a test run must not register the login item or set its flag")
        XCTAssertNil(delegate.state.inbox, "a test run does not connect to devd")
    }

    /// A fixture run (screenshots) keeps a throwaway window list and never registers the login item.
    func testFixtureRunLeavesTheRealAppStateAlone() {
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.startLoginItem()
        XCTAssertFalse(state.startedLoginItem)
        XCTAssertEqual(state.windows.restorePlan(current: nil).open, [], "a fixture run restores no threads of the real app")
    }

    /// A selected sidebar row's text turns light on the selection colour, which AppKit derives from the app's accent
    /// when the list has the keyboard. The shared brand accent (near-white in dark mode) made that light on near-white,
    /// so the Mac app declares no accent and keeps the system's; the plain selection colour (no keyboard) carries the
    /// normal label colour. The contrast is checked for the default (blue) accent only: a user's own accent (graphite,
    /// yellow…) is the system's call.
    func testSidebarSelectionTextIsReadable() throws {
        XCTAssertNil(Bundle.main.object(forInfoDictionaryKey: "NSAccentColorName"), "the Mac app keeps the system accent")
        guard UserDefaults.standard.object(forKey: "AppleAccentColor") == nil else {
            throw XCTSkip("contrast checked for the default accent; this Mac has its own")
        }
        func luminance(_ c: NSColor) -> CGFloat {
            let s = c.usingColorSpace(.sRGB)!
            func channel(_ v: CGFloat) -> CGFloat { v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
            return 0.2126 * channel(s.redComponent) + 0.7152 * channel(s.greenComponent) + 0.0722 * channel(s.blueComponent)
        }
        func contrast(_ a: NSColor, _ b: NSColor) -> CGFloat {
            let (x, y) = (luminance(a), luminance(b))
            return (max(x, y) + 0.05) / (min(x, y) + 0.05)
        }
        for name in [NSAppearance.Name.aqua, .darkAqua] {
            try XCTUnwrap(NSAppearance(named: name)).performAsCurrentDrawingAppearance {
                XCTAssertGreaterThanOrEqual(contrast(.white, .selectedContentBackgroundColor), 4.5, "\(name.rawValue): focused selection")
                XCTAssertGreaterThanOrEqual(contrast(.labelColor, .unemphasizedSelectedContentBackgroundColor), 4.5, "\(name.rawValue): unfocused selection")
            }
        }
    }

    private func item(_ section: String, reason: String?, since: Int = 0, branch: String? = nil) throws -> InboxItem {
        var json: [String: Any] = ["sessionId": "dev-p-r-7", "runtime": "chat", "title": "t", "project": "p", "repo": "r", "agent": "claude",
                                   "attention": ["section": section, "since": since, "reason": reason.map { $0 as Any } ?? NSNull()],
                                   "lastText": NSNull()]
        if let branch { json["branch"] = branch }
        return try JSONDecoder().decode(InboxItem.self, from: JSONSerialization.data(withJSONObject: json))
    }

    /// A sidebar row with something to say shows its chip; every other row shows its age.
    func testSidebarRowStateIsAChipOrTheAge() throws {
        XCTAssertEqual(InboxView.rowStatus(try item("needs_you", reason: "request"))?.label, "Answer")
        XCTAssertEqual(InboxView.rowStatus(try item("needs_you", reason: "failed"))?.label, "Failed")
        XCTAssertEqual(InboxView.rowStatus(try item("needs_you", reason: "completed"))?.label, "Done", "a finished run not yet seen")
        XCTAssertEqual(InboxView.rowStatus(try item("working", reason: "pr-checks"))?.label, "CI running")
        XCTAssertNil(InboxView.rowStatus(try item("idle", reason: "failed")), "a seen failure: the time")
        XCTAssertEqual(InboxView.statusParts(try item("idle", reason: nil, since: 1_000), now: 1_000 + 3 * 60_000)?.ago, "3m")
    }

    /// Columns that fit keep their width (the table is as wide as its content); a narrow column keeps its width when
    /// the others have to share.
    func testTableColumnsShareByContent() {
        XCTAssertEqual(TableColumns.widths(natural: [100, 50], available: 300), [100, 50])
        XCTAssertEqual(TableColumns.widths(natural: [400, 80], available: 300), [220, 80])
        XCTAssertEqual(TableColumns.widths(natural: [400, 400], available: 300), [150, 150])
    }

    /// A row cut by the top edge with a sliver showing, and quiet notices under it, get room under the end; a tall part stays.
    func testThreadEdgeLiftsOnlyASliver() {
        let top: CGFloat = 52
        func row(_ y: CGFloat, _ h: CGFloat, quiet: Bool = false) -> ThreadEdge.Row { .init(rect: CGRect(x: 0, y: y, width: 10, height: h), quiet: quiet) }
        XCTAssertEqual(ThreadEdge.pad([row(-200, 270)], top: top), 18)
        XCTAssertNil(ThreadEdge.pad([row(-200, 600)], top: top), "most of the row shows: it stays")
        XCTAssertNil(ThreadEdge.pad([row(60, 100)], top: top), "nothing cut")
        XCTAssertEqual(ThreadEdge.pad([row(-200, 270), row(86, 20, quiet: true), row(122, 300)], top: top), 54,
                       "a quiet notice under the sliver goes with it")
        XCTAssertEqual(ThreadEdge.pad([row(60, 20, quiet: true), row(96, 300)], top: top), 28, "a notice first in view goes")
    }

    /// The second line, after the project's badge: what a needs-you row asks; for the others the branch when devd
    /// recorded one, else the message.
    func testSidebarRowPlacePrefersTheBranch() throws {
        XCTAssertEqual(InboxView.secondLine(try item("idle", reason: nil, branch: "retry-queue"), detail: "msg"), "r  ·  retry-queue")
        XCTAssertEqual(InboxView.secondLine(try item("idle", reason: nil), detail: "msg"), "r  ·  msg")
        XCTAssertEqual(InboxView.secondLine(try item("idle", reason: nil), detail: ""), "r")
        XCTAssertEqual(InboxView.secondLine(try item("needs_you", reason: "request", branch: "b"), detail: "May I run it?"), "r  ·  May I run it?",
                       "a row that needs you names its repo and says what it asks")
        // devd's own branch repeats the repo: only its number distinguishes the row.
        XCTAssertEqual(InboxView.secondLine(try item("idle", reason: nil, branch: "session/r-7"), detail: "msg"), "r  ·  #7")
    }

    func testCutLinksNameTheFullAddress() {
        let long = "https://example.com/docs/guides/offline-sync/retry-queue/configuration-reference-page"
        XCTAssertEqual(ChatInline.cutLinks("See \(long) for more."), long)
        XCTAssertNil(ChatInline.cutLinks("See https://example.com/a for more."), "a link shown whole needs no tooltip")
        XCTAssertNil(ChatInline.cutLinks("No links here."))
    }

    func testSidebarAgentLogoAndConnection() {
        XCTAssertEqual(AgentLogo.Mark(agent: "claude"), .claude)
        XCTAssertEqual(AgentLogo.Mark(agent: "claude-openrouter"), .claude)
        XCTAssertEqual(AgentLogo.Mark(agent: "antigravity"), .antigravity)
        XCTAssertEqual(AgentLogo.Mark(agent: "vibe"), .mistral)
        XCTAssertEqual(AgentLogo.Mark(agent: "codex"), .openai)
        XCTAssertEqual(AgentLogo.Mark(agent: "grok"), .grok)
        XCTAssertEqual(AgentLogo.Mark(agent: "something-new"), .generic)
        // Every mark is in the asset catalog, as a template (it takes the text's colour), and no brand colour is on.
        for mark in AgentLogo.Mark.allCases {
            let image = NSImage(named: mark.asset)
            XCTAssertNotNil(image, mark.asset)
            // The asset's proportions (its viewBox, the path's bounds) are the ones the view sizes it by. AppKit rounds
            // the SVG's size to whole points, hence the point of slack.
            if let size = image?.size { XCTAssertEqual(size.height, size.width / mark.aspect, accuracy: 1, mark.asset) }
            XCTAssertNil(mark.brand, mark.asset)
        }
        XCTAssertEqual(MacInboxSidebar.connection(paused: false, loadError: nil, loaded: true).text, "Connected")
        XCTAssertEqual(MacInboxSidebar.connection(paused: true, loadError: "x", loaded: true).text, "Reconnecting — refreshing every 5 s")
        XCTAssertEqual(MacInboxSidebar.connection(paused: false, loadError: "x", loaded: false).text, "Can't reach devd")
        XCTAssertEqual(MacInboxSidebar.connection(paused: false, loadError: nil, loaded: false).text, "Connecting…")
    }

    func testMenuBarCountSaysWhenItIsStale() {
        XCTAssertEqual(NeedsYouBadge.text(count: 2, stale: false), "2")
        XCTAssertEqual(NeedsYouBadge.text(count: 2, stale: true), "2?")
        XCTAssertEqual(NeedsYouBadge.text(count: 0, stale: true), "?")
        XCTAssertNil(NeedsYouBadge.text(count: 0, stale: false))
    }

    func testSidebarShelvesStartShut() {
        for shelf in ["Working", "Snoozed", "Settled"] { XCTAssertFalse(MacSidebarLayout.startsOpen(shelf), shelf) }
    }

    /// The shelves pinned under the list: Working, Snoozed, Settled in that order, the empty ones left out;
    /// none at all (so no block and no rule) when every shelf is empty.
    func testPinnedShelvesAreTheNonEmptyShelvesInOrder() throws {
        let working = try item("working", reason: "running"), settled = try item("settled", reason: "completed")
        let idle = try item("idle", reason: nil), needs = try item("needs_you", reason: "request")
        let g = InboxView.Groups(needsYou: [needs], working: [working], idle: [idle], snoozed: [], settled: [settled])
        let pinned = InboxView.shelves(g)
        XCTAssertEqual(pinned.map(\.label), ["Working", "Settled"])
        XCTAssertEqual(pinned.map(\.preview), [true, false])
        XCTAssertEqual(pinned.map(\.items.count), [1, 1])
        let none = InboxView.Groups(needsYou: [needs], working: [], idle: [idle], snoozed: [], settled: [])
        XCTAssertTrue(InboxView.shelves(none).isEmpty)
    }

    /// ↑/↓ cross the seam between the list and the pinned shelves; elsewhere each list moves on its own.
    func testArrowsCrossBetweenTheGroupsAndTheShelves() {
        let groups = ["a", "b"], shelves = ["w", "s"]
        XCTAssertEqual(MacSidebarLayout.crossing(from: "b", down: true, list: groups, shelves: shelves), "w")
        XCTAssertEqual(MacSidebarLayout.crossing(from: "w", down: false, list: groups, shelves: shelves), "b")
        XCTAssertNil(MacSidebarLayout.crossing(from: "a", down: true, list: groups, shelves: shelves))
        XCTAssertNil(MacSidebarLayout.crossing(from: "s", down: false, list: groups, shelves: shelves))
        XCTAssertNil(MacSidebarLayout.crossing(from: "w", down: true, list: groups, shelves: shelves))
        XCTAssertNil(MacSidebarLayout.crossing(from: "b", down: true, list: groups, shelves: []), "every shelf shut: nowhere to go")
        XCTAssertNil(MacSidebarLayout.crossing(from: "w", down: false, list: [], shelves: shelves))
        XCTAssertNil(MacSidebarLayout.crossing(from: nil, down: true, list: groups, shelves: shelves))
    }

    /// A measured height holds only for the rows it was measured with. A scroll view's content is never shorter
    /// than its frame, so after a shelf closes (or rows leave it) the old measurement would hold the block at its open
    /// height, headers on top of empty room: the block goes back to the estimate, and measures itself again from there.
    func testShelvesShrinkWhenTheirRowsGo() {
        let open = MacSidebarLayout.ShelfLayout(rows: ["s1", "s2", "s3"])
        let shut = MacSidebarLayout.ShelfLayout(rows: [])
        let measured = MacSidebarLayout.ShelfMeasure(layout: open, height: 230)
        XCTAssertEqual(MacSidebarLayout.shelfContent(measured: measured, layout: open), 230, "the rows it was measured with")
        XCTAssertEqual(MacSidebarLayout.shelfContent(measured: measured, layout: shut), MacSidebarLayout.estimatedContent(rows: 0),
                       "closed: back to no rows")
        let fewer = MacSidebarLayout.ShelfLayout(rows: ["s1", "s3"])
        XCTAssertEqual(MacSidebarLayout.shelfContent(measured: measured, layout: fewer), MacSidebarLayout.estimatedContent(rows: 2),
                       "a row left the shelf")
        XCTAssertEqual(MacSidebarLayout.shelfContent(measured: nil, layout: open), MacSidebarLayout.estimatedContent(rows: 3),
                       "not measured yet")
    }

    /// The usage bars under the shelves count in the estimate, all macOS 14 has (it cannot measure a list), so they are
    /// not cut off there; a change of the bars re-measures from it.
    func testTheUsageBarsCountInTheShelvesEstimate() {
        let withBars = MacSidebarLayout.ShelfLayout(rows: [], usageHeight: 98)
        XCTAssertEqual(MacSidebarLayout.shelfContent(measured: nil, layout: withBars), MacSidebarLayout.estimatedContent(rows: 0) + 98)
        let measured = MacSidebarLayout.ShelfMeasure(layout: MacSidebarLayout.ShelfLayout(rows: []), height: 60)
        XCTAssertEqual(MacSidebarLayout.shelfContent(measured: measured, layout: withBars),
                       MacSidebarLayout.estimatedContent(rows: 0) + 98, "measured before the bars arrived")
    }

    /// The header strip keeps its height and the open shelf's rows give way under it: the block (strip and rows) grows
    /// with the rows up to its cap, then only the rows' list is shorter, and scrolls.
    func testTheHeadersStayAndTheRowsGiveWay() {
        // 800 pt sidebar, 90 pt of tools and footer: the block's cap is 360.
        XCTAssertTrue(MacSidebarLayout.shelfBlock(strip: 72, rows: 100, sidebar: 800, chrome: 90) == (172, 100), "under the cap")
        XCTAssertTrue(MacSidebarLayout.shelfBlock(strip: 72, rows: 2_000, sidebar: 800, chrome: 90) == (360, 288), "capped: the rows scroll")
        XCTAssertTrue(MacSidebarLayout.shelfBlock(strip: 72, rows: 0, sidebar: 800, chrome: 90) == (72, 0), "every shelf shut")
        XCTAssertTrue(MacSidebarLayout.shelfBlock(strip: 72, rows: 400, sidebar: 150, chrome: 90) == (0, 0), "no room at all: no block")
        // 220 pt sidebar: the share cap is 99, under the strip; the list keeps its 120 pt, and the strip its 100.
        XCTAssertTrue(MacSidebarLayout.shelfBlock(strip: 100, rows: 400, sidebar: 220, chrome: 0) == (100, 0), "the headers stay whole")
        // 400 pt sidebar: the share cap is 180; a 200 pt strip (headers and a note) gets the 190 the list leaves.
        XCTAssertTrue(MacSidebarLayout.shelfBlock(strip: 200, rows: 50, sidebar: 400, chrome: 90) == (190, 0),
                      "never into the list's minimum")
    }

    /// The pinned block is as tall as its content, up to 45 % of the sidebar; it scrolls inside beyond that.
    func testPinnedBlockGrowsUpTo45PercentOfTheSidebar() {
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 90, sidebar: 800, chrome: 90), 90)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 500, sidebar: 800, chrome: 90), 360)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 360, sidebar: 800, chrome: 90), 360)
    }

    /// In a short window the list keeps 120 pt between the tools and the footer, so what needs you stays in reach.
    func testPinnedBlockLeavesTheGroupsRoomInAShortWindow() {
        // 350 − 90 (tools and footer) − 120 = 140, under 45 % (157.5).
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 400, sidebar: 350, chrome: 90), 140)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 108, sidebar: 350, chrome: 90), 108)
        XCTAssertEqual(MacSidebarLayout.shelfHeight(content: 400, sidebar: 150, chrome: 90), 0, "no room at all: no block")
    }

    /// Before the rows' list measures itself (and on macOS 14) its height comes from its visible rows; the screenshot
    /// test checks it against the drawn list (Working's three rows and the usage bars, 343 pt with 150 pt of bars).
    func testPinnedBlockEstimateMatchesTheDrawnList() {
        XCTAssertEqual(MacSidebarLayout.estimatedContent(rows: 0), 42)
        XCTAssertEqual(MacSidebarLayout.estimatedContent(rows: 3), 192)
    }

    func testFocusingAThreadLeavesTheDashboardOnlyInItsWindow() {
        XCTAssertNil(MacWindow.page(.stats, afterFocusOn: "a", showing: "a"))
        XCTAssertEqual(MacWindow.page(.stats, afterFocusOn: "a", showing: "b"), .stats)
        XCTAssertEqual(MacWindow.page(.stats, afterFocusOn: "a", showing: nil), .stats)
    }

    func testOpenThreadAnnouncesTheFocusedThread() {
        let state = MacAppState(isTestRun: true, isFixtureRun: false)
        var seen: [String] = []
        let watch = state.focusedThread.sink { seen.append($0) }
        state.openThread("dev-x")
        watch.cancel()
        XCTAssertEqual(seen, ["dev-x"])
    }

    func testNeedsYouCountLeavesOutFinishedRuns() {
        func item(_ id: String, _ reason: String) -> InboxItem {
            try! JSONDecoder().decode(InboxItem.self, from: Data("""
            {"sessionId":"\(id)","runtime":"chat","title":"t","project":"p","repo":"r","agent":"claude",
             "attention":{"section":"needs_you","reason":"\(reason)","since":1},"lastText":null}
            """.utf8))
        }
        XCTAssertEqual(InboxView.needsYouCount([item("a", "request"), item("b", "completed"), item("c", "failed")]), 2)
    }

    func testDashboardListsEveryPageOnceInTheWebOrder() {
        let listed = MacDashboardPage.sections.flatMap(\.pages)
        XCTAssertEqual(Set(listed), Set(MacDashboardPage.allCases))
        XCTAssertEqual(listed.count, MacDashboardPage.allCases.count)
        XCTAssertEqual(MacDashboardPage.sections.map(\.title), ["Workspace", "Operations", "System"])
        XCTAssertEqual(listed.map(\.title), ["Overview", "Sessions", "Folders", "Statistics", "AI limits", "Unpushed",
                                             "Schedules", "Agent upkeep", "Production writes", "Operations", "SSH keys",
                                             "Hardware", "Activity"])
    }
}
