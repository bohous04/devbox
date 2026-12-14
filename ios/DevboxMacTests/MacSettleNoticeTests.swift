#if DEBUG
import AppKit
import SwiftUI
import XCTest
@testable import DevboxApp

/// The undo notice under the sidebar after a settle, at the sidebar's narrowest: "Settled · ending" stays on one line
/// and the session title truncates (the label used to wrap onto two lines in a narrow sidebar).
@MainActor
final class MacSettleNoticeTests: XCTestCase {
    override func tearDown() {
        FixtureMode.requested = nil
    }

    func testLabelStaysOnOneLineInANarrowSidebar() throws {
        FixtureMode.requested = "demo"
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let deadline = Date().addingTimeInterval(8)
        while state.inbox?.items == nil, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        let inbox = try XCTUnwrap(state.inbox, "the fixture inbox did not load")
        // The fixture row MacScreenshotTests settles too: devd settles it without a question.
        let item = try XCTUnwrap(inbox.items?.first { $0.sessionId == "dev-lumen-docs" }, "the fixture row to settle is missing")
        var done = false
        Task { await state.settler.settle(item, in: inbox); done = true }
        while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
        XCTAssertNil(state.settler.problem)
        XCTAssertNotNil(try XCTUnwrap(state.settler.notice))

        func notice(width: CGFloat) -> NSHostingView<some View> {
            let host = NSHostingView(rootView: MacSettleNotice(settler: state.settler, undo: {}).frame(width: width))
            host.frame = NSRect(origin: .zero, size: host.fittingSize)
            return host
        }
        // 260 is the sidebar's minimum width (MacWindow, navigationSplitViewColumnWidth).
        let narrow = notice(width: 260)
        XCTAssertEqual(narrow.fittingSize.height, notice(width: 600).fittingSize.height, accuracy: 0.5,
                       "the notice grew taller in a narrow sidebar: its label wrapped")

        if let path = ProcessInfo.processInfo.environment["MAC_SHOTS_DIR"], !path.isEmpty {
            narrow.layoutSubtreeIfNeeded()
            let rep = try XCTUnwrap(narrow.bitmapImageRepForCachingDisplay(in: narrow.bounds))
            narrow.cacheDisplay(in: narrow.bounds, to: rep)
            let png = try XCTUnwrap(rep.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: path).appending(path: "mac-settle-notice-260.png"))
        }
    }
}
#endif
