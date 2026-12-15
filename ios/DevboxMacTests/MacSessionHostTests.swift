import XCTest
@testable import DevboxApp

/// The Mac session tag, the host fields devd sends and the Mac project and start calls.
@MainActor
final class MacSessionHostTests: XCTestCase {
    override func setUp() {
        super.setUp()
        MockURLProtocol.capturedRequests = []
        MockURLProtocol.handler = nil
    }

    private func item(_ extra: String = "") throws -> InboxItem {
        let json = """
        {"sessionId":"dev-notes-1","runtime":"tmux","title":"notes","project":"mac","repo":"notes","agent":"claude",
         "branch":null,"attention":{"section":"working","reason":"running","since":1,"until":null},
         "lastText":null,"topic":null\(extra)}
        """
        return try JSONDecoder().decode(InboxItem.self, from: Data(json.utf8))
    }

    func testMetaTailTagsMacFirst() throws {
        XCTAssertEqual(InboxView.metaTail(try item(#","host":"mac","hostOffline":false"#), showAgent: false), ["Mac", "tmux"])
        XCTAssertEqual(InboxView.metaTail(try item(#","host":"mac","hostOffline":true"#), showAgent: false), ["Mac offline", "tmux"])
        XCTAssertEqual(InboxView.metaTail(try item(#","host":"mac","hostOffline":false"#), showAgent: true), ["Mac", "Claude", "tmux"])
        XCTAssertEqual(InboxView.metaTail(try item(#","host":"vps","hostOffline":null"#), showAgent: false), ["tmux"])
    }

    func testOlderDevdWithoutHostDecodes() throws {
        let i = try item()
        XCTAssertNil(i.host)
        XCTAssertNil(i.hostOffline)
        XCTAssertEqual(InboxView.metaTail(i, showAgent: false), ["tmux"])
    }

    func testUnknownHostIsTolerated() throws {
        let i = try item(#","host":"moon""#)
        XCTAssertEqual(i.host, .unknown)
        XCTAssertEqual(InboxView.metaTail(i, showAgent: false), ["tmux"])
    }

    func testLiveRowCarriesHostFields() throws {
        let json = """
        {"id":"dev-mac-notes","folder":"mac","project":"mac","repo":"notes","container":"","port_base":0,"status":"running",
         "solo":0,"created_at":1,"last_active_at":1,"ports":[],"claudeState":"idle","workspace":"","important":0,
         "host":"mac","hostOffline":true,"local_path":"/Users/o/My-Repositories/notes"}
        """
        let live = try JSONDecoder().decode(SessionLive.self, from: Data(json.utf8))
        XCTAssertEqual(live.host, .mac)
        XCTAssertEqual(live.hostOffline, true)
        XCTAssertEqual(live.local_path, "/Users/o/My-Repositories/notes")
    }

    private func json(_ body: some Encodable) throws -> [String: Any] {
        let data = try JSONEncoder().encode(body)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testMacStartBodyEncodesLocalSource() throws {
        let body = try json(SessionActions.MacOpenBody(source: .local(path: "/Users/o/My-Repositories/notes"), agent: .codex))
        XCTAssertEqual(body as NSDictionary, ["host": "mac", "localPath": "/Users/o/My-Repositories/notes", "agent": "codex",
                                              "runtime": "tmux", "fresh": true] as NSDictionary)
    }

    func testMacStartBodyEncodesDevboxSourceAndOmitsMissingCloneUrl() throws {
        let withUrl = try json(SessionActions.MacOpenBody(
            source: .devbox(folder: "orchard", project: "api", repo: "api", cloneUrl: "git@h:o/api.git"), agent: .claude, requestId: "r1"))
        XCTAssertEqual(withUrl as NSDictionary, ["host": "mac", "folder": "orchard", "project": "api", "repo": "api",
                                                 "cloneUrl": "git@h:o/api.git", "agent": "claude", "runtime": "tmux",
                                                 "fresh": true, "requestId": "r1"] as NSDictionary)
        let without = try json(SessionActions.MacOpenBody(source: .devbox(folder: "orchard", project: "api", repo: "api", cloneUrl: nil), agent: .claude))
        XCTAssertNil(without["cloneUrl"])
        XCTAssertNil(without["localPath"])
    }

    private func actions(_ handler: @escaping (URLRequest) -> MockURLProtocol.Stub) -> SessionActions {
        MockURLProtocol.handler = handler
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let client = DevdClient(endpoints: DevdEndpoints(cfBase: nil, cfId: nil, cfSecret: nil, tailnetBase: URL(string: "http://devd.test:4300")!),
                                session: URLSession(configuration: config))
        return SessionActions(client: client)
    }

    func testMacProjectsDecodesTheListAndSkipped() async throws {
        let answer = #"""
        {"roots":["/Users/o/My-Repositories"],
         "projects":[{"name":"notes","path":"/Users/o/My-Repositories/notes","origin":null},
                     {"name":"api","path":"/Users/o/My-Repositories/api","origin":"git@h:o/api.git"}],
         "skipped":[{"path":"/Users/o/My-Repositories/x y","reason":"the folder name is not a safe session name"}]}
        """#
        let a = actions { _ in .init(statusCode: 200, data: Data(answer.utf8)) }
        let list = try await a.macProjects()
        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/mac/projects")
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertEqual(list.roots, ["/Users/o/My-Repositories"])
        XCTAssertEqual(list.projects.map(\.name), ["notes", "api"])
        XCTAssertNil(list.projects[0].origin)
        XCTAssertEqual(list.projects[1].origin, "git@h:o/api.git")
        XCTAssertEqual(list.projects[0].id, "/Users/o/My-Repositories/notes")
        XCTAssertEqual(list.skipped, [.init(path: "/Users/o/My-Repositories/x y", reason: "the folder name is not a safe session name")])
    }

    func testCreateMacProjectPostsTheName() async throws {
        let answer = #"{"name":"notes","path":"/Users/o/My-Repositories/notes","origin":null}"#
        let a = actions { _ in .init(statusCode: 201, data: Data(answer.utf8)) }
        let project = try await a.createMacProject(name: "notes")
        let req = try XCTUnwrap(MockURLProtocol.capturedRequests.first)
        XCTAssertEqual(req.url?.path, "/api/mac/projects")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(project, MacProject(name: "notes", path: "/Users/o/My-Repositories/notes", origin: nil))
    }

    private func decodeEnded(_ extra: String) throws -> EndedSession {
        let json = #"{"id":"e","sessionId":"dev-mac-notes","runtime":"tmux","title":"t","project":"mac","repo":"notes","agent":"claude","endedAt":1,"continueMode":"resume"\#(extra)}"#
        return try JSONDecoder().decode(EndedSession.self, from: Data(json.utf8))
    }

    func testEndedMacTranscriptOffersOnlyTheMacAgentsAndPicksUpItsKeptWorktree() throws {
        let e = try decodeEnded(#","host":"mac","keptWorktree":"/work/notes-mac-1""#)
        XCTAssertEqual(e.host, .mac)
        let opts = InboxView.continueAgentOptions(e)
        XCTAssertNil(opts.first { $0.value == "codex" }!.disabled)
        XCTAssertTrue(opts.filter { $0.value != "codex" }.allSatisfy { $0.disabled == "Mac sessions run Claude or Codex" })
        XCTAssertEqual(InboxView.keptWorktreeNote(e), "Uncommitted work from this session was kept on the Mac at /work/notes-mac-1. Continuing picks it up there.")
        let gone = try decodeEnded(#","host":"mac","keptWorktree":"/work/notes-mac-1","keptWorktreeRemoved":true"#)
        XCTAssertEqual(InboxView.keptWorktreeNote(gone), "Uncommitted work from this session was kept at /work/notes-mac-1, since removed.")
    }

    func testEndedMacCodexTranscriptOffersClaude() throws {
        let json = #"{"id":"e","sessionId":"dev-mac-notes","runtime":"tmux","title":"t","project":"mac","repo":"notes","agent":"codex","endedAt":1,"continueMode":"resume","host":"mac"}"#
        let e = try JSONDecoder().decode(EndedSession.self, from: Data(json.utf8))
        XCTAssertNil(InboxView.continueAgentOptions(e).first { $0.value == "claude" }!.disabled)
    }

    func testEndedSessionWithoutHostDecodesAsBefore() throws {
        let e = try decodeEnded(#","keptWorktree":"/srv/_sessions/a""#)
        XCTAssertNil(e.host)
        XCTAssertEqual(InboxView.keptWorktreeNote(e), "Uncommitted work from this session was kept on disk at /srv/_sessions/a. Continuing starts a new worktree without it.")
        XCTAssertEqual(InboxView.continueAgentOptions(e).filter { $0.disabled != nil }.map { [$0.value, $0.disabled!] }, [["vibe", "Mistral Vibe runs only in chat sessions"]])
        XCTAssertEqual(try decodeEnded(#","host":"moon""#).host, .unknown)
    }
}
