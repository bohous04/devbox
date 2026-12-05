import XCTest

/// The sidebar keeps its chrome in the real window while its rows move under the selection and the system switches
/// to dark mode (the break the owner saw on 2026-12-02: search, shelves and footer gone, the list under the title
/// bar, until the window closed). The changes come from the fixture's scripted events (FixtureEvents).
final class MacSidebarChromeUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// The owner picks a tmux row in the list (its thread opens on Chat); moments later it turns Working: the row moves
    /// into the shut Working shelf and the header's state line says "Working…". Later the automatic dark mode switches
    /// the appearance.
    func testPickedRowTurnsWorkingThenDarkMode() throws {
        for delay in [3, 5] {
            let app = launchMac(events: "appearance=light@0,dev-orchard-api-3=working:running@\(delay),dev-orchard-api-3.activity=busy@\(delay),appearance=dark@\(delay + 2)")
            pick(app, "api #3")
            pause(Double(delay) + 3.5)
            assertChrome(app, "move at \(delay) s, then dark")
            app.terminate()
        }
    }

    /// The same with the Working shelf open, so the selected row shows in the shelves' list as it arrives.
    func testPickedRowMovesIntoTheOpenShelf() throws {
        let app = launchMac(events: "appearance=light@0,dev-orchard-api-3=working:running@5,dev-orchard-api-3.activity=busy@5,appearance=dark@7")
        let working = app.windows.firstMatch.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Working'")).firstMatch
        XCTAssertTrue(working.waitForExistence(timeout: 10), "no Working shelf header")
        working.click()
        pick(app, "api #3")
        pause(8.5)
        assertChrome(app, "move into the open shelf, then dark")
        app.terminate()
    }

    /// Dark mode switching while a chat row is selected and every shelf shows.
    func testDarkModeWithShelvesShowing() throws {
        let app = launchMac(events: "appearance=light@0,appearance=dark@4")
        pick(app, "Draft the onboarding emails")
        pause(6)
        assertChrome(app, "dark")
        app.terminate()
    }
}
