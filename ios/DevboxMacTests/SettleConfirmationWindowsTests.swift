import AppKit
import SwiftUI
import XCTest
@testable import DevboxApp

/// The settler's question is the app's, shown only in the window that asked (SettleConfirmation). A question asked in
/// another window replaces the first one: the first window's alert goes, and the new one stays and shows.
@MainActor
final class SettleConfirmationWindowsTests: XCTestCase {
    override func tearDown() { FixtureMode.requested = nil }

    func testAQuestionFromAnotherWindowSurvivesTheFirstAlertGoing() throws {
        let settler = try swap(asking: "dev-acme-billing", then: "dev-acme-billing")
        XCTAssertNil(settler.problem)
    }

    /// Another session's question also replaces the first (which is said and abandoned, InboxSettler.settle); the
    /// first alert going still leaves the new question.
    func testAnotherSessionsQuestionSurvivesTheFirstAlertGoing() throws {
        let settler = try swap(asking: "dev-acme-billing", then: "dev-lumen-app")
        XCTAssertEqual(settler.problem?.hasPrefix("Didn't settle"), true, settler.problem ?? "nil")
        XCTAssertEqual(settler.abandoned, "dev-acme-billing")
    }

    /// Window A asks about `first`, then window B about `second`; B's question must survive A's alert going.
    /// Synchronous, spinning the run loop for the async steps: an alert's sheet closing runs a nested run loop, which
    /// crashed AppKit at times when the test itself ran as a main-actor task.
    private func swap(asking first: String, then second: String) throws -> MacSettler {
        func spin(_ s: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(s)) }
        func run(_ work: @escaping @MainActor () async -> Void) {
            var done = false
            Task { @MainActor in await work(); done = true }
            let deadline = Date().addingTimeInterval(10)
            while !done, Date() < deadline { spin(0.05) }
            XCTAssertTrue(done, "timed out")
        }
        FixtureMode.requested = "demo"
        let store = InboxStore(client: FixtureMode.client())
        run { await store.load() }
        let one = try XCTUnwrap(store.items?.first { $0.sessionId == first })
        let two = try XCTUnwrap(store.items?.first { $0.sessionId == second })
        let settler = MacSettler(lifetime: .seconds(60), voiceOver: { false })

        func window(_ x: CGFloat) -> NSWindow {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400),
                             styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
            w.isReleasedWhenClosed = false
            w.contentView = NSHostingView(rootView: Color.clear
                .modifier(SettleConfirmation(settler: settler, store: store, window: ObjectIdentifier(w))))
            w.setFrameOrigin(NSPoint(x: -20_000 + x, y: -20_000))
            w.orderFront(nil)
            return w
        }
        let a = window(0), b = window(1000)
        defer { a.close(); b.close() }

        run { await settler.settle(one, in: store, window: ObjectIdentifier(a)) }
        spin(1)
        XCTAssertEqual(settler.confirming?.window, ObjectIdentifier(a))
        XCTAssertNotNil(a.attachedSheet, "window A shows its question")

        run { await settler.settle(two, in: store, window: ObjectIdentifier(b)) }
        XCTAssertEqual(settler.confirming?.window, ObjectIdentifier(b), "B's question replaced A's")
        spin(1.5)
        XCTAssertNil(a.attachedSheet, "A's alert went")
        XCTAssertEqual(settler.confirming?.window, ObjectIdentifier(b), "A's alert going cleared B's question")
        XCTAssertNotNil(b.attachedSheet, "window B shows its question")
        return settler
    }
}
