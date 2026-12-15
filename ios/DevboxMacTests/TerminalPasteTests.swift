import XCTest
@testable import DevboxApp

/// ⌘V in a Mac session's terminal: an image-only pasteboard goes to the agent as Ctrl+V (TerminalPaste).
final class TerminalPasteTests: XCTestCase {
    func testAnImageOnlyPasteInAMacSessionSendsCtrlV() {
        XCTAssertEqual(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: true, granted: true, images: 1), "\u{16}")
    }

    func testTextPastesVpsSessionsReadOnlyTerminalsAndOtherKeysAreLeftToTheTerminal() {
        XCTAssertNil(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: true, granted: true, images: 0))
        XCTAssertNil(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: false, granted: true, images: 1))
        XCTAssertNil(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: true, granted: false, images: 1))
        XCTAssertNil(TerminalPaste.input(isPasteKey: false, agentReadsPasteboard: true, granted: true, images: 1))
    }
}
