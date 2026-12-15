import AppKit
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

    /// Image data counts; a Finder-copied image file does not (it stays a text paste), nor does image data with text.
    func testOnlyImageDataOnThePasteboardCounts() throws {
        let pb = NSPasteboard(name: NSPasteboard.Name("devbox-tests-\(UUID().uuidString)"))
        defer { pb.releaseGlobally() }
        let png = Data([0x89, 0x50, 0x4e, 0x47])

        pb.clearContents()
        pb.setData(png, forType: .png)
        XCTAssertEqual(TerminalPaste.imageCount(in: pb), 1)

        pb.clearContents()
        pb.declareTypes([.string, .png], owner: nil)
        pb.setString("A1\tB1", forType: .string)
        pb.setData(png, forType: .png)
        XCTAssertEqual(TerminalPaste.imageCount(in: pb), 0)

        let dir = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appending(path: "shot.png")
        try png.write(to: file)
        pb.clearContents()
        pb.writeObjects([file as NSURL])
        XCTAssertEqual(ComposerPaste.images(in: pb).count, 1, "the composer takes the file")
        XCTAssertEqual(TerminalPaste.imageCount(in: pb), 0, "the terminal leaves it")
    }
}
