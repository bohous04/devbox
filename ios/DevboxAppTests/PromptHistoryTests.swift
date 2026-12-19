import XCTest
@testable import DevboxApp

final class PromptHistoryTests: XCTestCase {
    static let a = "37b17d5c-0fb8-4187-b0ae-f8b4d7f20ff2"
    static let b = "73287655-6041-4d50-b142-10769595ae7c"

    private func item(_ seq: Int, _ kind: ThreadItem.Kind, _ text: String) -> ThreadItem {
        ThreadItem(seq: seq, runId: nil, itemId: "\(seq)", kind: kind, text: text, ts: seq)
    }

    func testPromptsAreTheUserMessagesNewestLast() {
        let items = [item(1, .user, "first"), item(2, .assistant, "answer"), item(3, .user, "second"), item(4, .tool, "x")]
        XCTAssertEqual(PromptHistory.prompts(items), ["first", "second"])
    }

    func testPromptsDropImageLinesRepeatsAndEmptyOnes() {
        let items = [
            item(1, .user, "look\nhere\n\nAttached image: /inbox/s/\(Self.a).png\nAttached image: /inbox/s/\(Self.b).jpg"),
            item(2, .user, "look\nhere"),
            item(3, .user, "Attached image: /inbox/s/\(Self.a).png"),
            item(4, .user, "again"),
        ]
        XCTAssertEqual(PromptHistory.prompts(items), ["look\nhere", "again"])
    }

    func testPromptsKeepTheLastHundred() {
        let items = (1...130).map { item($0, .user, "p\($0)") }
        let prompts = PromptHistory.prompts(items)
        XCTAssertEqual(prompts.count, 100)
        XCTAssertEqual(prompts.first, "p31")
        XCTAssertEqual(prompts.last, "p130")
    }

    func testUpWalksBackAndDownBringsTheDraftBack() {
        let prompts = ["a", "b", "c"]
        var r = PromptHistory.step(up: true, text: "draft", caret: 5, prompts: prompts, walk: nil)
        XCTAssertEqual(r?.text, "c")
        r = PromptHistory.step(up: true, text: r!.text, caret: 1, prompts: prompts, walk: r!.walk)
        XCTAssertEqual(r?.text, "b")
        r = PromptHistory.step(up: true, text: r!.text, caret: 1, prompts: prompts, walk: r!.walk)
        XCTAssertEqual(r?.text, "a")
        // The oldest: ↑ is taken but nothing changes.
        r = PromptHistory.step(up: true, text: r!.text, caret: 1, prompts: prompts, walk: r!.walk)
        XCTAssertEqual(r?.text, "a")
        r = PromptHistory.step(up: false, text: r!.text, caret: 1, prompts: prompts, walk: r!.walk)
        XCTAssertEqual(r?.text, "b")
        r = PromptHistory.step(up: false, text: r!.text, caret: 1, prompts: prompts, walk: r!.walk)
        XCTAssertEqual(r?.text, "c")
        r = PromptHistory.step(up: false, text: r!.text, caret: 1, prompts: prompts, walk: r!.walk)
        XCTAssertEqual(r?.text, "draft")
        XCTAssertNil(r?.walk)
    }

    func testUpBelowTheFirstLineMovesTheCaret() {
        XCTAssertNil(PromptHistory.step(up: true, text: "one\ntwo", caret: 5, prompts: ["a"], walk: nil))
        XCTAssertNotNil(PromptHistory.step(up: true, text: "one\ntwo", caret: 2, prompts: ["a"], walk: nil))
        // Caret unknown: only a single-line text walks.
        XCTAssertNil(PromptHistory.step(up: true, text: "one\ntwo", caret: nil, prompts: ["a"], walk: nil))
        XCTAssertNotNil(PromptHistory.step(up: true, text: "one", caret: nil, prompts: ["a"], walk: nil))
    }

    func testDownWithoutAWalkAndAnEditedRecallAreTheFields() {
        XCTAssertNil(PromptHistory.step(up: false, text: "x", caret: 1, prompts: ["a"], walk: nil))
        let walk = PromptHistory.Walk(index: 0, draft: "")
        // The recalled prompt was edited: the walk is over, ↓ moves the caret.
        XCTAssertNil(PromptHistory.step(up: false, text: "a!", caret: 2, prompts: ["a", "b"], walk: walk))
    }

    func testNoPromptsLeavesTheKeys() {
        XCTAssertNil(PromptHistory.step(up: true, text: "", caret: 0, prompts: [], walk: nil))
    }
}
