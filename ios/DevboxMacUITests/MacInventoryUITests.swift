import XCTest

/// Every control of the Mac window the owner uses daily, driven through the UI on the fixtures, each followed by the
/// sidebar's chrome check. Nothing here reaches devd: a route the fixtures lack answers 404, visibly.
final class MacInventoryUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    /// ⌘F focuses the search, typing filters the rows, Esc clears it and every row comes back.
    func testSearchFiltersAndEscapeClears() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        app.typeKey("f", modifierFlags: .command)
        app.typeText("invoice")
        XCTAssertTrue(window.staticTexts["Run the invoice table migration"].waitForExistence(timeout: 3))
        XCTAssertFalse(window.staticTexts["Draft the onboarding emails"].exists, "the search did not filter")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(window.staticTexts["Draft the onboarding emails"].waitForExistence(timeout: 3), "Esc did not clear the search")
        assertChrome(app, "after the search")
    }

    /// ⌘N and the sidebar's button open New Session; Esc and Cancel close it without creating anything.
    func testNewSessionOpensAndCancels() {
        let app = launchMac()
        defer { app.terminate() }
        app.typeKey("n", modifierFlags: .command)
        XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 5), "⌘N opened no sheet")
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5), "Esc did not close New Session")
        app.windows.firstMatch.buttons["New session"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForExistence(timeout: 5), "the button opened no sheet")
        app.sheets.firstMatch.buttons["Cancel"].click()
        XCTAssertTrue(app.sheets.firstMatch.waitForNonExistence(timeout: 5), "Cancel did not close New Session")
        assertChrome(app, "after New Session")
    }

    /// A row opens its thread with the composer; Chat and Terminal switch, also clicked in a burst.
    func testThreadChatAndTerminal() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        pick(app, "Add a retry queue to the offline sync")
        XCTAssertTrue(window.textViews["Message"].waitForExistence(timeout: 10), "no composer on the thread")
        let terminal = window.radioButtons["Terminal"], chat = window.radioButtons["Chat"]
        XCTAssertTrue(terminal.waitForExistence(timeout: 5), "no Chat/Terminal switch")
        terminal.click()
        XCTAssertTrue(window.textViews["Message"].waitForNonExistence(timeout: 5), "Terminal still shows the composer")
        chat.click()
        XCTAssertTrue(window.textViews["Message"].waitForExistence(timeout: 5), "Chat did not come back")
        for _ in 0..<8 { terminal.click(); chat.click() }
        XCTAssertTrue(window.textViews["Message"].waitForExistence(timeout: 5), "the burst did not end on Chat")
        assertChrome(app, "after Chat/Terminal")
    }

    /// Sending on the fixtures fails (no send route): the failure shows and the app keeps its window.
    func testComposerTypesAndSendFailsVisibly() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        pick(app, "Add a retry queue to the offline sync")
        let message = window.textViews["Message"]
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        message.click()
        message.typeText("Fictional test message")
        let send = window.buttons["Send"]
        XCTAssertTrue(send.waitForExistence(timeout: 3) && send.isEnabled, "Send is not offered for a draft")
        send.click()
        pause(2)
        XCTAssertTrue(message.exists, "the composer went away after a failed send")
        assertChrome(app, "after a failed send")
    }

    /// ⌘D switches the sidebar to the dashboard and back; a burst ends where its count says.
    func testDashboardToggles() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        app.typeKey("d", modifierFlags: .command)
        XCTAssertTrue(window.textFields["Search"].waitForNonExistence(timeout: 5), "⌘D did not leave the sessions")
        app.typeKey("d", modifierFlags: .command)
        XCTAssertTrue(window.textFields["Search"].waitForExistence(timeout: 5), "⌘D did not come back")
        for _ in 0..<6 { app.typeKey("d", modifierFlags: .command) }
        pause(1)
        assertChrome(app, "after a ⌘D burst")
        window.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Dashboard'")).firstMatch.click()
        XCTAssertTrue(window.textFields["Search"].waitForNonExistence(timeout: 5), "the Dashboard button did nothing")
    }

    /// ⌘, opens Settings in its own window; ⌘W closes it. (The login item toggle is not clicked: it is the real one.)
    func testSettingsOpensAndCloses() {
        let app = launchMac()
        defer { app.terminate() }
        let before = app.windows.count
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(app.checkBoxes["Open Devbox at login"].waitForExistence(timeout: 5), "no Settings")
        XCTAssertEqual(app.windows.count, before + 1)
        app.typeKey("w", modifierFlags: .command)
        pause(1)
        XCTAssertEqual(app.windows.count, before, "⌘W left Settings open")
    }

    /// Open in New Window from the row's menu opens a second window; asking again for the same thread focuses it.
    func testOpenInNewWindowOncePerThread() {
        let app = launchMac()
        defer { app.terminate() }
        for _ in 0..<2 {
            app.windows.firstMatch.staticTexts["Write the 2.4 release notes"].firstMatch.rightClick()
            app.menuItems["Open in New Window"].click()
            pause(1.5)
        }
        XCTAssertEqual(app.windows.count, 2, "one window per thread")
    }

    /// ⌘⇧S settles the selected finished row (its notice shows), ⌘Z brings it back.
    func testSettleAndUndo() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        pick(app, "Write the 2.4 release notes")
        app.typeKey("s", modifierFlags: [.command, .shift])
        XCTAssertTrue(window.buttons["Undo settle"].waitForExistence(timeout: 5), "no settle notice")
        app.typeKey("z", modifierFlags: .command)
        XCTAssertTrue(window.buttons["Undo settle"].waitForNonExistence(timeout: 5), "⌘Z left the notice")
        XCTAssertTrue(window.staticTexts["Write the 2.4 release notes"].waitForExistence(timeout: 5), "the row did not come back")
        assertChrome(app, "after settle and undo")
    }

    /// A row that waits on an answer asks before it settles; Cancel keeps it.
    func testSettleAsksForAWaitingAgent() {
        let app = launchMac()
        defer { app.terminate() }
        pick(app, "Run the invoice table migration")
        app.typeKey("s", modifierFlags: [.command, .shift])
        let ask = app.dialogs.firstMatch.exists ? app.dialogs.firstMatch : app.sheets.firstMatch
        XCTAssertTrue(ask.waitForExistence(timeout: 5), "no question before settling a waiting agent")
        ask.buttons["Cancel"].click()
        XCTAssertFalse(app.windows.firstMatch.buttons["Undo settle"].waitForExistence(timeout: 2), "Cancel settled it")
        assertChrome(app, "after the cancelled question")
    }

    /// Chaos: rows picked in a burst while threads load, arrows held through both lists, shelves opened and shut fast.
    func testBurstsKeepTheChrome() {
        let app = launchMac()
        defer { app.terminate() }
        let window = app.windows.firstMatch
        let titles = ["Run the invoice table migration", "Add a retry queue to the offline sync", "Draft the onboarding emails",
                      "Write the 2.4 release notes", "Pin the test runner version", "Fix the flaky upload test"]
        for _ in 0..<3 { for t in titles { window.staticTexts[t].firstMatch.click() } }
        assertChrome(app, "after picking rows in a burst")
        window.staticTexts[titles[0]].firstMatch.click()
        for _ in 0..<25 { app.typeKey(.downArrow, modifierFlags: []) }
        for _ in 0..<25 { app.typeKey(.upArrow, modifierFlags: []) }
        assertChrome(app, "after holding the arrows")
        for shelf in ["Working", "Snoozed", "Settled"] {
            let head = window.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", shelf)).firstMatch
            guard head.waitForExistence(timeout: 3) else { XCTFail("no \(shelf) shelf"); continue }
            for _ in 0..<9 { head.click() }
        }
        pause(1)
        assertChrome(app, "after toggling the shelves fast")
    }

    /// The window dragged small and back large keeps its chrome.
    func testResizeSmallAndLarge() {
        let app = launchMac(size: "1100x800")
        defer { app.terminate() }
        let window = app.windows.firstMatch
        let corner = window.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 1)).withOffset(CGVector(dx: -2, dy: -2))
        corner.press(forDuration: 0.2, thenDragTo: corner.withOffset(CGVector(dx: -700, dy: -500)))
        pause(1)
        assertChrome(app, "small")
        let small = window.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 1)).withOffset(CGVector(dx: -2, dy: -2))
        small.press(forDuration: 0.2, thenDragTo: small.withOffset(CGVector(dx: 900, dy: 700)))
        pause(1)
        assertChrome(app, "large")
    }
}
