import XCTest
@testable import DevboxApp

/// The inbox: grouping and ordering (dashboard/src/inboxView.ts `groupInbox`), live upserts, the snooze menu's
/// times, row actions and the stream fallback.
@MainActor
final class InboxStoreTests: XCTestCase {
    private func item(_ id: String, _ section: String, since: Int, reason: String? = nil, until: Int? = nil, runtime: String = "chat") throws -> InboxItem {
        var attention: [String: Any] = ["section": section, "since": since, "reason": reason.map { $0 as Any } ?? NSNull()]
        if let until { attention["until"] = until }
        let json: [String: Any] = ["sessionId": id, "runtime": runtime, "title": "t-\(id)", "project": "p", "repo": "r", "agent": "claude",
                                   "attention": attention, "lastText": NSNull()]
        return try JSONDecoder().decode(InboxItem.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testSearchMatchesEveryWordInTitleProjectRepoBranchOrMessageIgnoringCaseAndAccents() throws {
        let json: [String: Any] = ["sessionId": "dev-acme-web", "runtime": "chat", "title": "Café menu redesign", "project": "acme",
                                   "repo": "web", "agent": "claude", "attention": ["section": "idle", "since": 0], "lastText": "Tests pass",
                                   "branch": "menu-redesign", "topic": "Fix the login redirect"]
        let i = try JSONDecoder().decode(InboxItem.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertTrue(InboxView.matches(i, ""))
        XCTAssertTrue(InboxView.matches(i, "cafe ACME"))
        XCTAssertTrue(InboxView.matches(i, "tests web"))
        XCTAssertTrue(InboxView.matches(i, "menu-redesign"))
        // The topic is what the row may be titled by.
        XCTAssertTrue(InboxView.matches(i, "login redirect"))
        XCTAssertFalse(InboxView.matches(i, "cafe billing"))
    }

    func testDecodesShelvesReasonsAndUntil() throws {
        let json = #"""
        {"items":[
          {"sessionId":"a","runtime":"chat","title":"A","project":"p","repo":"r","agent":"codex","attention":{"section":"snoozed","reason":"completed","since":5,"until":99},"lastText":"hi"},
          {"sessionId":"b","runtime":"tmux","title":"B","project":"p","repo":"r","agent":"claude","attention":{"section":"settled","reason":null,"since":0},"lastText":null},
          {"sessionId":"c","runtime":"chat","title":"C","project":"p","repo":"r","agent":"claude","attention":{"section":"needs_you","reason":"ci-failed","since":1},"lastText":null},
          {"sessionId":"d","runtime":"chat","title":"D","project":"p","repo":"r","agent":"claude","attention":{"section":"working","reason":"pr-checks","since":1},"lastText":null}
        ]}
        """#
        let list = try JSONDecoder().decode(InboxList.self, from: Data(json.utf8))
        XCTAssertEqual(list.items.map(\.attention.section), [.snoozed, .settled, .needsYou, .working])
        XCTAssertEqual(list.items[0].attention.until, 99)
        XCTAssertEqual(list.items.map(\.attention.reason), [.completed, nil, .ciFailed, .prChecks])
    }

    /// A section this app does not know yet (a later devd) shows with the idle sessions rather than nowhere.
    func testUnknownSectionGroupsWithIdle() throws {
        let g = InboxView.group([try item("i1", "idle", since: 1), try item("u1", "parked", since: 2)])
        XCTAssertEqual(g.idle.map(\.sessionId), ["u1", "i1"])
    }

    func testGroupingNeedsYouOldestFirstTheRestNewestFirst() throws {
        let items = [
            try item("n1", "needs_you", since: 30), try item("n2", "needs_you", since: 10),
            try item("w1", "working", since: 1), try item("w2", "working", since: 2),
            try item("i1", "idle", since: 5), try item("s1", "snoozed", since: 1, until: 9), try item("s2", "snoozed", since: 7),
            try item("x1", "settled", since: 3), try item("x2", "settled", since: 4),
        ]
        let g = InboxView.group(items)
        XCTAssertEqual(g.needsYou.map(\.sessionId), ["n2", "n1"])
        XCTAssertEqual(g.working.map(\.sessionId), ["w2", "w1"])
        XCTAssertEqual(g.idle.map(\.sessionId), ["i1"])
        XCTAssertEqual(g.snoozed.map(\.sessionId), ["s2", "s1"])
        XCTAssertEqual(g.settled.map(\.sessionId), ["x2", "x1"])
    }

    func testUpsertReplacesAddsAndRemoves() throws {
        let a = try item("a", "idle", since: 1)
        let b = try item("b", "idle", since: 2)
        let a2 = try item("a", "needs_you", since: 3)
        var items = InboxView.upsert([a, b], .item(a2))
        XCTAssertEqual(items, [a2, b])
        items = InboxView.upsert(items, .item(try item("c", "working", since: 4)))
        XCTAssertEqual(items.map(\.sessionId), ["a", "b", "c"])
        items = InboxView.upsert(items, .removed(sessionId: "b"))
        XCTAssertEqual(items.map(\.sessionId), ["a", "c"])
    }

    func testRemovalFrameDecodes() throws {
        let c = try JSONDecoder().decode(InboxChange.self, from: Data(#"{"sessionId":"x","removed":true}"#.utf8))
        XCTAssertEqual(c, .removed(sessionId: "x"))
    }

    private func date(_ h: Int, _ m: Int) -> Date {
        var c = DateComponents()
        c.year = 2026; c.month = 11; c.day = 19; c.hour = h; c.minute = m
        return Calendar.current.date(from: c)!
    }

    func testSnoozeTimesBeforeNineIsTodayAtNine() {
        let now = date(7, 30)
        let t = InboxView.snoozeTimes(now: now)
        XCTAssertEqual(t.hour, Int(now.timeIntervalSince1970 * 1000) + 3_600_000)
        XCTAssertEqual(t.morningLabel, "9:00")
        XCTAssertEqual(t.morningAt, Int(date(9, 0).timeIntervalSince1970 * 1000))
    }

    func testSnoozeTimesFromNineIsTomorrowAtNine() {
        let t = InboxView.snoozeTimes(now: date(9, 0))
        XCTAssertEqual(t.morningLabel, "Tomorrow 9:00")
        XCTAssertEqual(t.morningAt, Int(date(9, 0).addingTimeInterval(86_400).timeIntervalSince1970 * 1000))
    }

    func testShelfBlockAndReasonLabels() throws {
        XCTAssertEqual(InboxView.shelfBlock(try item("a", "needs_you", since: 1, reason: "request")), "Answer the open request first")
        XCTAssertNil(InboxView.shelfBlock(try item("a", "needs_you", since: 1, reason: "failed")))
        XCTAssertEqual(InboxView.reasonLabel(.ciFailed), "CI failed")
        XCTAssertEqual(InboxView.reasonLabel(.rateLimited), "rate limit reached — wait or switch model")
        XCTAssertEqual(InboxView.reasonLabel(.prChecks), "waiting for CI checks")
        XCTAssertEqual(InboxView.reasonLabel(nil), "")
    }

    // MARK: - Store over devd

    private func client() -> DevdClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        return DevdClient(endpoints: DevdEndpoints(cfBase: nil, cfId: nil, cfSecret: nil, tailnetBase: URL(string: "http://devd.test")!),
                          session: URLSession(configuration: config))
    }

    private func itemJSON(_ id: String, _ section: String) -> String {
        #"{"sessionId":"\#(id)","runtime":"chat","title":"T","project":"p","repo":"r","agent":"claude","attention":{"section":"\#(section)","reason":null,"since":1},"lastText":null}"#
    }

    override func setUp() {
        super.setUp()
        MockURLProtocol.capturedRequests = []
        MockURLProtocol.handler = nil
    }

    func testStreamOpenLoadsTheListThenInboxFramesUpdateIt() async throws {
        MockURLProtocol.handler = { _ in .init(statusCode: 200, data: Data(#"{"items":[\#(self.itemJSON("a", "idle"))]}"#.utf8)) }
        var feed: AsyncThrowingStream<String, Error>.Continuation?
        let store = InboxStore(client: client(), connect: { path, _ in
            XCTAssertEqual(path, "/api/stream")
            return AsyncThrowingStream { feed = $0 }
        })
        store.start()
        try await waitUntil { store.items?.count == 1 }
        for l in ["event: inbox", "data: \(itemJSON("b", "needs_you"))", ""] { feed?.yield(l) }
        try await waitUntil { store.items?.count == 2 }
        XCTAssertEqual(store.items?.last?.attention.section, .needsYou)
        for l in ["event: inbox", "data: {broken", ""] { feed?.yield(l) }
        try await waitUntil { store.badFrame != nil }
        store.stop()
    }

    /// A frame that arrives while the list is being fetched must survive the fetched (older) list.
    func testFrameDuringReloadIsKeptOverTheFetchedList() async throws {
        let gate = DispatchSemaphore(value: 0)
        MockURLProtocol.handler = { _ in
            _ = gate.wait(timeout: .now() + 3)
            return .init(statusCode: 200, data: Data(#"{"items":[\#(self.itemJSON("a", "idle"))]}"#.utf8))
        }
        var feed: AsyncThrowingStream<String, Error>.Continuation?
        let store = InboxStore(client: client(), connect: { _, _ in AsyncThrowingStream { feed = $0 } })
        store.items = [try item("a", "idle", since: 1)]
        store.start()
        try await waitUntil { feed != nil && !MockURLProtocol.capturedRequests.isEmpty }
        for l in ["event: inbox", "data: \(itemJSON("a", "needs_you"))", ""] { feed?.yield(l) }
        try await waitUntil { store.items?.first?.attention.section == .needsYou }
        gate.signal()
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(store.items?.first?.attention.section, .needsYou)
        store.stop()
    }

    func testStreamDropPausesAndPolls() async throws {
        MockURLProtocol.handler = { _ in .init(statusCode: 200, data: Data(#"{"items":[]}"#.utf8)) }
        let store = InboxStore(client: client(), connect: { _, _ in throw URLError(.networkConnectionLost) }, pollInterval: .milliseconds(20))
        store.start()
        try await waitUntil { store.paused && MockURLProtocol.capturedRequests.count >= 2 }
        XCTAssertEqual(store.items, [])
        store.stop()
    }

    func testRowActionsHitDevdAndUpsertTheAnswer() async throws {
        MockURLProtocol.handler = { req in
            if req.url?.path == "/api/sessions/a/snooze-reset" { return .init(statusCode: 200, data: Data(#"{"reason":"no active usage limit"}"#.utf8)) }
            if req.url?.path == "/api/sessions/a/settle" { return .init(statusCode: 409, data: Data(#"{"error":"request-open","message":"Answer the open request first: a session waiting for you cannot be settled or snoozed"}"#.utf8)) }
            return .init(statusCode: 200, data: Data(self.itemJSON("a", "snoozed").utf8))
        }
        let store = InboxStore(client: client(), connect: { _, _ in AsyncThrowingStream { _ in } })
        store.items = [try item("a", "idle", since: 1)]
        try await store.snooze("a", until: 123)
        XCTAssertEqual(store.items?.first?.attention.section, .snoozed)
        let reset = try await store.snoozeReset("a")
        XCTAssertEqual(reset, .reason("no active usage limit"))
        do {
            try await store.settle("a")
            XCTFail("expected 409")
        } catch {
            XCTAssertEqual(chatErrorText(error), "Answer the open request first: a session waiting for you cannot be settled or snoozed")
        }
        try await store.snoozeUntilReset("a")
        try await store.unsettle("a")
        let paths = MockURLProtocol.capturedRequests.map { "\($0.httpMethod!) \($0.url!.path)" }
        XCTAssertEqual(paths, ["POST /api/sessions/a/snooze", "GET /api/sessions/a/snooze-reset", "POST /api/sessions/a/settle",
                               "POST /api/sessions/a/snooze", "POST /api/sessions/a/unsettle"])
    }
}


/// Ended sessions' transcripts on the Settled shelf (dashboard/src/endedView.ts).
@MainActor
final class EndedSessionTests: XCTestCase {
    private func endedJSON(_ id: String, endedAt: Int, title: String = "acme/app", topic: String? = nil, mode: String = "handoff") -> String {
        let t = topic.map { "\"\($0)\"" } ?? "null"
        return #"{"id":"\#(id)","sessionId":"dev-acme-app","runtime":"chat","title":"\#(title)","folder":"acme","project":"acme","repo":"app","agent":"claude","branch":"feat/x","topic":\#(t),"lastText":null,"endedAt":\#(endedAt),"continueMode":"\#(mode)"}"#
    }

    private func ended(_ id: String, endedAt: Int, title: String = "acme/app", topic: String? = nil, mode: String = "handoff") throws -> EndedSession {
        try JSONDecoder().decode(EndedSession.self, from: Data(endedJSON(id, endedAt: endedAt, title: title, topic: topic, mode: mode).utf8))
    }

    private func settled(_ id: String, since: Int) throws -> InboxItem {
        let json = #"{"sessionId":"\#(id)","runtime":"chat","title":"T","project":"p","repo":"r","agent":"claude","attention":{"section":"settled","reason":null,"since":\#(since)},"lastText":null}"#
        return try JSONDecoder().decode(InboxItem.self, from: Data(json.utf8))
    }

    func testFramesDecodeAndUpsert() throws {
        let a = try ended("a", endedAt: 1)
        let change = try JSONDecoder().decode(EndedChange.self, from: Data(endedJSON("b", endedAt: 2).utf8))
        var list = InboxView.upsertEnded([a], change)
        XCTAssertEqual(list.map(\.id), ["a", "b"])
        list = InboxView.upsertEnded(list, try JSONDecoder().decode(EndedChange.self, from: Data(#"{"id":"a","removed":true}"#.utf8)))
        XCTAssertEqual(list.map(\.id), ["b"])
    }

    func testSettledShelfMixesTranscriptsNewestFirstAndCountsThem() throws {
        let g = InboxView.group([try settled("s-old", since: 1), try settled("s-new", since: 30)])
        let shelf = try XCTUnwrap(InboxView.shelves(g, ended: [try ended("e-mid", endedAt: 20), try ended("e-new", endedAt: 40)]).last)
        XCTAssertEqual(shelf.label, "Settled")
        XCTAssertEqual(shelf.count, 4)
        XCTAssertEqual(shelf.rows.map(\.id), ["ended:e-new", "s-new", "ended:e-mid", "s-old"])
        // Transcripts alone still make a Settled shelf.
        XCTAssertEqual(InboxView.shelves(InboxView.group([]), ended: [try ended("e", endedAt: 1)]).map(\.label), ["Settled"])
    }

    func testRowWordsAndTheButtonLabel() throws {
        XCTAssertEqual(InboxView.endedTitle(try ended("e", endedAt: 1, title: "Login fix")), "Login fix")
        XCTAssertEqual(InboxView.endedTitle(try ended("e", endedAt: 1, topic: "Fix the login form")), "Fix the login form")
        XCTAssertEqual(InboxView.endedSecondLine(try ended("e", endedAt: 1)), "app  ·  feat/x")
        XCTAssertEqual(InboxView.continueLabel(.resume), "Continue in a new session (resume)")
        XCTAssertEqual(InboxView.continueLabel(.handoff), "Start a new session with this chat (handoff)")
        XCTAssertEqual(InboxView.endedId(fromTag: InboxView.endedTag("dev-a-1")), "dev-a-1")
        XCTAssertNil(InboxView.endedId(fromTag: "dev-a"))
        XCTAssertEqual(ImagePrep.endedAttachmentPath(endedId: "dev-a-1", path: "/inbox/dev-a/0b4e.png"), "/api/ended/dev-a-1/attachments/0b4e.png")
    }

    private func client() -> DevdClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        return DevdClient(endpoints: DevdEndpoints(cfBase: nil, cfId: nil, cfSecret: nil, tailnetBase: URL(string: "http://devd.test")!),
                          session: URLSession(configuration: config))
    }

    override func setUp() {
        super.setUp()
        MockURLProtocol.capturedRequests = []
        MockURLProtocol.handler = nil
    }

    func testTranscriptStateDecodesTolerantlyAndDecidesTheNoteAndTheButton() throws {
        XCTAssertEqual(try ended("e", endedAt: 1).transcript, .complete) // a devd that predates the field
        let decode = { (state: String, mode: String) throws -> EndedSession in
            let json = self.endedJSON("e", endedAt: 1, mode: mode).replacingOccurrences(of: "}", with: #","transcript":"\#(state)"}"#)
            return try JSONDecoder().decode(EndedSession.self, from: Data(json.utf8))
        }
        XCTAssertEqual(try decode("truncated", "handoff").transcript, .truncated)
        XCTAssertEqual(try decode("sideways", "handoff").transcript, .unknown)
        XCTAssertNil(InboxView.transcriptNote(.complete))
        XCTAssertEqual(InboxView.transcriptNote(.missing), "This session ended without a transcript.")
        XCTAssertFalse(InboxView.canContinue(try decode("missing", "handoff")))
        XCTAssertTrue(InboxView.canContinue(try decode("missing", "resume")))
        XCTAssertEqual(InboxView.continueLabel(try decode("complete", "fork").continueMode), "Start a new session")
        XCTAssertEqual(InboxView.openRequestLabel(inTranscript: true), "No answer, session ended")
        XCTAssertEqual(InboxView.openRequestLabel(inTranscript: false), "waiting for an answer")
    }

    func testAnEndedRowsTailNamesTheAgentWhileMixedAndSaysTmux() throws {
        let tmux = try JSONDecoder().decode(EndedSession.self, from: Data(endedJSON("e", endedAt: 1).replacingOccurrences(of: #""runtime":"chat""#, with: #""runtime":"tmux""#).utf8))
        XCTAssertEqual(InboxView.endedMetaTail(try ended("e", endedAt: 1), showAgent: false), [])
        XCTAssertEqual(InboxView.endedMetaTail(tmux, showAgent: true), [AgentProfiles.profile(for: AgentName(rawValue: "claude")).short, "tmux"])
        XCTAssertTrue(InboxView.endedSpoken(tmux, now: 1, showAgent: false).hasSuffix("acme/app, tmux"))
    }

    func testAShelfWithOnlyAnErrorShowsAndTranscriptRowsCarrySelectionIds() throws {
        let shelves = InboxView.shelves(InboxView.group([]), ended: [], endedError: "offline")
        XCTAssertEqual(shelves.map(\.label), ["Settled"])
        XCTAssertEqual(shelves[0].note, "Ended sessions could not be loaded: offline")
        XCTAssertEqual(InboxView.shelves(InboxView.group([]), ended: [try ended("e", endedAt: 1)])[0].rows.map(\.id), ["ended:e"])
    }

    func testContinueInOffersTheOtherAgentsWithTheRuntimesBlocks() throws {
        let edit = { (pairs: [(String, String)]) throws -> EndedSession in
            let json = pairs.reduce(self.endedJSON("e", endedAt: 1)) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
            return try JSONDecoder().decode(EndedSession.self, from: Data(json.utf8))
        }
        let chat = InboxView.continueAgentOptions(try ended("e", endedAt: 1))
        XCTAssertEqual(chat.map(\.value), ["claude-gemini", "claude-openrouter", "codex", "grok", "antigravity", "vibe"])
        XCTAssertEqual(chat.filter { $0.disabled != nil }.map { [$0.value, $0.disabled!] }, [["antigravity", "Antigravity is not available in chat sessions yet"]])
        XCTAssertEqual(chat.first { $0.value == "codex" }, ChatSwitch.Option(value: "codex", label: "Codex", current: false))
        let tmux = InboxView.continueAgentOptions(try edit([(#""runtime":"chat""#, #""runtime":"tmux""#), (#""agent":"claude""#, #""agent":"codex""#)]))
        XCTAssertEqual(tmux.map(\.value), ["claude", "claude-gemini", "claude-openrouter", "grok", "antigravity", "vibe"])
        XCTAssertEqual(tmux.filter { $0.disabled != nil }.map { [$0.value, $0.disabled!] }, [["vibe", "Mistral Vibe runs only in chat sessions"]])
        // Another agent always gets the handoff, which needs the transcript.
        XCTAssertEqual(InboxView.continueAgentOptions(try edit([(#""continueMode":"handoff""#, #""continueMode":"resume","transcript":"missing""#)])), [])
    }

    func testContinueInAnotherAgentSendsItsNameAndThePlainOneNoBody() async throws {
        MockURLProtocol.handler = { req in
            // The plain continue from an older devd: no `agent` in the answer, which is fine when none was asked for.
            let agent = req.url?.path == "/api/ended/e1/continue" ? #","agent":"codex""# : ""
            return .init(statusCode: 201, data: Data(#"{"mode":"handoff","sessionId":"dev-new","runtime":"chat","reason":null\#(agent)}"#.utf8))
        }
        let continues = EndedContinues()
        _ = try await continues.start("e1", client: client(), agent: "codex")
        _ = try await continues.start("e2", client: client())
        let bodies = MockURLProtocol.capturedRequests.map { req -> String in
            if let data = req.httpBody { return String(decoding: data, as: UTF8.self) }
            guard let stream = req.httpBodyStream else { return "" }
            stream.open()
            defer { stream.close() }
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable { let n = stream.read(&buffer, maxLength: buffer.count); if n <= 0 { break }; data.append(buffer, count: n) }
            return String(decoding: data, as: UTF8.self)
        }
        XCTAssertEqual(MockURLProtocol.capturedRequests.map { $0.url?.path }, ["/api/ended/e1/continue", "/api/ended/e2/continue"])
        XCTAssertEqual(bodies, [#"{"agent":"codex"}"#, ""])
    }

    func testContinueInAnotherAgentOnAnOlderDevdIsAnErrorNotASuccess() async throws {
        // An older devd ignores the body and continues on the ended session's own agent: its answer names no agent,
        // or another one than asked for.
        for answer in [#""#, #","agent":"claude""#] {
            MockURLProtocol.handler = { _ in .init(statusCode: 201, data: Data(#"{"mode":"resume","sessionId":"dev-new","runtime":"chat","reason":null\#(answer)}"#.utf8)) }
            do {
                _ = try await EndedContinues().start("e1", client: client(), agent: "codex")
                XCTFail("a continue in another agent that devd did not do must not count as done")
            } catch {
                XCTAssertEqual(chatErrorText(error), "devd is too old to continue in another agent (it started dev-new on the ended session's agent): update devd")
            }
        }
    }

    func testASecondContinueOfTheSameTranscriptJoinsTheFirst() async throws {
        let continues = EndedContinues()
        var calls = 0
        let gate = AsyncStream<Void>.makeStream()
        let start = { () async throws -> ContinueResult in
            calls += 1
            for await _ in gate.stream { break }
            return try JSONDecoder().decode(ContinueResult.self, from: Data(#"{"mode":"handoff","sessionId":"dev-new","runtime":"chat","reason":null}"#.utf8))
        }
        async let a = continues.run("e1", start)
        try await waitUntil { continues.running.contains("e1") }
        async let b = continues.run("e1", start)
        try await Task.sleep(for: .milliseconds(50))
        gate.continuation.yield()
        let (ra, rb) = try await (a, b)
        XCTAssertEqual(calls, 1)
        XCTAssertEqual([ra.sessionId, rb.sessionId], ["dev-new", "dev-new"])
        XCTAssertFalse(continues.running.contains("e1"))
    }

    func testTheStoreLoadsTranscriptsFollowsTheirFramesAndHides() async throws {
        MockURLProtocol.handler = { req in
            switch req.url?.path {
            case "/api/ended": return .init(statusCode: 200, data: Data(#"{"items":[\#(self.endedJSON("a", endedAt: 1))]}"#.utf8))
            case "/api/ended/a/hide": return .init(statusCode: 204, data: Data())
            default: return .init(statusCode: 200, data: Data(#"{"items":[]}"#.utf8))
            }
        }
        var feed: AsyncThrowingStream<String, Error>.Continuation?
        let store = InboxStore(client: client(), connect: { _, _ in AsyncThrowingStream { feed = $0 } })
        store.start()
        try await waitUntil { store.ended.count == 1 }
        for l in ["event: inbox-ended", "data: \(endedJSON("b", endedAt: 2))", ""] { feed?.yield(l) }
        try await waitUntil { store.ended.count == 2 }
        try await store.hideEnded("a")
        XCTAssertEqual(store.ended.map(\.id), ["b"])
        XCTAssertNil(store.endedError)
        XCTAssertTrue(MockURLProtocol.capturedRequests.contains { $0.httpMethod == "POST" && $0.url?.path == "/api/ended/a/hide" })
        store.stop()
    }
}

/// Polls `cond` on the main actor for up to 10 s (stream callbacks arrive asynchronously). It returns as soon as the
/// condition holds, so the bound costs a passing test nothing; 2 s flaked on a loaded build machine.
@MainActor
func waitUntil(_ cond: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
    for _ in 0..<1000 {
        if cond() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    XCTFail("condition not met within 10 s", file: file, line: line)
}

@MainActor
final class EndedListErrorTests: XCTestCase {
    /// The stream is up, the inbox loaded, the transcripts did not: that is said on its own, not as the inbox's error.
    func testAFailedTranscriptListIsItsOwnError() async throws {
        MockURLProtocol.capturedRequests = []
        MockURLProtocol.handler = { req in
            req.url?.path == "/api/ended" ? .init(statusCode: 500, data: Data(#"{"error":"disk gone"}"#.utf8))
                : .init(statusCode: 200, data: Data(#"{"items":[]}"#.utf8))
        }
        defer { MockURLProtocol.handler = { _ in .init(statusCode: 204) } }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let client = DevdClient(endpoints: DevdEndpoints(cfBase: nil, cfId: nil, cfSecret: nil, tailnetBase: URL(string: "http://devd.test")!),
                                session: URLSession(configuration: config))
        let store = InboxStore(client: client, connect: { _, _ in AsyncThrowingStream { _ in } })
        store.start()
        try await waitUntil { store.endedError != nil }
        XCTAssertNil(store.loadError)
        XCTAssertEqual(store.items, [])
        store.stop()
    }
}
