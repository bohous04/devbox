import XCTest
@testable import DevboxApp

/// The thread's layout logic (WorkGroups.swift, ChatMarkdownParse.swift), the same rules as the dashboard's
/// workGroups.test.ts, threadTitle.test.ts and markdown.test.ts.
final class ChatLayoutTests: XCTestCase {
    private func item(_ seq: Int, _ run: String?, _ kind: ThreadItem.Kind, text: String = "", tool: String? = nil,
                      input: JSONValue? = nil, isError: Bool? = nil, status: ThreadItem.Status = .done) -> ThreadItem {
        ThreadItem(seq: seq, runId: run, itemId: "\(seq)", kind: kind, text: text, tool: tool, input: input, output: nil,
                   isError: isError, status: status, attachments: nil, ts: seq)
    }

    private func run(_ id: String, _ status: RunRow.Status, start: Int? = 1_000, end: Int? = 135_000) -> RunRow {
        RunRow(runId: id, origin: .user, status: status, harness: nil, nativeThreadId: nil, model: nil, queuedAt: nil,
               startedAt: start, endedAt: end, endedSeq: nil, usage: nil, error: nil)
    }

    private func chatRows(_ items: [ThreadItem]) -> [ChatRow] {
        items.enumerated().map { ChatRow(id: $0, item: $1, pending: nil, queued: false, critic: false) }
    }

    private func shape(_ rows: [ThreadDisplayRow]) -> [String] {
        rows.map {
            switch $0 {
            case .item(let r, let answer): return "\(r.item.seq)\(answer ? "*" : "")"
            case .work(let w): return "work[\(w.items.map { String($0.item.seq) }.joined(separator: ","))]"
            case .tools(let t): return "tools[\(t.items.map { String($0.item.seq) }.joined(separator: ","))]"
            }
        }
    }

    /// A run only partly loaded (ThreadView.tailView) folds its tools by stretch, not whole; the others still fold
    /// (workGroups.test.ts).
    func testPartlyLoadedRunDoesNotFold() {
        let items = [item(1, "a", .tool, tool: "Bash"), item(2, "a", .tool, tool: "Bash"), item(3, "a", .assistant), item(4, "b", .user),
                     item(5, "b", .tool, tool: "Bash"), item(6, "b", .assistant)]
        let rows = WorkGroups.rows(chatRows(items), runs: [run("a", .completed), run("b", .completed)], partialRun: "a")
        XCTAssertEqual(shape(rows), ["tools[1,2]", "3", "4", "work[5]", "6*"])
    }

    /// A running run folds each stretch of tool calls; its prose, requests and notices stay apart (workGroups.test.ts).
    func testRunningRunFoldsEachStretchOfTools() {
        let items = [item(1, "a", .user), item(2, "a", .tool), item(3, "a", .tool), item(4, "a", .tool), item(5, "a", .assistant),
                     item(6, "a", .tool), item(7, "a", .request), item(8, "a", .tool), item(9, nil, .notice), item(10, "a", .tool)]
        let rows = WorkGroups.rows(chatRows(items), runs: [run("a", .running, end: nil)])
        XCTAssertEqual(shape(rows), ["1", "tools[2,3,4]", "5", "tools[6]", "7", "tools[8]", "9", "tools[10]"])
        // Keyed by its first call: a call added at its end keeps the fold (and whether it is open).
        let more = WorkGroups.rows(chatRows(Array(items[0..<4]) + [item(11, "a", .tool)]), runs: [run("a", .running, end: nil)])
        XCTAssertEqual(more[1].id, rows[1].id)
        XCTAssertEqual(shape(more), ["1", "tools[2,3,4,11]"])
        XCTAssertEqual(WorkGroups.toolsLabel(1), "Used 1 tool")
        XCTAssertEqual(WorkGroups.toolsLabel(15), "Used 15 tools")
    }

    /// The call a fold is on now, in the present tense; none when nothing runs (workGroups.test.ts).
    func testRunningToolNamesTheCallInProgress() {
        let done = item(1, "a", .tool, tool: "Read", input: .object(["file_path": .string("/w/a.md")]))
        XCTAssertNil(WorkGroups.runningTool([done]))
        let bash = item(2, "a", .tool, tool: "Bash", input: .object(["command": .string("bun test\nmore")]), status: .streaming)
        XCTAssertEqual(WorkGroups.runningTool([done, bash]), ToolLabel(kind: .command, verb: "Running", target: "bun test", code: true))
        XCTAssertEqual(WorkGroups.runningTool([item(3, "a", .tool, tool: "Grep", input: .object(["pattern": .string("TODO")]), status: .streaming)])?.verb, "Searching for")
        XCTAssertEqual(WorkGroups.runningTool([item(4, "a", .tool, tool: "Edit", input: .object(["file_path": .string("/w/q.ts")]), status: .streaming)])?.verb, "Editing")
        // An MCP tool has no tense: it keeps its own name, without its raw input.
        let mcp = WorkGroups.runningTool([item(5, "a", .tool, tool: "mcp__docs__search", input: .object(["q": .string("x")]), status: .streaming)])
        XCTAssertEqual(mcp?.verb, "docs · search")
        XCTAssertEqual(mcp?.target, "")
        // Two at once (parallel calls): the later one.
        let two = [item(6, "a", .tool, tool: "Read", input: .object(["file_path": .string("/w/a.md")]), status: .streaming),
                   item(7, "a", .tool, tool: "Bash", input: .object(["command": .string("ls")]), status: .streaming)]
        XCTAssertEqual(WorkGroups.runningTool(two)?.target, "ls")
        // Every verb ToolLabel knows has a present tense.
        for tool in ["Bash", "BashOutput", "command", "execute", "Read", "read", "Edit", "MultiEdit", "NotebookEdit", "Write", "fileChange",
                     "edit", "delete", "move", "Grep", "Glob", "search", "WebFetch", "fetch", "WebSearch", "Task", "Agent", "TodoWrite", "update_plan"] {
            let past = ToolLabel(tool, .object([:])).verb
            XCTAssertNotEqual(WorkGroups.runningTool([item(8, "a", .tool, tool: tool, input: .object([:]), status: .streaming)])?.verb, past, tool)
        }
    }

    /// After older calls went in front of a tools fold (a new first call, so a new id), the fold is found again; a
    /// run that ended meanwhile is found as its fold.
    func testAnchorFindsAToolsFoldThatGrewInFront() {
        let older = ChatRow(id: -1, item: item(1, "a", .tool), pending: nil, queued: false, critic: false)
        let rows = chatRows([item(2, "a", .tool), item(3, "a", .assistant)])
        let before = WorkGroups.rows(rows, runs: [run("a", .running, end: nil)])
        let after = WorkGroups.rows([older] + rows, runs: [run("a", .running, end: nil)])
        XCTAssertNotEqual(after[0].id, before[0].id)
        XCTAssertEqual(WorkGroups.anchor(for: before[0], in: after), after[0].id)
        let ended = WorkGroups.rows([older] + rows, runs: [run("a", .completed)])
        XCTAssertEqual(WorkGroups.anchor(for: before[0], in: ended), "work:a")
    }

    private func finished(_ seq: Int, _ itemId: String, _ output: String) -> LoggedEvent {
        LoggedEvent(seq: seq, ts: seq, event: .toolFinished(runId: "r1", itemId: itemId, isError: false, output: output))
    }

    private func row(_ i: ThreadItem) -> String { "\(i.itemId ?? "-"):\(i.tool ?? ""):\(i.status.map { "\($0)" } ?? ""):\(i.output ?? "")" }

    /// threadView.test.ts: a live finish of a tool whose start is not loaded is held, then lands on that tool when its
    /// page loads (the page answered before the finish still had it running): one tool, finished.
    func testHeldFinishLandsOnItsToolWhenThePageLoads() {
        var t = ThreadSnapshot(lastSeq: 10, seenSeq: 0, runs: [], items: [item(10, "r1", .tool)], pending: [], background: [], native: nil)
        var held = ThreadView.Held()
        t = ThreadView.applyLive(t, finished(11, "t1", "ok"), more: true, held: &held)
        XCTAssertEqual(t.lastSeq, 11)
        XCTAssertEqual(t.items.map(\.seq), [10])
        var running = item(4, "r1", .tool, tool: "Bash")
        running.itemId = "t1"
        running.status = .streaming
        t = ThreadView.prependOlder(t, [running, item(10, "r1", .tool)], pageSeq: 10, held: held, more: true)
        XCTAssertEqual(t.items.map(row), ["t1:Bash:done:ok", "10::done:"])
        XCTAssertEqual(ThreadView.prependOlder(t, [], pageSeq: 10, held: held, more: false), t, "applying it again changes nothing")
        var whole = ThreadView.Held()
        XCTAssertEqual(ThreadView.applyLive(ThreadSnapshot(lastSeq: 1, seenSeq: 0, runs: [], items: [], pending: [], background: [], native: nil),
                                            finished(2, "t9", "x"), more: false, held: &whole).items.first?.tool, "(unknown)")
    }

    /// threadView.test.ts: a replayed item from before the window is held, not appended; the page brings it once.
    func testReplayedItemFromBeforeTheWindowIsHeld() {
        let t = ThreadSnapshot(lastSeq: 10, seenSeq: 0, runs: [], items: [item(10, "r1", .tool)], pending: [], background: [], native: nil)
        var t1 = item(4, "r1", .tool, tool: "Bash")
        t1.itemId = "t1"
        t1.output = "ok"
        var held = ThreadView.Held()
        let merged = ThreadView.mergeLive(t, ThreadSnapshotFrame(afterSeq: 10, snapshot: ThreadSnapshot(lastSeq: 12, seenSeq: 0, runs: [],
            items: [t1, item(12, "r1", .assistant)], pending: [], background: [], native: nil)), more: true, held: &held)
        XCTAssertEqual(merged.items.map(\.seq), [10, 12])
        var stale = t1
        stale.output = nil
        stale.status = .streaming
        let n = ThreadView.prependOlder(merged, [stale], pageSeq: 10, held: held, more: false)
        XCTAssertEqual(n.items.map(row), ["t1:Bash:done:ok", "10::done:", "12::done:"])
    }

    /// threadView.test.ts: a held replayed item yields to the page's copy when the page is newer; a run that ended
    /// finishes its streaming items.
    func testNewestStateWinsBetweenAHeldItemAndThePage() {
        var r1 = run("r1", .completed)
        r1.endedSeq = 15
        let t = ThreadSnapshot(lastSeq: 16, seenSeq: 0, runs: [r1], items: [item(10, "r2", .user)], pending: [], background: [], native: nil)
        var streaming = item(4, "r1", .assistant, text: "half")
        streaming.itemId = "a1"
        streaming.status = .streaming
        var held = ThreadView.Held()
        let merged = ThreadView.mergeLive(t, ThreadSnapshotFrame(afterSeq: 11, snapshot: ThreadSnapshot(lastSeq: 12, seenSeq: 0, runs: [],
            items: [streaming], pending: [], background: [], native: nil)), more: true, held: &held)
        var done = streaming
        done.text = "whole"
        done.status = .done
        // Answered at seq 16, after the run ended: the page's copy wins.
        XCTAssertEqual(ThreadView.prependOlder(merged, [done], pageSeq: 16, held: held, more: true).items.first, done)
        // Answered at 11, before the replay: the held copy is newer and wins; its run ended since, so it is done.
        var stale = streaming
        stale.text = ""
        var expected = streaming
        expected.status = .done
        XCTAssertEqual(ThreadView.prependOlder(merged, [stale], pageSeq: 11, held: held, more: true).items.first, expected)
    }

    /// threadView.test.ts: a finish whose start never comes (trimmed log) shows as an unknown tool once nothing older
    /// is left; and a page never doubles an item already loaded.
    func testNeverStartedFinishAndNoDoubles() {
        var held = ThreadView.Held()
        let t = ThreadView.applyLive(ThreadSnapshot(lastSeq: 10, seenSeq: 0, runs: [], items: [item(10, "r1", .tool)], pending: [], background: [], native: nil),
                                     finished(11, "gone", "x"), more: true, held: &held)
        XCTAssertFalse(ThreadView.prependOlder(t, [item(2, "r1", .user)], pageSeq: 10, held: held, more: true).items.contains { $0.tool == "(unknown)" })
        XCTAssertEqual(ThreadView.prependOlder(t, [item(2, "r1", .user)], pageSeq: 10, held: held, more: false).items.map { $0.tool ?? "\($0.kind)" },
                       ["user", "tool", "(unknown)"])
        var live = item(9, "r1", .tool)
        live.itemId = "t1"
        live.output = "new"
        var stale = live
        stale.output = nil
        let loaded = ThreadSnapshot(lastSeq: 12, seenSeq: 0, runs: [], items: [live, item(12, "r1", .assistant)], pending: [], background: [], native: nil)
        XCTAssertEqual(ThreadView.prependOlder(loaded, [item(3, "r1", .user), stale], pageSeq: 12, more: false).items.map(row), ["3::done:", "t1::done:new", "12::done:"])
    }

    /// threadView.test.ts "tailView": a cut thread starts at its first whole run; a run that fills the page stays.
    func testTailViewStartsAtTheFirstWholeRun() {
        let done = [run("r1", .completed), run("r2", .completed)]
        let rows = chatRows([item(1, "r1", .tool), item(2, nil, .notice), item(3, "r1", .assistant), item(4, "r2", .user), item(5, "r2", .tool)])
        XCTAssertEqual(ThreadView.tailView(rows, hasOlder: true, runs: done, pending: []).rows.map(\.item.seq), [4, 5])
        XCTAssertNil(ThreadView.tailView(rows, hasOlder: true, runs: done, pending: []).partialRun)
        XCTAssertEqual(ThreadView.tailView(rows, hasOlder: false, runs: done, pending: []).rows.map(\.item.seq), [1, 2, 3, 4, 5])
        let one = chatRows([item(1, "r1", .tool), item(2, "r1", .tool)])
        XCTAssertEqual(ThreadView.tailView(one, hasOlder: true, runs: done, pending: []).rows.map(\.item.seq), [1, 2])
        XCTAssertEqual(ThreadView.tailView(one, hasOlder: true, runs: done, pending: []).partialRun, "r1")
        XCTAssertNil(ThreadView.tailView(chatRows([item(1, nil, .notice)]), hasOlder: true, runs: done, pending: []).partialRun)
        // Its prompt loaded: the oldest run is whole and stays.
        let whole = chatRows([item(1, "r1", .user), item(2, "r1", .tool), item(3, "r2", .user)])
        XCTAssertEqual(ThreadView.tailView(whole, hasOlder: true, runs: done, pending: []).rows.map(\.item.seq), [1, 2, 3])
    }

    /// threadView.test.ts: a running run, or one with an open request, is never left out, even when a prompt queued
    /// while it ran (devd inserts it at queue time) follows; an ended one goes with all its items.
    func testTailViewNeverDropsARunThatStillRunsOrWaits() {
        let rows = chatRows([item(1, "r1", .tool), item(2, "r1", .request), item(3, "r2", .user), item(4, "r1", .tool)])
        let running = ThreadView.tailView(rows, hasOlder: true, runs: [run("r1", .running, end: nil), run("r2", .queued, end: nil)], pending: [])
        XCTAssertEqual(running.rows.map(\.item.seq), [1, 2, 3, 4])
        XCTAssertEqual(running.partialRun, "r1")
        let open = PendingRequest(requestId: "2", runId: "r1", kind: .question, prompt: "ok?", options: nil, multiSelect: nil, openedAt: 2)
        XCTAssertEqual(ThreadView.tailView(rows, hasOlder: true, runs: [run("r1", .completed), run("r2", .completed)], pending: [open]).rows.count, 4)
        XCTAssertEqual(ThreadView.tailView(rows, hasOlder: true, runs: [run("r1", .completed), run("r2", .running, end: nil)], pending: []).rows.map(\.item.seq), [3])
    }

    /// threadView.test.ts: two notices without an item id at one seq stay apart (by their text).
    func testPrependOlderKeepsTwoNoticesAtOneSeq() {
        var restarted = item(5, nil, .notice, text: "Agent bridge restarted (v2)")
        restarted.itemId = nil
        var own = item(5, nil, .notice, text: "Resumed the conversation")
        own.itemId = nil
        let t = ThreadSnapshot(lastSeq: 9, seenSeq: 0, runs: [], items: [own, item(6, "r2", .user, text: "t6")], pending: [], background: [], native: nil)
        XCTAssertEqual(ThreadView.prependOlder(t, [item(4, "r1", .user, text: "t4"), restarted, own], pageSeq: 9, more: false).items.map(\.text),
                       ["t4", "Agent bridge restarted (v2)", "Resumed the conversation", "t6"])
    }

    /// After a page back, the screen scrolls to the row that was first: the same row, else the fold its run became.
    func testScrollAnchorSurvivesARunFolding() {
        let before = WorkGroups.rows(chatRows([item(1, "r1", .tool), item(2, "r1", .assistant)]), runs: [run("r1", .completed)], partialRun: "r1")
        let first = try! XCTUnwrap(before.first)
        let after = WorkGroups.rows([ChatRow(id: -1, item: item(0, "r1", .user), pending: nil, queued: false, critic: false)]
                                    + chatRows([item(1, "r1", .tool), item(2, "r1", .assistant)]), runs: [run("r1", .completed)])
        XCTAssertEqual(WorkGroups.anchor(for: first, in: after), "work:r1")
        XCTAssertEqual(WorkGroups.anchor(for: first, in: before), first.id)
    }

    /// threadView.test.ts "prependOlder": the page goes in front, the boundary items already here are dropped.
    func testPrependOlderDropsTheBoundaryItemsAlreadyHere() {
        var notice = item(5, nil, .notice)
        notice.itemId = "notice:1"
        var t = ThreadSnapshot(lastSeq: 9, seenSeq: 0, runs: [], items: [notice, item(6, "r2", .user)], pending: [], background: [], native: nil)
        t.topic = "Fix it"
        XCTAssertEqual(ThreadView.olderBeforeSeq(t), 6)
        XCTAssertNil(ThreadView.olderBeforeSeq(.empty))
        let n = ThreadView.prependOlder(t, [item(3, "r1", .user), item(5, "r1", .tool), notice], pageSeq: 9, more: true)
        XCTAssertEqual(n.items.map { "\($0.seq):\($0.itemId ?? "-")" }, ["3:3", "5:5", "5:notice:1", "6:6"])
        XCTAssertEqual(n.lastSeq, 9)
        XCTAssertEqual(n.topic, "Fix it")
        XCTAssertFalse(ThreadView.hasOlder(t))
        XCTAssertTrue(ThreadView.hasOlder(ThreadSnapshot(lastSeq: 0, seenSeq: 0, runs: [], items: (1...ThreadView.pageSize).map { item($0, "r", .tool) },
                                                         pending: [], background: [], native: nil)))
        // Stream frames carry no topic: a merge keeps the one the GET named.
        let merged = ThreadView.mergeSnapshot(t, ThreadSnapshotFrame(afterSeq: 9, snapshot: .empty))
        XCTAssertEqual(merged.topic, "Fix it")
    }

    func testFinishedRunFoldsItsToolsAndProseAboveTheAnswer() {
        let items = [
            item(1, "a", .user), item(2, "a", .assistant), item(3, "a", .tool, tool: "Bash"),
            item(4, nil, .notice), item(5, "a", .tool, tool: "Bash"), item(6, "a", .assistant),
        ]
        let rows = WorkGroups.rows(chatRows(items), runs: [run("a", .completed)])
        XCTAssertEqual(shape(rows), ["1", "work[2,3,5]", "4", "6*"])
        guard case .work(let w) = rows[1] else { return XCTFail() }
        XCTAssertEqual(WorkGroups.label(w), "Worked for 2m 14s")
    }

    func testRunningRunAndRunWithoutToolsStayExpanded() {
        let items = [item(1, "a", .user), item(2, "a", .assistant), item(3, "b", .user), item(4, "b", .tool, tool: "Bash"), item(5, "b", .assistant)]
        let rows = WorkGroups.rows(chatRows(items), runs: [run("a", .completed), run("b", .running, end: nil)])
        XCTAssertEqual(shape(rows), ["1", "2*", "3", "tools[4]", "5"])
    }

    /// A prompt opens a turn (more room above it) unless it is the first row or follows a notice.
    func testTurnStarts() {
        let items = [item(1, "a", .user), item(2, "a", .assistant), item(3, "b", .user), item(4, nil, .notice), item(5, "c", .user)]
        let rows = WorkGroups.rows(chatRows(items), runs: [run("a", .completed), run("b", .completed), run("c", .completed)])
        XCTAssertEqual(WorkGroups.turnStarts(rows), [ThreadDisplayRow.itemId(2)])
    }

    func testLabelsAndSummary() {
        XCTAssertEqual(WorkGroups.shortDuration(45_000), "45s")
        XCTAssertEqual(WorkGroups.shortDuration(3_900_000), "1h 5m")
        XCTAssertEqual(WorkGroups.label(WorkRow(runId: "a", status: .interrupted, durationMs: 5_000, items: [])), "Stopped after 5s")
        XCTAssertEqual(WorkGroups.label(WorkRow(runId: "a", status: .failed, durationMs: nil, items: [])), "Failed")
        let tools = [
            item(1, "a", .tool, tool: "Bash", input: .object(["command": .string("bun test")])),
            item(2, "a", .tool, tool: "Bash", isError: true), item(3, "a", .tool, tool: "Edit"), item(4, "a", .tool, tool: "mcp__docs__search"),
        ]
        XCTAssertEqual(WorkGroups.summary(tools), "2 commands · 1 edit · 1 other tool")
        XCTAssertEqual(WorkGroups.failures(tools), 1)
    }

    func testToolLabels() {
        XCTAssertEqual(ToolLabel("Bash", .object(["command": .string("bun test\nmore")])), ToolLabel(kind: .command, verb: "Ran", target: "bun test", code: true))
        XCTAssertEqual(ToolLabel("Read", .object(["file_path": .string("src/sync/queue.ts")])).target, "queue.ts")
        XCTAssertEqual(ToolLabel("command", .string("ls -la")).target, "ls -la")
        XCTAssertEqual(ToolLabel("fileChange", .array([.object(["path": .string("a/b.ts")]), .object(["path": .string("c.ts")])])).target, "2 files")
        XCTAssertEqual(ToolLabel("mcp__docs__search", .object(["q": .string("x")])).verb, "docs · search")
        // Codex's plan updates, as the bridge reports them.
        XCTAssertEqual(ToolLabel("update_plan", .object(["plan": .array([])])), ToolLabel(kind: .other, verb: "Updated the plan", target: "", code: false))
    }

    /// shared/fixtures/thread-titles.json: the cases devd's inbox `topic` (shared/threadTitle.ts) runs too.
    func testThreadTitle() throws {
        struct Case: Decodable { let message: String; let title: String? }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "thread-titles", withExtension: "json"))
        for c in try JSONDecoder().decode([Case].self, from: Data(contentsOf: url)) {
            XCTAssertEqual(ThreadTitle.from(c.message), c.title, c.message)
        }
    }

    func testMarkdownBlocks() {
        let md = "Did it.\n\n- **Order:** oldest first\n- **Empty:** nothing\n  wrapped\n\n| Check | Result |\n| --- | --- |\n| `a \\| b` | ✅ ok |\n| c | ❌ no |\n\n```\nlet x = 1\n```\n## Next\n1. one\n2. two"
        XCTAssertEqual(ChatMarkdownParse.blocks(md), [
            .paragraph("Did it."),
            .bullets(["**Order:** oldest first", "**Empty:** nothing wrapped"]),
            .table(header: ["Check", "Result"], rows: [["`a | b`", "✅ ok"], ["c", "❌ no"]]),
            .code("let x = 1"),
            .heading(level: 2, "Next"),
            .numbered(start: 1, ["one", "two"]),
        ])
    }

    func testBareLinksAndStatusIcons() {
        XCTAssertEqual(ChatMarkdownParse.linkBareURLs("See https://example.com/docs/sync. Or `https://x.y/z` or [d](https://e.f)"),
                       "See [https://example.com/docs/sync](https://example.com/docs/sync). Or `https://x.y/z` or [d](https://e.f)")
        XCTAssertEqual(ChatMarkdownParse.statusParts("✅ 6 pass, ❌ 1"), [.status(.pass), .text(" 6 pass, "), .status(.fail), .text(" 1")])
        XCTAssertEqual(ChatMarkdownParse.statusParts("⚠️ slow"), [.status(.warn), .text(" slow")])
    }
}

extension ChatLayoutTests {
    func testModelLabel() {
        XCTAssertEqual(ChatSwitch.modelLabel("claude-opus-5-5"), "Opus 5.5")
        // The iPhone's one-row chip: the family alone; an unknown id stays whole (the chip cuts it).
        XCTAssertEqual(ChatSwitch.shortModelLabel("claude-opus-5-5-high"), "Opus")
        XCTAssertEqual(ChatSwitch.shortModelLabel("gpt-6.1-sol"), "GPT-6.1")
        XCTAssertEqual(ChatSwitch.shortModelLabel("mistral-medium-latest"), "Mistral")
        XCTAssertEqual(ChatSwitch.shortModelLabel("my custom model"), "my custom model")
        XCTAssertEqual(ChatSwitch.modelLabel("claude-opus-5-5-high"), "Opus 5.5 High")
        XCTAssertEqual(ChatSwitch.modelLabel("claude-sonnet-4-20250514"), "Sonnet 4")
        XCTAssertEqual(ChatSwitch.modelLabel("gpt-6.1-sol"), "GPT-6.1 Sol")
        XCTAssertEqual(ChatSwitch.modelLabel("mistral-medium-latest"), "Mistral Medium 3.5")
        XCTAssertEqual(ChatSwitch.modelLabel("llama-x"), "llama-x")
    }
}
