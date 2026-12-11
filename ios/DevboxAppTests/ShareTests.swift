import XCTest
@testable import DevboxApp

/// Terminal sharing from the session detail (Task 7). `MockURLProtocol` is defined in
/// `DevdClientTests.swift` (same test target) — reused here, not duplicated.
final class ShareTests: XCTestCase {
    private let tailnetBase = URL(string: "http://100.100.100.100:4300")!

    override func setUp() {
        super.setUp()
        MockURLProtocol.capturedRequests = []
        MockURLProtocol.handler = nil
    }

    private func makeClient(handler: @escaping (URLRequest) -> MockURLProtocol.Stub) -> DevdClient {
        MockURLProtocol.handler = handler
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let endpoints = DevdEndpoints(cfBase: nil, cfId: nil, cfSecret: nil, tailnetBase: tailnetBase)
        return DevdClient(endpoints: endpoints, session: URLSession(configuration: config))
    }

    /// `URLSession` routinely turns `httpBody` into `httpBodyStream` before the request reaches
    /// `URLProtocol` — so we read both, same as `SessionActionsTests`.
    private func bodyJSON(_ request: URLRequest) -> [String: Any] {
        if let data = request.httpBody {
            return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        }
        guard let stream = request.httpBodyStream else { return [:] }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let bufferSize = 4096
        var buffer = [UInt8](repeating: 0, count: bufferSize)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: bufferSize)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    // MARK: - TerminalShare / ActiveShare decoding (Models.swift)

    func testTerminalShareDecodesCreateResponse() throws {
        let json = #"{"id":"sh1","url":"https://share.example.com/s/tok123","expiresAt":1760000000000}"#
            .data(using: .utf8)!

        let share = try JSONDecoder().decode(TerminalShare.self, from: json)

        XCTAssertEqual(share.id, "sh1")
        XCTAssertEqual(share.url, "https://share.example.com/s/tok123")
        XCTAssertEqual(share.expiresAt, 1_760_000_000_000)
    }

    func testActiveShareDecodesListRowWithNullName() throws {
        let json = #"{"id":"sh1","session_id":"dev-x","name":null,"created_at":1,"expires_at":2,"revoked_at":null}"#
            .data(using: .utf8)!

        let share = try JSONDecoder().decode(ActiveShare.self, from: json)

        XCTAssertEqual(share.id, "sh1")
        XCTAssertEqual(share.session_id, "dev-x")
        XCTAssertNil(share.name)
        XCTAssertEqual(share.created_at, 1)
        XCTAssertEqual(share.expires_at, 2)
    }

    func testActiveShareDecodesListRowWithName() throws {
        let json = #"{"id":"sh1","session_id":"dev-x","name":"web","created_at":1,"expires_at":2}"#
            .data(using: .utf8)!

        let share = try JSONDecoder().decode(ActiveShare.self, from: json)

        XCTAssertEqual(share.name, "web")
    }

    // MARK: - SessionLive.host (InstaBox gating)

    func testSessionLiveDecodesInstaboxHost() throws {
        let json = """
        {"id":"dev-x","folder":"f","project":"p","repo":"r","container":"c","port_base":4100,
         "status":"running","solo":0,"created_at":1,"last_active_at":1,"ports":[],
         "claudeState":"idle","workspace":"w","important":0,"accountId":null,"host":"instabox"}
        """.data(using: .utf8)!

        let session = try JSONDecoder().decode(SessionLive.self, from: json)

        XCTAssertEqual(session.host, .instabox)
    }

    func testSessionLiveHostMissingDecodesAsNil() throws {
        let json = """
        {"id":"dev-x","folder":"f","project":"p","repo":"r","container":"c","port_base":4100,
         "status":"running","solo":0,"created_at":1,"last_active_at":1,"ports":[],
         "claudeState":"idle","workspace":"w","important":0,"accountId":null}
        """.data(using: .utf8)!

        let session = try JSONDecoder().decode(SessionLive.self, from: json)

        XCTAssertNil(session.host)
    }

    // MARK: - DevdClient.createShare: request body {minutes} + decode

    func testCreateSharePostsMinutesBodyAndDecodesResult() async throws {
        let json = #"{"id":"sh1","url":"https://share.example.com/s/tok123","expiresAt":1760000000000}"#
            .data(using: .utf8)!
        let client = makeClient { _ in .init(statusCode: 201, data: json) }

        let result = try await client.createShare(sessionId: "dev-x", minutes: 240)

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/sessions/dev-x/shares")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(bodyJSON(req)["minutes"] as? Int, 240)
        XCTAssertEqual(result.id, "sh1")
        XCTAssertEqual(result.url, "https://share.example.com/s/tok123")
        XCTAssertEqual(result.expiresAt, 1_760_000_000_000)
    }

    // MARK: - DevdClient.shares: GET /api/shares

    func testSharesGetsSharesPathAndDecodesArray() async throws {
        let json = #"[{"id":"sh1","session_id":"dev-x","name":null,"created_at":1,"expires_at":2}]"#
            .data(using: .utf8)!
        let client = makeClient { _ in .init(statusCode: 200, data: json) }

        let result = try await client.shares()

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/shares")
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertEqual(result.first?.id, "sh1")
        XCTAssertEqual(result.first?.session_id, "dev-x")
    }

    // MARK: - DevdClient.revokeShare: DELETE /api/shares/:id

    func testRevokeShareDeletesSharePathWithoutBody() async throws {
        let client = makeClient { _ in .init(statusCode: 204) }

        try await client.revokeShare("sh1")

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/shares/sh1")
        XCTAssertEqual(req.httpMethod, "DELETE")
        XCTAssertNil(req.httpBodyStream)
    }

    // MARK: - Server error text surfaced via errorText (400/404/409 — brief requirement)

    func testCreateShareSurfaces409ServerErrorText() async {
        let json = #"{"error":"session is not running"}"#.data(using: .utf8)!
        let client = makeClient { _ in .init(statusCode: 409, data: json) }

        do {
            _ = try await client.createShare(sessionId: "dev-x", minutes: 30)
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(errorText(error), "session is not running")
        }
    }

    func testCreateShareSurfaces400ServerErrorText() async {
        let json = #"{"error":"minutes must be an integer 1…1440"}"#.data(using: .utf8)!
        let client = makeClient { _ in .init(statusCode: 400, data: json) }

        do {
            _ = try await client.createShare(sessionId: "dev-x", minutes: 9999)
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(errorText(error), "minutes must be an integer 1…1440")
        }
    }

    func testRevokeShareSurfaces404ServerErrorText() async {
        let json = #"{"error":"unknown or already revoked share"}"#.data(using: .utf8)!
        let client = makeClient { _ in .init(statusCode: 404, data: json) }

        do {
            try await client.revokeShare("sh1")
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(errorText(error), "unknown or already revoked share")
        }
    }

    /// No body (or an undecodable body) → `errorText` falls back to the generic message, not a crash
    /// while decoding `{error}`.
    func testCreateShareWithoutErrorBodyFallsBackToGenericText() async {
        let client = makeClient { _ in .init(statusCode: 404) }

        do {
            _ = try await client.createShare(sessionId: "dev-x", minutes: 30)
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(errorText(error), "Server error (HTTP 404)")
        }
    }

    // MARK: - ShareView.presets (mirrors dashboard/src/shareView.ts SHARE_PRESETS)

    func testSharePresetsLabelsAndMinutes() {
        XCTAssertEqual(ShareView.presets.map { $0.label }, ["30 min", "1 h", "4 h", "8 h", "24 h"])
        XCTAssertEqual(ShareView.presets.map { $0.minutes }, [30, 60, 240, 480, 1440])
    }

    // MARK: - ShareView.expiryLabel (mirrors dashboard/src/share/guest.ts untilLabel)

    func testExpiryLabelSameDayIsHHMM() {
        let now = dateAt(2026, 10, 19, 10, 5)
        let expires = dateAt(2026, 10, 19, 14, 7)

        XCTAssertEqual(ShareView.expiryLabel(expires.timeIntervalSince1970 * 1000, now: now), "14:07")
    }

    func testExpiryLabelDifferentDayIncludesDate() {
        let now = dateAt(2026, 10, 19, 10, 5)
        let expires = dateAt(2026, 10, 20, 9, 0)

        XCTAssertEqual(ShareView.expiryLabel(expires.timeIntervalSince1970 * 1000, now: now), "10/20 09:00")
    }

    // MARK: - ShareView.warning (mirrors dashboard/src/shareView.ts shareWarning — fixed copy)

    func testWarningContainsExpiryAndFixedCopy() {
        let now = dateAt(2026, 10, 19, 10, 0)
        let expires = dateAt(2026, 10, 19, 10, 30)

        XCTAssertEqual(
            ShareView.warning(expiresAtMs: expires.timeIntervalSince1970 * 1000, now: now),
            "Anyone with the link gets full terminal access to this session until 10:30 — they can see the code and may obtain your AI account logins (Claude, Codex). Share only with people you trust."
        )
    }

    // MARK: - Final review: taint, filtering of expired shares, unreadable link

    private func session(tainted: String?) throws -> SessionLive {
        let extra = tainted.map { #","tainted":\#($0)"# } ?? ""
        let json = """
        {"id":"dev-x","folder":"f","project":"p","repo":"r","container":"c","port_base":4100,
         "status":"running","solo":0,"created_at":1,"last_active_at":1,"ports":[],
         "claudeState":"idle","workspace":"w","important":0,"accountId":null\(extra)}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(SessionLive.self, from: json)
    }

    private func share(_ id: String, session: String, expires: Int) -> ActiveShare {
        let json = #"{"id":"\#(id)","session_id":"\#(session)","name":null,"created_at":1,"expires_at":\#(expires)}"#
        return try! JSONDecoder().decode(ActiveShare.self, from: json.data(using: .utf8)!)
    }

    func testSessionLiveDecodesTaintedAndMissingIsNil() throws {
        XCTAssertEqual(try session(tainted: "true").tainted, true)
        XCTAssertEqual(try session(tainted: "false").tainted, false)
        XCTAssertNil(try session(tainted: nil).tainted)
    }

    func testActiveSharesFiltersOtherSessionsAndExpiredRows() {
        let now = Date(timeIntervalSince1970: 1_000)
        let rows = [share("a", session: "dev-x", expires: 2_000_000), share("b", session: "dev-x", expires: 500_000),
                    share("c", session: "dev-y", expires: 2_000_000)]

        XCTAssertEqual(ShareView.activeShares(rows, sessionId: "dev-x", now: now).map(\.id), ["a"])
    }

    func testTaintShownOnlyWithoutLiveShareAndWithExactCopy() throws {
        XCTAssertEqual(ShareView.taintMessage, "Sharing ended — the session stays restricted until you rebuild it")
        XCTAssertEqual(ShareView.taintAction, "Rebuild session")
        XCTAssertTrue(ShareView.showsTaint(session: try session(tainted: "true"), activeShares: []))
        XCTAssertFalse(ShareView.showsTaint(session: try session(tainted: "true"), activeShares: [share("a", session: "dev-x", expires: 9)]))
        XCTAssertFalse(ShareView.showsTaint(session: try session(tainted: "false"), activeShares: []))
        XCTAssertFalse(ShareView.showsTaint(session: try session(tainted: nil), activeShares: []))
    }

    func testLinkStateInvalidUrlIsErrorNotRecreate() {
        XCTAssertEqual(ShareView.linkState(nil), .notCreated)
        let ok = TerminalShare(id: "s", url: "https://share.example.com/s/tok", expiresAt: 1)
        XCTAssertEqual(ShareView.linkState(ok), .ready(URL(string: "https://share.example.com/s/tok")!))
        XCTAssertEqual(ShareView.linkState(TerminalShare(id: "s", url: "", expiresAt: 1)), .invalid)
        XCTAssertEqual(ShareView.linkState(TerminalShare(id: "s", url: "not a url", expiresAt: 1)), .invalid)
    }

    func testRecreateSessionPostsRecreatePath() async throws {
        let client = makeClient { _ in .init(statusCode: 200, data: #"{"session":{}}"#.data(using: .utf8)!) }

        try await client.recreateSession("dev-x")

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/sessions/dev-x/recreate")
        XCTAssertEqual(req.httpMethod, "POST")
    }

    // MARK: - Background rebuild (DevdClient.startRebuild / rebuildProgress, RebuildFollower)

    func testStartRebuildPostsBackgroundAndAccepts202() async throws {
        let client = makeClient { _ in .init(statusCode: 202, data: #"{"started":true}"#.data(using: .utf8)!) }

        try await client.startRebuild("dev-x")

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/sessions/dev-x/recreate")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(bodyJSON(req)["background"] as? Bool, true)
    }

    /// A 409 because a rebuild already runs is a start (the web's rebuildRunning); any other 409 stays an error.
    func testStartRebuild409CountsAsStartedOnlyWhileOneRuns() async throws {
        let running = makeClient { req in
            req.httpMethod == "POST"
                ? .init(statusCode: 409, data: #"{"error":"a rebuild of this session is already running","running":true}"#.data(using: .utf8)!)
                : .init(statusCode: 200, data: #"{"progress":{"phases":[],"now":5}}"#.data(using: .utf8)!)
        }
        try await running.startRebuild("dev-x")
        XCTAssertEqual(MockURLProtocol.capturedRequests.last?.url?.path, "/api/sessions/dev-x/rebuild-progress")

        let refused = makeClient { req in
            req.httpMethod == "POST"
                ? .init(statusCode: 409, data: #"{"error":"Recreate is not available on InstaBox"}"#.data(using: .utf8)!)
                : .init(statusCode: 200, data: #"{"progress":null}"#.data(using: .utf8)!)
        }
        do {
            try await refused.startRebuild("dev-x")
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(errorText(error), "Recreate is not available on InstaBox")
        }
    }

    func testRebuildProgressDecodesOutcomeAndNull() async throws {
        let done = makeClient { _ in .init(statusCode: 200, data: #"{"progress":{"phases":[{"step":"container","startedAt":1,"endedAt":2}],"now":3,"outcome":{"ok":false,"error":"boom"}}}"#.data(using: .utf8)!) }
        let progress = try await done.rebuildProgress("dev-x")
        XCTAssertEqual(progress?.outcome?.ok, false)
        XCTAssertEqual(progress?.outcome?.error, "boom")
        let none = makeClient { _ in .init(statusCode: 200, data: #"{"progress":null}"#.data(using: .utf8)!) }
        let missing = try await none.rebuildProgress("dev-x")
        XCTAssertNil(missing)
    }

    /// Follows the progress until its outcome: a success drops the row's state, a failure says why.
    @MainActor
    func testRebuildFollowerReportsTheOutcome() async throws {
        for (outcome, expected) in [(#"{"ok":true}"#, nil as RebuildFollower.State?),
                                    (#"{"ok":false,"error":"backup failed"}"#, .failed("Rebuild failed: backup failed"))] {
            let polls = Counter()
            let client = makeClient { req in
                if req.httpMethod == "POST" { return .init(statusCode: 202, data: #"{"started":true}"#.data(using: .utf8)!) }
                let body = polls.next() < 2 ? #"{"progress":{"phases":[],"now":1}}"# : #"{"progress":{"phases":[],"now":2,"outcome":\#(outcome)}}"#
                return .init(statusCode: 200, data: body.data(using: .utf8)!)
            }
            let follower = RebuildFollower()
            follower.pollInterval = .milliseconds(5)
            let finished = expectation(description: "finished")
            follower.start("dev-x", client: client) { finished.fulfill() }
            XCTAssertEqual(follower.states["dev-x"], .running(lostContact: nil))
            await fulfillment(of: [finished], timeout: 5)
            XCTAssertEqual(follower.states["dev-x"], expected)
        }
    }

    /// devd forgetting a rebuild it was reporting is said, not followed forever.
    @MainActor
    func testRebuildFollowerSaysWhenDevdForgetsTheRebuild() async throws {
        let polls = Counter()
        let client = makeClient { req in
            if req.httpMethod == "POST" { return .init(statusCode: 202) }
            let body = polls.next() == 1 ? #"{"progress":{"phases":[],"now":1}}"# : #"{"progress":null}"#
            return .init(statusCode: 200, data: body.data(using: .utf8)!)
        }
        let follower = RebuildFollower()
        follower.pollInterval = .milliseconds(5)
        let finished = expectation(description: "finished")
        follower.start("dev-x", client: client) { finished.fulfill() }
        await fulfillment(of: [finished], timeout: 5)
        XCTAssertEqual(follower.states["dev-x"], .failed(ShareView.rebuildLost))
    }

    // MARK: - Notifications mute, share history and extend (sharing overview)

    private func session(_ extra: String) throws -> SessionLive {
        let json = """
        {"id":"dev-x","folder":"f","project":"p","repo":"r","container":"c","port_base":4100,
         "status":"running","solo":0,"created_at":1,"last_active_at":1,"ports":[],
         "claudeState":"idle","workspace":"w","important":0,"accountId":null\(extra)}
        """.data(using: .utf8)!
        return try JSONDecoder().decode(SessionLive.self, from: json)
    }

    func testSessionLiveDecodesNotifyMutedAndSharedAndOlderDevdLeavesThemNil() throws {
        let s = try session(#","notify_muted":1,"shared":true"#)
        XCTAssertEqual(s.notify_muted, 1)
        XCTAssertEqual(s.shared, true)
        let old = try session("")
        XCTAssertNil(old.notify_muted)
        XCTAssertNil(old.shared)
    }

    /// Sharing wins over the owner's mute (dashboard notificationsOff), by the server's flag alone; a devd that does
    /// not report the mute gets no toggle.
    func testNotificationsRules() throws {
        XCTAssertEqual(ShareView.notifications(try session(#","notify_muted":0,"shared":false"#)), .on)
        XCTAssertEqual(ShareView.notifications(try session(#","notify_muted":0"#)), .on)
        XCTAssertEqual(ShareView.notifications(try session(#","notify_muted":1,"shared":false"#)), .muted)
        XCTAssertEqual(ShareView.notifications(try session(#","notify_muted":0,"shared":true"#)), .offWhileShared)
        XCTAssertEqual(ShareView.notifications(try session(#","notify_muted":1,"shared":true"#)), .offWhileShared)
        XCTAssertNil(ShareView.notifications(try session("")))
        XCTAssertNil(ShareView.notifications(try session(#","shared":true"#)))
        XCTAssertEqual(ShareView.notifySharedNote, "Off while the session is shared")
    }

    /// The web's label rule: nickname (trimmed, non-empty), else repo, else the session id.
    func testShareLabelRule() {
        XCTAssertEqual(ShareView.label(name: " web ", repo: "shop", sessionId: "dev-x"), "web")
        XCTAssertEqual(ShareView.label(name: "  ", repo: "shop", sessionId: "dev-x"), "shop")
        XCTAssertEqual(ShareView.label(name: nil, repo: "shop", sessionId: "dev-x"), "shop")
        XCTAssertEqual(ShareView.label(name: nil, repo: nil, sessionId: "dev-x"), "dev-x")
    }

    func testLiveSharesDropExpiredRows() {
        let now = Date(timeIntervalSince1970: 1_000)
        let rows = [share("a", session: "dev-x", expires: 2_000_000), share("b", session: "dev-y", expires: 500_000)]
        XCTAssertEqual(ShareView.liveShares(rows, now: now).map(\.id), ["a"])
    }

    func testCanShareOnlyRunningNonInstaboxSessions() throws {
        XCTAssertTrue(ShareView.canShare(try session("")))
        XCTAssertTrue(ShareView.canShare(try session(#","host":"vps""#)))
        XCTAssertFalse(ShareView.canShare(try session(#","host":"instabox""#)))
        let stopped = try JSONDecoder().decode(SessionLive.self, from: """
        {"id":"dev-x","folder":"f","project":"p","repo":"r","container":"c","port_base":4100,
         "status":"stopped","solo":0,"created_at":1,"last_active_at":1,"ports":[],
         "claudeState":"idle","workspace":"w","important":0,"accountId":null}
        """.data(using: .utf8)!)
        XCTAssertFalse(ShareView.canShare(stopped))
    }

    func testTaintedWithoutShareSkipsSessionsWithALiveLink() throws {
        let now = Date(timeIntervalSince1970: 1_000)
        let tainted = try session(#","tainted":true"#)
        let clean = try session(#","tainted":false"#)
        XCTAssertEqual(ShareView.taintedWithoutShare([tainted, clean], shares: [], now: now).map(\.id), ["dev-x"])
        XCTAssertEqual(ShareView.taintedWithoutShare([tainted], shares: [share("a", session: "dev-x", expires: 2_000_000)], now: now).count, 0)
        // An expired row in the kept list no longer counts as live.
        XCTAssertEqual(ShareView.taintedWithoutShare([tainted], shares: [share("a", session: "dev-x", expires: 500_000)], now: now).count, 1)
    }

    func testExtendPresetsAndStatusLabels() {
        XCTAssertEqual(ShareView.extendPresets.map(\.label), ["+30 min", "+1 h", "+4 h"])
        XCTAssertEqual(ShareView.extendPresets.map(\.minutes), [30, 60, 240])
        XCTAssertEqual([ShareHistoryRow.Status.live, .revoked, .expired].map(ShareView.statusLabel), ["Live", "Revoked", "Expired"])
    }

    func testShareHistoryGetsHistoryPathAndDecodesRows() async throws {
        let json = """
        [{"id":"s2","session_id":"dev-x","created_at":10,"expires_at":20,"revoked_at":null,"name":"web","repo":"shop","status":"live","ended_at":null},
         {"id":"s1","session_id":"dev-gone","created_at":1,"expires_at":9,"revoked_at":5,"name":null,"repo":null,"status":"revoked","ended_at":5}]
        """.data(using: .utf8)!
        let client = makeClient { _ in .init(statusCode: 200, data: json) }

        let rows = try await client.shareHistory()

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/shares/history")
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertEqual(rows.map(\.status), [.live, .revoked])
        XCTAssertNil(rows[0].ended_at)
        XCTAssertEqual(rows[1].ended_at, 5)
        XCTAssertEqual(rows[1].revoked_at, 5)
        XCTAssertEqual(ShareView.label(name: rows[0].name, repo: rows[0].repo, sessionId: rows[0].session_id), "web")
        XCTAssertEqual(ShareView.label(name: rows[1].name, repo: rows[1].repo, sessionId: rows[1].session_id), "dev-gone")
    }

    /// The status is required: a row without it is an error, not a guess.
    func testShareHistoryRowWithoutStatusFailsToDecode() {
        let json = #"{"id":"s1","session_id":"dev-x","created_at":1,"expires_at":9,"revoked_at":null,"name":null,"repo":null,"ended_at":null}"#
        XCTAssertThrowsError(try JSONDecoder().decode(ShareHistoryRow.self, from: json.data(using: .utf8)!))
    }

    func testHistoryLineSaysEndOrUntil() throws {
        let now = dateAt(2026, 10, 19, 12, 0)
        let ms = { (h: Int, m: Int) in Int(self.dateAt(2026, 10, 19, h, m).timeIntervalSince1970 * 1000) }
        let ended = try JSONDecoder().decode(ShareHistoryRow.self, from: """
        {"id":"s1","session_id":"dev-x","created_at":\(ms(9, 5)),"expires_at":\(ms(10, 0)),"revoked_at":null,"name":null,"repo":"r","status":"expired","ended_at":\(ms(10, 0))}
        """.data(using: .utf8)!)
        XCTAssertEqual(ShareView.historyLine(ended, now: now), "Shared 2 h ago · for 55 min")
        let live = try JSONDecoder().decode(ShareHistoryRow.self, from: """
        {"id":"s2","session_id":"dev-x","created_at":\(ms(11, 30)),"expires_at":\(ms(15, 0)),"revoked_at":null,"name":null,"repo":"r","status":"live","ended_at":null}
        """.data(using: .utf8)!)
        XCTAssertEqual(ShareView.historyLine(live, now: now), "Shared 30 min ago · until 15:00")
    }

    func testExtendSharePostsMinutesAndDecodesNewEnd() async throws {
        let client = makeClient { _ in .init(statusCode: 200, data: #"{"id":"sh1","expiresAt":1760000000000}"#.data(using: .utf8)!) }

        let result = try await client.extendShare("sh1", minutes: 60)

        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/shares/sh1/extend")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(bodyJSON(req)["minutes"] as? Int, 60)
        XCTAssertEqual(result.id, "sh1")
        XCTAssertEqual(result.expiresAt, 1_760_000_000_000)
    }

    func testExtendShareSurfaces404ServerErrorText() async {
        let client = makeClient { _ in .init(statusCode: 404, data: #"{"error":"unknown, revoked or expired share"}"#.data(using: .utf8)!) }

        do {
            _ = try await client.extendShare("sh1", minutes: 30)
            XCTFail("expected error")
        } catch {
            XCTAssertEqual(errorText(error), "unknown, revoked or expired share")
        }
    }

    func testSetNotificationsMutedPostsTheBoolean() async throws {
        let client = makeClient { _ in .init(statusCode: 204) }

        try await client.setNotificationsMuted(sessionId: "dev-x", muted: true)
        try await client.setNotificationsMuted(sessionId: "dev-x", muted: false)

        XCTAssertEqual(MockURLProtocol.capturedRequests.map { $0.url?.path }, ["/api/sessions/dev-x/notifications", "/api/sessions/dev-x/notifications"])
        XCTAssertEqual(MockURLProtocol.capturedRequests.map(\.httpMethod), ["POST", "POST"])
        XCTAssertEqual(MockURLProtocol.capturedRequests.map { bodyJSON($0)["muted"] as? Bool }, [true, false])
    }

    private func dateAt(_ year: Int, _ month: Int, _ day: Int, _ hour: Int, _ minute: Int) -> Date {
        var comps = DateComponents()
        comps.year = year; comps.month = month; comps.day = day; comps.hour = hour; comps.minute = minute
        return Calendar.current.date(from: comps)!
    }
}

/// A count the mock's handler bumps from URLSession's threads.
private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    /// Counts one more and returns the new count.
    func next() -> Int { lock.withLock { count += 1; return count } }
}
