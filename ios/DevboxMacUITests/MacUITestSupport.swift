import XCTest

/// The Mac app on the DEBUG fixtures (`-DevboxFixtures demo`): no devd is ever reached, and the run keeps a throwaway
/// window list and registers no login item (MacAppState.isFixtureRun).
extension XCTestCase {
    /// `set`: the fixture set (demo, empty, offline). `events`: FixtureEvents' script (`-DevboxEvents`). The default size is taller than any screen, so AppKit fits
    /// the window to the screen's full height.
    func launchMac(set: String = "demo", events: String? = nil, select: String? = nil, size: String = "1200x4000") -> XCUIApplication {
        let app = XCUIApplication()
        // -DevboxLogSidebar: PROBE ONLY (drop before a PR), the sidebar's measures in the unified log ("SIDEBAR").
        var args = ["-DevboxFixtures", set, "-DevboxWindowSize", size, "-DevboxLogSidebar"]
        if let events { args += ["-DevboxEvents", events] }
        if let select { args += ["-DevboxSelect", select] }
        app.launchArguments = args
        app.launch()
        XCTAssertTrue(app.windows.firstMatch.textFields["Search"].waitForExistence(timeout: 20), "the window did not open")
        return app
    }

    /// Clicks the sidebar row titled `title` in the front window.
    func pick(_ app: XCUIApplication, _ title: String) {
        let row = app.windows.firstMatch.staticTexts[title].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10), "no row \(title)")
        row.click()
    }

    func pause(_ seconds: TimeInterval) { Thread.sleep(forTimeInterval: seconds) }

    /// The sidebar's chrome: the search field under the title bar, Settings at the bottom of the window, and the
    /// list's first row in sight between them.
    func assertChrome(_ app: XCUIApplication, _ moment: String, file: StaticString = #filePath, line: UInt = #line) {
        let window = app.windows.firstMatch
        let frame = window.frame
        let search = window.textFields["Search"]
        XCTAssertTrue(search.exists && search.isHittable, "\(moment): the search field is gone", file: file, line: line)
        XCTAssertGreaterThan(search.frame.minY, frame.minY + 24, "\(moment): the search field is under the title bar", file: file, line: line)
        let settings = window.buttons["Settings"]
        XCTAssertTrue(settings.exists && settings.isHittable, "\(moment): the footer's Settings is gone", file: file, line: line)
        XCTAssertLessThanOrEqual(settings.frame.maxY, frame.maxY, "\(moment): the footer is below the window", file: file, line: line)
        XCTAssertGreaterThan(settings.frame.maxY, frame.maxY - 80, "\(moment): the footer left the bottom", file: file, line: line)
        let first = window.staticTexts["Run the invoice table migration"]
        XCTAssertTrue(first.exists && first.isHittable, "\(moment): the list's first row is not in sight", file: file, line: line)
    }
}
