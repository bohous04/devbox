import XCTest
@testable import DevboxApp

/// `MirrorView`, the cases of `dashboard/src/mirrorView.test.ts`: the apps lock a tmux session's composer for the same
/// reasons as the web.
final class MirrorViewTests: XCTestCase {
    private let live = MirrorInfo(state: "live", agent: "Claude Code", conversationId: "c", activity: "idle", terminalPrompt: nil, sendBlock: nil)
    private let codexMessage = "Sending from chat isn't available for Codex yet; reply in the terminal."

    private func with(_ i: MirrorInfo, state: String? = nil, agent: String? = nil, activity: String? = nil, prompt: String? = nil,
                      block: MirrorInfo.SendBlock?? = nil) -> MirrorInfo {
        MirrorInfo(state: state ?? i.state, agent: agent ?? i.agent, conversationId: i.conversationId, activity: activity ?? i.activity,
                   terminalPrompt: prompt.map(MirrorInfo.TerminalPrompt.init) ?? i.terminalPrompt, sendBlock: block ?? i.sendBlock)
    }

    /// Images reach the terminal's agent as their container paths after the text; no line starts with `/` (devd refuses
    /// a command at the start of any line).
    func testImagesGoAsTheirPathsAfterTheText() {
        XCTAssertEqual(MirrorView.messageText("hi", imagePaths: []), "hi")
        let text = MirrorView.messageText("look\nhere", imagePaths: ["/inbox/s/a.png", "/inbox/s/b.jpg"])
        XCTAssertEqual(text, "look\nhere\n\nAttached image: /inbox/s/a.png\nAttached image: /inbox/s/b.jpg")
        XCTAssertFalse(text.split(separator: "\n").contains { $0.hasPrefix("/") })
    }

    /// Images alone are a message: their paths, with no blank lines in front (an agent's prompt would look empty).
    func testImagesAloneAreTheirPaths() {
        XCTAssertEqual(MirrorView.messageText("", imagePaths: ["/inbox/s/a.png", "/inbox/s/b.jpg"]),
                       "Attached image: /inbox/s/a.png\nAttached image: /inbox/s/b.jpg")
        XCTAssertEqual(MirrorView.messageText(" \n", imagePaths: ["/inbox/s/a.png"]), "Attached image: /inbox/s/a.png")
    }

    /// A message's images are its "Attached image" lines that name an upload, wherever they are (Claude may record a
    /// pasted message with lines after them); any other such line stays text.
    func testImagesAreTheLinesNamingAnUpload() {
        let a = "/Users/me/.devbox/sessions/dev-mac-x/inbox/37b17d5c-0fb8-4187-b0ae-f8b4d7f20ff2.png"
        let b = "/inbox/s/73287655-6041-4d50-b142-10769595ae7c.jpg"
        let got = MirrorView.images(in: "look\n\nAttached image: \(a)\nAttached image: \(b)\nafter")
        XCTAssertEqual(got.text, "look\n\nafter")
        XCTAssertEqual(got.paths, [a, b])
        let other = "Attached image: /tmp/shot.png\nAttached image: /inbox/s/73287655-6041-4D50-B142-10769595AE7C.png"
        XCTAssertEqual(MirrorView.images(in: other).paths, [])
        XCTAssertEqual(MirrorView.images(in: other).text, other)
        XCTAssertEqual(MirrorView.images(in: "Attached image: \(b)").text, "")
    }

    /// The agent's images: absolute image paths in its answer (not in a URL), then a SendUserFile call's image files,
    /// each once and at most six; the path goes to devd as a query value.
    func testAgentImagesAreTheImagePathsItNames() {
        let text = "Saved `/workspace/shots/a.png` and /tmp/claude-1000/-workspace/s/b.JPG.\nSee https://x.dev/c.png, docs/d.png and /workspace/shots/a.png again; /etc/notes.txt"
        XCTAssertEqual(MirrorView.agentImages(text: text), ["/workspace/shots/a.png", "/tmp/claude-1000/-workspace/s/b.JPG"])
        let input = JSONValue.object(["files": .array([.string("/w/report.pdf"), .string("/w/r.png.pdf"), .string("/w/e.webp"), .string("/w/my shot.png"), .string("rel.png")]),
                                      "caption": .string("x")])
        XCTAssertEqual(MirrorView.agentImages(text: "", tool: "SendUserFile", input: input), ["/w/e.webp", "/w/my shot.png"])
        XCTAssertEqual(MirrorView.agentImages(text: "", tool: "Bash", input: input), [])
        let many = (1...9).map { "/w/\($0).png" }.joined(separator: " ")
        XCTAssertEqual(MirrorView.agentImages(text: many).count, MirrorView.agentImageLimit)
        XCTAssertTrue(MirrorView.imageUnavailable(DevdHTTPError(statusCode: 403, serverMessage: "outside")))
        XCTAssertFalse(MirrorView.imageUnavailable(DevdHTTPError(statusCode: 502, serverMessage: "unreadable")))
        XCTAssertEqual(ImagePrep.agentImagePath(sessionId: "dev-a b", path: "/w/my shot.png"), "/api/sessions/dev-a%20b/mirror/files?path=%2Fw%2Fmy%20shot.png")
    }

    func testARefusedSendBecomesTheLockOtherFailuresStayErrors() {
        let draft = DevdHTTPError(statusCode: 409, serverMessage: "terminal-has-draft", serverDetail: "Text is already typed.")
        XCTAssertEqual(MirrorView.sendLock(draft), MirrorLock(code: "terminal-has-draft", message: "Text is already typed."))
        let codex = DevdHTTPError(statusCode: 409, serverMessage: "codex-send-unsupported", serverDetail: codexMessage)
        XCTAssertEqual(MirrorView.sendLock(codex), MirrorLock(code: "codex-send-unsupported", message: codexMessage))
        XCTAssertNil(MirrorView.sendLock(DevdHTTPError(statusCode: 400, serverMessage: "Commands can't be sent")))
        XCTAssertEqual(MirrorView.sendLock(DevdHTTPError(statusCode: 409, serverMessage: "session-ending")),
                       MirrorLock(code: "session-ending", message: "This session is ending; nothing more can be sent to it."))
        XCTAssertEqual(MirrorView.sendLock(DevdHTTPError(statusCode: 404, serverMessage: "unknown-session")),
                       MirrorLock(code: "unknown-session", message: "devd no longer has this session."))
        XCTAssertEqual(MirrorView.sendLock(DevdHTTPError(statusCode: 409, serverMessage: "not-a-tmux-session"))?.code, "not-a-tmux-session")
        XCTAssertNil(MirrorView.sendLock(DevdHTTPError(statusCode: 409, serverMessage: "something-new")))
        XCTAssertNil(MirrorView.sendLock(URLError(.notConnectedToInternet)))
        // The first path never connected, the fallback reached devd and was refused: the lock, not the combined text.
        let viaFallback = DevdClientError(description: "Tailscale: …; Cloudflare: …", underlying: [URLError(.cannotConnectToHost), draft])
        XCTAssertEqual(MirrorView.sendLock(viaFallback), MirrorLock(code: "terminal-has-draft", message: "Text is already typed."))
        XCTAssertNil(MirrorView.sendLock(DevdClientError(description: "both", underlying: [draft, URLError(.timedOut)])),
                     "the attempt made last decides, as for mayHaveArrived")
    }

    /// A Mac session whose Mac does not answer: devd refuses the send with 503 mac-offline. The session is fine, so the
    /// composer locks with devd's reason (and keeps the text) instead of failing; another 503 stays the composer's error.
    func testAnOfflineMacLocksTheComposer() {
        let offline = DevdHTTPError(statusCode: 503, serverMessage: "the Mac is offline: asleep", serverCode: "mac-offline")
        XCTAssertEqual(MirrorView.sendLock(offline), MirrorLock(code: "mac-offline", message: "the Mac is offline: asleep"))
        XCTAssertEqual(MirrorView.macOffline(offline), MirrorLock(code: "mac-offline", message: "the Mac is offline: asleep"))
        let viaFallback = DevdClientError(description: "both", underlying: [URLError(.cannotConnectToHost), offline])
        XCTAssertEqual(MirrorView.sendLock(viaFallback)?.code, "mac-offline")
        XCTAssertNil(MirrorView.sendLock(DevdHTTPError(statusCode: 503, serverMessage: "Mac sessions are not configured: set DEVD_MAC_URL", serverCode: "mac-unavailable")))
        XCTAssertNil(MirrorView.sendLock(DevdHTTPError(statusCode: 503, serverMessage: "the Mac is offline: asleep")), "no code: not devd's answer")
        XCTAssertNil(MirrorView.macOffline(DevdHTTPError(statusCode: 409, serverMessage: "terminal-has-draft", serverDetail: "Text is already typed.")))
    }

    /// Only a request cut off on the way may have been typed; an error raised before anything went out, or a connect
    /// that never reached devd, is said as it is.
    func testOnlyACutOffSendMayHaveArrived() {
        XCTAssertTrue(MirrorView.mayHaveArrived(URLError(.timedOut)))
        XCTAssertTrue(MirrorView.mayHaveArrived(URLError(.networkConnectionLost)))
        XCTAssertTrue(MirrorView.mayHaveArrived(CancellationError()))
        XCTAssertFalse(MirrorView.mayHaveArrived(URLError(.notConnectedToInternet)), "never left the device")
        XCTAssertFalse(MirrorView.mayHaveArrived(URLError(.cannotConnectToHost)))
        XCTAssertFalse(MirrorView.mayHaveArrived(DevdClientError(description: "No network path configured")))
        XCTAssertFalse(MirrorView.mayHaveArrived(DevdClientError(description: "Invalid URL: /x")))
        XCTAssertFalse(MirrorView.mayHaveArrived(DevdClientError(description: "CF path missing service token")))
        XCTAssertFalse(MirrorView.mayHaveArrived(DevdHTTPError(statusCode: 500, serverMessage: "boom")), "devd answered")
        XCTAssertFalse(MirrorView.mayHaveArrived(DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "x"))))
        // Both paths failed: the fallback's attempt decides.
        XCTAssertTrue(MirrorView.mayHaveArrived(DevdClientError(description: "both", underlying: [URLError(.cannotConnectToHost), URLError(.timedOut)])))
        XCTAssertFalse(MirrorView.mayHaveArrived(DevdClientError(description: "both", underlying: [URLError(.cannotConnectToHost), URLError(.cannotFindHost)])))
    }

    func testTheLineAboveTheComposerPromptFirstThenTheRefusedSendThenDevdsReason() {
        XCTAssertNil(MirrorView.notice(live, lock: nil))
        let exited = with(live, state: "agent-exited", block: .init(code: "agent-not-running", message: "No agent runs."))
        XCTAssertEqual(MirrorView.notice(exited, lock: nil), .init(kind: .lock, text: "No agent runs.", dismissible: false))
        XCTAssertEqual(MirrorView.notice(live, lock: MirrorLock(code: "terminal-has-draft", message: "Draft.")),
                       .init(kind: .lock, text: "Draft.", dismissible: true))
        let waiting = with(live, activity: "waiting", prompt: "Which file?", block: .init(code: "agent-waiting-in-terminal", message: "Answer it there."))
        let n = MirrorView.notice(waiting, lock: MirrorLock(code: "terminal-has-draft", message: "Draft."))
        XCTAssertEqual(n, .init(kind: .prompt, text: "Which file?", dismissible: false))
        XCTAssertEqual(n?.announcement, "Waiting for you in the terminal: Which file?")
    }

    func testAGoalDecodesWithTheInfoAndShowsOnOneLine() throws {
        let json = #"{"state":"live","agent":"Claude Code","conversationId":"c","activity":"busy","terminalPrompt":null,"sendBlock":null,"queued":[],"commands":[],"goal":{"condition":"green CI\n  on main","since":1797731552000}}"#
        let info = try JSONDecoder().decode(MirrorInfo.self, from: Data(json.utf8))
        XCTAssertEqual(info.goal, MirrorInfo.Goal(condition: "green CI\n  on main", since: 1_797_731_552_000))
        XCTAssertEqual(MirrorView.goalLine(info.goal!.condition), "green CI on main")
        // No goal, and a devd that predates goals.
        let none = #"{"state":"live","agent":"Claude Code","conversationId":"c","activity":"idle","terminalPrompt":null,"sendBlock":null,"goal":null}"#
        XCTAssertNil(try JSONDecoder().decode(MirrorInfo.self, from: Data(none.utf8)).goal)
        XCTAssertNil(try JSONDecoder().decode(MirrorInfo.self, from: Data(none.replacingOccurrences(of: #","goal":null"#, with: "").utf8)).goal)
    }

    func testOnlyDevdsStandingReasonTurnsTheFieldOff() {
        XCTAssertNil(MirrorView.fieldOff(live))
        XCTAssertEqual(MirrorView.fieldOff(with(live, block: .init(code: "agent-not-running", message: "No agent runs."))), "No agent runs.")
    }

    func testACodexConversationIsReadOnlyLockedWithOpenTerminal() {
        let codex = with(live, agent: "Codex", block: .init(code: "codex-send-unsupported", message: codexMessage))
        XCTAssertEqual(MirrorView.notice(codex, lock: nil), .init(kind: .lock, text: codexMessage, dismissible: false))
        XCTAssertEqual(MirrorView.fieldOff(codex), codexMessage)
        XCTAssertNil(MirrorView.unsupported(codex))
    }

    func testWhyChatCannotShowATmuxSession() {
        let grok = with(live, state: "unsupported", agent: "Grok Build", block: .init(code: "unsupported-agent", message: "Chat view isn't supported for Grok Build yet."))
        XCTAssertEqual(MirrorView.chatUnavailable(mirror: grok, loadError: nil, isTmux: true), "Chat view isn't supported for Grok Build yet.")
        XCTAssertEqual(MirrorView.chatUnavailable(mirror: nil, loadError: "timed out", isTmux: true), "Could not load the terminal's conversation: timed out")
        XCTAssertNil(MirrorView.chatUnavailable(mirror: live, loadError: nil, isTmux: true))
        XCTAssertNil(MirrorView.chatUnavailable(mirror: nil, loadError: nil, isTmux: true), "still loading")
        XCTAssertNil(MirrorView.chatUnavailable(mirror: nil, loadError: "timed out", isTmux: false), "a chat session's thread has no terminal to fall back to")
        let codex = with(live, agent: "Codex", block: .init(code: "codex-send-unsupported", message: codexMessage))
        XCTAssertNil(MirrorView.chatUnavailable(mirror: codex, loadError: nil, isTmux: true), "a locked mirror still shows its Chat, the lock in it")
    }

    func testAnAgentTheMirrorCannotReadSaysSoByName() {
        XCTAssertNil(MirrorView.unsupported(live))
        let grok = with(live, state: "unsupported", agent: "Grok Build", block: .init(code: "unsupported-agent", message: "Chat view isn't supported for Grok Build yet."))
        XCTAssertEqual(MirrorView.unsupported(grok), "Chat view isn't supported for Grok Build yet.")
        XCTAssertEqual(MirrorView.unsupported(with(grok, block: .some(nil))), "Chat view isn't supported for Grok Build yet.")
    }

    /// The header's state (iPhone and Mac): a tmux session's comes from devd's look at the pane, so it says the agent
    /// works before its transcript has a turn; otherwise the thread's runs decide (ThreadView.runState).
    func testTheHeaderSaysATmuxAgentWorksFromThePane() throws {
        let finished = try JSONDecoder().decode(ThreadSnapshot.self, from: Data(#"""
            {"lastSeq":2,"seenSeq":0,"items":[],"pending":[],"background":[],"native":null,"runs":[{"runId":"r","origin":"user",
            "status":"completed","harness":"claude","nativeThreadId":null,"model":null,"queuedAt":null,"startedAt":1,
            "endedAt":1,"endedSeq":2,"usage":null,"error":null}]}
            """#.utf8))
        let now = 3 * 60_000 + 1
        XCTAssertEqual(MirrorView.headerState(with(live, activity: "busy"), thread: finished, now: now), "Working…")
        XCTAssertEqual(MirrorView.headerState(with(live, activity: "waiting"), thread: finished, now: now), "Needs you")
        XCTAssertEqual(MirrorView.headerState(live, thread: finished, now: now), "Finished 3m ago")
        XCTAssertEqual(MirrorView.headerState(nil, thread: finished, now: now), "Finished 3m ago", "a chat session")
        XCTAssertEqual(MirrorView.headerState(with(live, activity: "busy"), thread: nil, now: now), "Working…")
        XCTAssertNil(MirrorView.headerState(nil, thread: nil, now: now))
    }

    /// The thread's "Working…" row: a tmux session's from the pane (as the header), a chat session's from its runs.
    func testTheWorkingRowFollowsThePaneOrTheRuns() throws {
        func thread(_ status: String) throws -> ThreadSnapshot {
            try JSONDecoder().decode(ThreadSnapshot.self, from: Data(#"""
                {"lastSeq":2,"seenSeq":0,"items":[],"pending":[],"background":[],"native":null,"runs":[{"runId":"r","origin":"user",
                "status":"\#(status)","harness":"claude","nativeThreadId":null,"model":null,"queuedAt":null,"startedAt":1,
                "endedAt":null,"endedSeq":null,"usage":null,"error":null}]}
                """#.utf8))
        }
        let running = try thread("running"), finished = try thread("completed")
        XCTAssertTrue(MirrorView.working(with(live, activity: "busy"), thread: finished))
        XCTAssertFalse(MirrorView.working(live, thread: running), "the pane says idle: the mirror's runs do not decide")
        XCTAssertFalse(MirrorView.working(with(live, activity: "waiting"), thread: finished))
        XCTAssertTrue(MirrorView.working(nil, thread: running), "a chat session")
        XCTAssertFalse(MirrorView.working(nil, thread: finished))
        let asking = try JSONDecoder().decode(ThreadSnapshot.self, from: Data(#"""
            {"lastSeq":2,"seenSeq":0,"items":[],"background":[],"native":null,
            "pending":[{"requestId":"q1","runId":"r","kind":"question","prompt":"ok?","options":[],"openedAt":2}],
            "runs":[{"runId":"r","origin":"user","status":"running","harness":"claude","nativeThreadId":null,"model":null,
            "queuedAt":null,"startedAt":1,"endedAt":null,"endedSeq":null,"usage":null,"error":null}]}
            """#.utf8))
        XCTAssertFalse(MirrorView.working(nil, thread: asking), "an open question waits on the owner")
    }

    func testTheLockStaysUntilThePaneReallyChanges() {
        XCTAssertTrue(MirrorView.keepsLock(from: live, to: live))
        XCTAssertTrue(MirrorView.keepsLock(from: nil, to: live))
        XCTAssertFalse(MirrorView.keepsLock(from: live, to: with(live, activity: "busy")))
        XCTAssertFalse(MirrorView.keepsLock(from: live, to: with(live, block: .init(code: "terminal-scrolled", message: "Scrolled."))))
    }
}
