import XCTest

/// The rest of the inventory: every dashboard page, the changes chip and card, rows leaving under the selection,
/// the empty, unreachable, paused and garbled states, and the row menu's actions, which the fixtures do not serve
/// and must therefore fail where the owner sees it.
final class MacGapUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private static let pages = ["Overview", "Sessions", "Folders", "Statistics", "AI limits", "Unpushed", "Schedules",
                                "Agent upkeep", "Production writes", "Operations", "SSH keys", "Hardware", "Activity"]

    /// Each dashboard page opens from its sidebar row without a fixture gap, and Sessions leads back to the inbox.
    func testEveryDashboardPage() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        app.typeKey("d", modifierFlags: .command)
        for page in Self.pages {
            let row = window.outlines.firstMatch.staticTexts[page].firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 5), "no \(page) in the dashboard's sidebar")
            row.click()
            pause(1.5)
            let gap = window.staticTexts.matching(NSPredicate(format: "label CONTAINS 'no fixture for'")).firstMatch
            XCTAssertFalse(gap.exists, "\(page): \(gap.exists ? gap.label : "")")
            XCTAssertEqual(app.state, .runningForeground, "\(page) took the app down")
        }
        window.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Sessions'")).firstMatch.click()
        XCTAssertTrue(window.textFields["Search"].waitForExistence(timeout: 5), "Sessions did not lead back")
        assertChrome(app, "after the dashboard pages")
    }

    /// The changes chip in the thread's toolbar opens the changes card in the chat.
    func testChangesChipOpensTheCard() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        pick(app, "Add a retry queue to the offline sync")
        let chip = window.buttons.matching(NSPredicate(format: "label CONTAINS 'lines added'")).firstMatch
        XCTAssertTrue(chip.waitForExistence(timeout: 10), "no changes chip")
        chip.click()
        XCTAssertTrue(window.descendants(matching: .any)["Changed files"].waitForExistence(timeout: 5), "the chip opened no card")
        assertChrome(app, "after the changes card")
    }

    /// The selected row leaves the inbox (devd removed the session): the sidebar keeps its chrome and the row goes.
    func testSelectedRowRemoved() {
        let app = launchMac(events: "dev-lumen-docs=removed@4")
        defer { app.terminate() }
        pick(app, "Write the 2.4 release notes")
        pause(5.5)
        XCTAssertFalse(app.windows.firstMatch.outlines.firstMatch.staticTexts["Write the 2.4 release notes"].exists, "the removed row stayed")
        assertChrome(app, "after the selected row left")
    }

    /// An empty inbox says so, with the chrome in place.
    func testEmptyInbox() {
        let app = launchMac(set: "empty")
        defer { app.terminate() }
        XCTAssertTrue(app.windows.firstMatch.staticTexts["Nothing waiting for you"].waitForExistence(timeout: 10), "no empty state")
        let window = app.windows.firstMatch
        XCTAssertTrue(window.textFields["Search"].isHittable && window.buttons["Settings"].isHittable, "the empty sidebar lost its chrome")
    }

    /// devd unreachable from the start: the sidebar says it cannot load, and the app stays usable.
    func testUnreachableDevd() {
        let app = launchMac(set: "offline")
        defer { app.terminate() }
        let window = app.windows.firstMatch
        let error = window.staticTexts.matching(NSPredicate(format: "label BEGINSWITH \"Can't load the inbox\"")).firstMatch
        XCTAssertTrue(error.waitForExistence(timeout: 15), "no load error shown")
        XCTAssertTrue(window.buttons["Settings"].isHittable, "no way to Settings while unreachable")
        app.typeKey("d", modifierFlags: .command)
        app.typeKey("d", modifierFlags: .command)
        XCTAssertTrue(window.textFields["Search"].waitForExistence(timeout: 5))
    }

    /// The inbox stream drops and is refused: the paused banner shows; it clears when the stream is back.
    func testPausedAndBack() {
        let app = launchMac(events: "stream=down@3,stream=up@12")
        defer { app.terminate() }
        let window = app.windows.firstMatch
        let paused = window.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Live updates paused'")).firstMatch
        XCTAssertTrue(paused.waitForExistence(timeout: 10), "no paused banner")
        assertChrome(app, "paused")
        XCTAssertTrue(paused.waitForNonExistence(timeout: 20), "the banner stayed after the stream came back")
        assertChrome(app, "back")
    }

    /// An unreadable inbox frame shows that an update was dropped, and the sidebar keeps working.
    func testGarbledFrame() {
        let app = launchMac(events: "inbox=garbled@3")
        defer { app.terminate() }
        let window = app.windows.firstMatch
        let dropped = window.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Live update dropped'")).firstMatch
        XCTAssertTrue(dropped.waitForExistence(timeout: 10), "a garbled frame went unmentioned")
        pick(app, "Draft the onboarding emails")
        assertChrome(app, "after a garbled frame")
    }

    /// Rename from the row's menu: the fixtures have no rename route, so the sheet stays and says why.
    func testRenameFailsVisibly() {
        let app = launchMac()
        defer { app.terminate() }
        app.windows.firstMatch.staticTexts["Write the 2.4 release notes"].firstMatch.rightClick()
        app.menuItems["Rename Session…"].click()
        let sheet = app.sheets.firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 5), "no rename sheet")
        sheet.textFields.firstMatch.typeText("Fictional name")
        sheet.buttons["Rename"].click()
        pause(2)
        XCTAssertTrue(sheet.exists, "a failed rename closed the sheet")
        XCTAssertTrue(sheet.staticTexts.matching(NSPredicate(format: "label CONTAINS 'fixture'")).firstMatch.exists, "the failure is not shown")
        sheet.buttons["Cancel"].click()
        assertChrome(app, "after the failed rename")
    }

    /// Settle and End from the menu, then Back to the Inbox from the settled row's menu (both served by the fixtures).
    func testMenuSettleAndBack() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        window.staticTexts["Write the 2.4 release notes"].firstMatch.rightClick()
        app.menuItems["Settle and End"].click()
        XCTAssertTrue(window.buttons["Undo settle"].waitForExistence(timeout: 5), "the menu's settle showed no notice")
        let settled = window.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Settled'")).firstMatch
        settled.click()
        let row = window.staticTexts["Write the 2.4 release notes"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5), "the settled row is not on the open shelf")
        row.rightClick()
        app.menuItems["Back to the Inbox"].click()
        pause(1.5)
        assertChrome(app, "after Back to the Inbox")
    }

    /// Snooze… opens the row's actions; the fixtures lack the snooze routes, so a choice must fail visibly, never
    /// silently.
    func testSnoozeSheetOpens() {
        let app = launchMac()
        defer { app.terminate() }
        app.windows.firstMatch.staticTexts["Write the 2.4 release notes"].firstMatch.rightClick()
        app.menuItems["Snooze…"].click()
        let sheet = app.sheets.firstMatch
        XCTAssertTrue(sheet.waitForExistence(timeout: 5), "no snooze sheet")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 5), "Esc did not close the snooze sheet")
        assertChrome(app, "after the snooze sheet")
    }
}
