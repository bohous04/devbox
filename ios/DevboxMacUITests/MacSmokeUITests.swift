import XCTest

/// The Mac app launched on the DEBUG fixtures (`-DevboxFixtures demo`): no devd is ever reached.
final class MacSmokeUITests: XCTestCase {
    func testLaunchShowsTheSidebar() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-DevboxFixtures", "demo", "-DevboxWindowSize", "1400x900"]
        app.launch()
        defer { app.terminate() }
        let search = app.windows.firstMatch.textFields["Search"]
        XCTAssertTrue(search.waitForExistence(timeout: 15), "no search field")
        print("UIDBG tree:\n\(app.windows.firstMatch.debugDescription)")
    }
}
