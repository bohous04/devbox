#if DEBUG
import AppKit
import SwiftUI
import XCTest
@testable import DevboxApp

/// A thread resting at its end stays still: lifting a cut row out of view (ThreadEdge) must not measure the edge again
/// and again, the thread jumping between the lifted and the unlifted position.
@MainActor
final class ThreadEdgeRestTests: XCTestCase {
    override func setUp() {
        super.setUp()
        FixtureMode.requested = "demo"
    }

    override func tearDown() {
        FixtureMode.requested = nil
        super.tearDown()
    }

    func testAThreadAtRestDoesNotJump() throws {
        // Heights at which the top edge cuts a row of the fixture.
        for height in [620.0, 635.0, 642.0] {
            let (settling, resting) = try lifts(height: height)
            XCTAssertGreaterThan(settling, 0, "at \(Int(height)) pt no row was cut: the test measures nothing")
            XCTAssertEqual(resting, 0, "at \(Int(height)) pt the thread at rest lifted its edge \(resting) more times")
        }
    }

    /// A long thread opens at its end. A lazy stack places it by estimated row heights: it rested thousands of points
    /// short of its end, with nothing to take it there.
    func testALongThreadOpensAtItsEnd() throws {
        let window = try open(MirrorFixtures.nightId, height: 800)
        defer { window.close() }
        func all(_ v: NSView) -> [NSView] { [v] + v.subviews.flatMap(all) }
        let frame = try XCTUnwrap(window.contentView?.superview)
        /// How far the thread's view ends short of its end, and the thread's height.
        func short() -> (by: CGFloat, of: CGFloat)? {
            guard let thread = all(frame).compactMap({ $0 as? NSScrollView })
                .max(by: { ($0.documentView?.frame.height ?? 0) < ($1.documentView?.frame.height ?? 0) }),
                let height = thread.documentView?.frame.height else { return nil }
            return (height + thread.contentInsets.bottom - thread.documentVisibleRect.maxY, height)
        }
        let deadline = Date().addingTimeInterval(8)
        while abs(short()?.by ?? .infinity) > 2, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        // And it stays there: the heights have settled.
        RunLoop.main.run(until: Date().addingTimeInterval(1))
        let rest = try XCTUnwrap(short(), "no thread")
        XCTAssertGreaterThan(rest.of, 5_000, "the fixture is too short to be placed by estimates")
        XCTAssertEqual(rest.by, 0, accuracy: 2, "the thread does not rest at its end")
    }

    /// The Mac window on `id`'s chat, as the user sees it (toolbar, Chat tab), with its thread loaded.
    private func open(_ id: String, height: CGFloat) throws -> NSWindow {
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let client = try XCTUnwrap(state.appModel.client)
        let store = state.windows.store(for: id, client: client)
        // A tmux window opens on Chat when that is remembered.
        TmuxTabMemory.shared.remember(.chat, for: TmuxTabMemory.key(id, createdAt: MirrorFixtures.createdAt))
        defer { TmuxTabMemory.shared.prune(keeping: []) }
        let root = MacWindowContent(thread: .constant(id), page: .constant(nil), newSession: .constant(false), findPending: .constant(false))
            .environmentObject(state).environmentObject(state.appModel)
        let size = NSSize(width: 1200, height: height)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: root)
        window.setContentSize(size)
        // Far off any screen: AppKit still lays out a window that is ordered in.
        window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
        window.orderFront(nil)
        let deadline = Date().addingTimeInterval(8)
        while store.thread == nil, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        XCTAssertNotNil(store.thread, "the fixture thread did not load")
        return window
    }

    /// The edge's lifts until the thread settled (its first lift), then over 3 s at rest.
    private func lifts(height: CGFloat) throws -> (settling: Int, resting: Int) {
        let start = ThreadEdge.lifts[MirrorFixtures.longId, default: 0]
        let window = try open(MirrorFixtures.longId, height: height)
        defer { window.close() }
        // The edge is measured 400 ms after the thread settles (ChatScreen): wait for that lift, however slow the
        // machine, then give its scroll a moment to finish.
        let liftDeadline = Date().addingTimeInterval(8)
        while ThreadEdge.lifts[MirrorFixtures.longId, default: 0] == start, Date() < liftDeadline { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        RunLoop.main.run(until: Date().addingTimeInterval(1))
        let settled = ThreadEdge.lifts[MirrorFixtures.longId, default: 0]
        RunLoop.main.run(until: Date().addingTimeInterval(3))
        return (settled - start, ThreadEdge.lifts[MirrorFixtures.longId, default: 0] - settled)
    }
}
#endif
