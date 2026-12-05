import XCTest

/// The sidebar keeps its chrome in the real window while its rows move under the selection and the system switches
/// to dark mode (the break the owner saw on 2026-12-02: search, shelves and footer gone, the list under the title
/// bar, until the window closed). The changes come from the fixture's scripted events (FixtureEvents).
final class MacSidebarChromeUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// He picks a tmux row in the list; moments later it turns Working and moves into the shut Working shelf, and
    /// later the automatic dark mode switches the appearance.
    func testPickedRowTurnsWorkingThenDarkMode() throws {
        for delay in [3, 5] {
            let app = launch(events: "appearance=light@0,dev-orchard-api-3=working:running@\(delay),appearance=dark@\(delay + 2)")
            pick(app, "api #3")
            wait(Double(delay) + 3.5)
            try assertChrome(app, "move at \(delay) s, then dark")
            app.terminate()
        }
    }

    /// The same with the Working shelf open, so the selected row shows in the shelves' list as it arrives.
    func testPickedRowMovesIntoTheOpenShelf() throws {
        let app = launch(events: "appearance=light@0,dev-orchard-api-3=working:running@5,appearance=dark@7")
        let working = app.windows.firstMatch.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Working'")).firstMatch
        XCTAssertTrue(working.waitForExistence(timeout: 10), "no Working shelf header")
        working.click()
        pick(app, "api #3")
        wait(8.5)
        try assertChrome(app, "move into the open shelf, then dark")
        app.terminate()
    }

    /// Dark mode switching while a chat row is selected and every shelf shows.
    func testDarkModeWithShelvesShowing() throws {
        let app = launch(events: "appearance=light@0,appearance=dark@4")
        pick(app, "Draft the onboarding emails")
        wait(6)
        try assertChrome(app, "dark")
        app.terminate()
    }

    // MARK: -

    private func launch(events: String) -> XCUIApplication {
        let app = XCUIApplication()
        // Taller than any screen: AppKit fits the window to the screen's full height, as the owner's was.
        app.launchArguments = ["-DevboxFixtures", "demo", "-DevboxWindowSize", "1200x4000", "-DevboxEvents", events]
        app.launch()
        XCTAssertTrue(app.windows.firstMatch.textFields["Search"].waitForExistence(timeout: 20), "the window did not open")
        return app
    }

    private func pick(_ app: XCUIApplication, _ title: String) {
        let row = app.windows.firstMatch.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no row \(title)")
        row.click()
    }

    private func wait(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }

    /// The search field under the title bar, Settings and Dashboard at the bottom of the window, and the list's
    /// rows in between.
    private func assertChrome(_ app: XCUIApplication, _ moment: String) throws {
        let window = app.windows.firstMatch
        let frame = window.frame
        let search = window.textFields["Search"]
        XCTAssertTrue(search.exists && search.isHittable, "\(moment): the search field is gone")
        XCTAssertGreaterThan(search.frame.minY, frame.minY + 24, "\(moment): the search field is under the title bar")
        let settings = window.buttons["Settings"]
        XCTAssertTrue(settings.exists && settings.isHittable, "\(moment): the footer's Settings is gone")
        XCTAssertLessThanOrEqual(settings.frame.maxY, frame.maxY, "\(moment): the footer is below the window")
        XCTAssertGreaterThan(settings.frame.maxY, frame.maxY - 80, "\(moment): the footer left the bottom")
        let rows = window.staticTexts["Run the invoice table migration"]
        XCTAssertTrue(rows.exists && rows.isHittable, "\(moment): the list's first row is not in sight")
    }
}
