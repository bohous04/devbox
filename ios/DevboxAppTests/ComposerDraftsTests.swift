import XCTest
@testable import DevboxApp

@MainActor
final class ComposerDraftsTests: XCTestCase {
    private var defaults: UserDefaults!

    override func setUp() {
        defaults = UserDefaults(suiteName: "ComposerDraftsTests")!
        defaults.removePersistentDomain(forName: "ComposerDraftsTests")
        ComposerDrafts.store = defaults
        ComposerDrafts.forgetRun()
        FixtureMode.requested = nil
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: "ComposerDraftsTests")
        ComposerDrafts.store = .standard
        ComposerDrafts.forgetRun()
    }

    /// A draft's text comes back after a new launch; its images only within the run; an emptied draft is gone.
    func testTheTextOutlivesTheRunTheImagesDoNot() {
        let image = ComposerView.Attached(data: Data([1]), preview: nil)
        ComposerDrafts.save("dev-a", text: "half a thought", images: [image])
        XCTAssertEqual(ComposerDrafts.load("dev-a").images.count, 1)
        ComposerDrafts.forgetRun()
        let back = ComposerDrafts.load("dev-a")
        XCTAssertEqual(back.text, "half a thought")
        XCTAssertTrue(back.images.isEmpty)
        ComposerDrafts.save("dev-a", text: "", images: [])
        ComposerDrafts.forgetRun()
        XCTAssertEqual(ComposerDrafts.load("dev-a").text, "")
    }

    /// Over fixture data nothing reaches the defaults (the screenshot and UI tests' drafts stay in the run).
    func testFixtureDraftsStayInTheRun() {
        FixtureMode.requested = "demo"
        defer { FixtureMode.requested = nil }
        ComposerDrafts.save("dev-a", text: "fixture", images: [])
        XCTAssertEqual(ComposerDrafts.load("dev-a").text, "fixture")
        XCTAssertNil(defaults.array(forKey: ComposerDrafts.storeKey))
        ComposerDrafts.forgetRun()
        XCTAssertEqual(ComposerDrafts.load("dev-a").text, "")
    }

    /// Only the newest sessions' texts are kept; saving a session again makes it the newest.
    func testOnlyTheNewestTextsAreKept() {
        for i in 0...ComposerDrafts.keptTexts { ComposerDrafts.save("dev-\(i)", text: "t\(i)", images: []) }
        ComposerDrafts.save("dev-1", text: "again", images: [])
        ComposerDrafts.save("dev-x", text: "x", images: [])
        ComposerDrafts.forgetRun()
        XCTAssertEqual(ComposerDrafts.load("dev-0").text, "")
        XCTAssertEqual(ComposerDrafts.load("dev-2").text, "")
        XCTAssertEqual(ComposerDrafts.load("dev-1").text, "again")
        XCTAssertEqual(ComposerDrafts.load("dev-\(ComposerDrafts.keptTexts)").text, "t\(ComposerDrafts.keptTexts)")
    }
}
