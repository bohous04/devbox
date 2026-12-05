#if DEBUG
import XCTest
@testable import DevboxApp

/// The fixture run's scripted changes (`-DevboxEvents`), which the UI tests use to move rows under the selection.
final class FixtureEventsTests: XCTestCase {
    func testParse() {
        XCTAssertEqual(FixtureEvents.parse("dev-a=working:running@3,appearance=dark@4.5,dev-b=idle@0,dev-a.activity=busy@3"), [
            .init(at: 3, change: .move(sessionId: "dev-a", section: "working", reason: "running")),
            .init(at: 4.5, change: .appearance("dark")),
            .init(at: 0, change: .move(sessionId: "dev-b", section: "idle", reason: nil)),
            .init(at: 3, change: .activity(sessionId: "dev-a", activity: "busy")),
        ])
        for bad in ["dev-a.activity=asleep@1", "", "dev-a=working", "dev-a=busy@1", "appearance=dim@1", "dev-a=working@-1", "dev-a@1", "dev-a=working:x:y@1"] {
            XCTAssertNil(FixtureEvents.parse(bad), bad)
        }
    }
}
#endif
