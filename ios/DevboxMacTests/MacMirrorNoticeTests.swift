#if DEBUG
import AppKit
import SwiftUI
import XCTest
@testable import DevboxApp

/// An agent waiting in the terminal with a long question (devd's terminalPrompt, a hook's reason of any length): the
/// notice above the composer must not grow the window's content past the window, which pushed the sidebar and the
/// thread out of view.
@MainActor
final class MacMirrorNoticeTests: XCTestCase {
    override func setUp() {
        super.setUp()
        FixtureMode.requested = "demo"
        TmuxTabMemory.shared.remember(.chat, for: TmuxTabMemory.key(MirrorFixtures.waitingId, createdAt: MirrorFixtures.createdAt))
    }

    override func tearDown() {
        TmuxTabMemory.shared.prune(keeping: [])
        FixtureMode.requested = nil
        super.tearDown()
    }

    func testALongTerminalQuestionFitsTheWindow() throws {
        let (window, content, split) = try open(MirrorFixtures.waitingId, height: 862)
        defer { window.close() }
        XCTAssertEqual(content, 862, accuracy: 1, "the window kept its height")
        XCTAssertLessThanOrEqual(split, content + 1, "the window's content (\(Int(split)) pt) is taller than the window (\(Int(content)) pt)")
    }

    /// The measure itself: a session with no notice keeps the window.
    func testASessionWithoutANoticeFitsTheWindow() throws {
        TmuxTabMemory.shared.remember(.chat, for: TmuxTabMemory.key(MirrorFixtures.claudeId, createdAt: MirrorFixtures.createdAt))
        let (window, content, split) = try open(MirrorFixtures.claudeId, height: 862, prompt: false)
        defer { window.close() }
        XCTAssertEqual(content, 862, accuracy: 1)
        XCTAssertLessThanOrEqual(split, content + 1)
    }

    /// The window's content height and its split view's height, once the mirror loaded.
    private func open(_ thread: String, height: CGFloat, prompt: Bool = true) throws -> (NSWindow, CGFloat, CGFloat) {
        let state = MacAppState(isTestRun: false, isFixtureRun: true)
        state.appModel.reloadConfiguration()
        let client = try XCTUnwrap(state.appModel.client)
        let store = state.windows.store(for: thread, client: client)
        let root = MacWindowContent(thread: .constant(thread), page: .constant(nil), newSession: .constant(false), findPending: .constant(false))
            .environmentObject(state).environmentObject(state.appModel)
        let size = NSSize(width: 1300, height: height)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: root)
        window.setContentSize(size)
        window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
        window.orderFront(nil)
        let deadline = Date().addingTimeInterval(8)
        while store.mirror == nil, Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.1)) }
        XCTAssertNotNil(store.mirror, "the fixture's mirror did not load")
        XCTAssertEqual(store.mirror?.terminalPrompt != nil, prompt)
        RunLoop.main.run(until: Date().addingTimeInterval(1.5))
        let split = try XCTUnwrap(Self.split(in: window.contentView!), "no split view in the window")
        return (window, window.contentView!.bounds.height, split.frame.height)
    }

    private static func split(in v: NSView) -> NSSplitView? {
        (v as? NSSplitView) ?? v.subviews.lazy.compactMap(split).first
    }
}
#endif
